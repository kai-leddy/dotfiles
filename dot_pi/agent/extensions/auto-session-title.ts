/**
 * Auto session title
 *
 * Names the Pi session after the task in hand, using a small, fast model, and
 * shows that name everywhere the terminal labels the session.
 *
 * - The first prompt of a session names it.
 * - A later prompt can rename it when the work moves to something else; the
 *   model answers KEEP when the prompt continues the same task.
 * - A name set by hand with /name is never overwritten. Clear it with
 *   `/name` (no argument) to hand naming back to this extension.
 *
 * Terminal title: Pi titles the terminal "Pi-Bolt - <name> - <dir>". This
 * extension rewrites that to just the name (or the directory before a name
 * exists). Titles set by other extensions through ctx.ui.setTitle are left alone.
 *
 * Rex: inside a Rex pane (REX_BLOCK set), the name is also given to the pane,
 * its tab and its session (workspace). A label is only replaced when Rex
 * generated it ("Window 1a2b3c4d", "Block 1a2b3c4d", a two-word session name
 * such as "quiet-meadow"), when it is a generic program name such as "shell",
 * or when this Pi session set it. Hand-made labels stay. When Pi quits, or
 * moves to another session with /new or /resume, the labels it set go back to
 * what they were.
 *
 * Tab names may carry a status badge (🔴 blocked, ❌ error, ✅ done) put there by
 * ~/.config/rex/status-badges.lua. Labels are compared without it, and renames
 * leave it to that script to put back.
 *
 * PI_AUTO_TITLE_MODEL=provider/model picks the model; PI_AUTO_TITLE=0 turns the
 * model naming off (titles and Rex labels still follow names set with /name).
 * PI_AUTO_TITLE_REX=0 stops the Rex labelling.
 */

import { appendFileSync } from "node:fs";
import path from "node:path";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "auto-session-title";
const CANDIDATE_MODELS = ["github-copilot/gpt-5.6-luna"];
const MAX_TITLE_CHARS = 48;
const MAX_PROMPT_CHARS = 2000;
// Short follow-ups ("yes", "try again now") never rename an existing title.
const MIN_RENAME_PROMPT_CHARS = 40;
const TIMEOUT_MS = 20_000;
const REX_TIMEOUT_MS = 5_000;

type Model = NonNullable<ExtensionContext["model"]>;

// PI_AUTO_TITLE_DEBUG=/path/to/file logs each decision there.
function debug(message: string, data?: unknown): void {
	const file = process.env.PI_AUTO_TITLE_DEBUG;
	if (!file) return;
	try {
		appendFileSync(file, `${new Date().toISOString()} ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}\n`);
	} catch {
		// Logging must never break the session.
	}
}

function pickModel(ctx: ExtensionContext): Model | undefined {
	const wanted = process.env.PI_AUTO_TITLE_MODEL?.trim();
	const ids = wanted ? [wanted, ...CANDIDATE_MODELS] : CANDIDATE_MODELS;
	for (const id of ids) {
		const slash = id.indexOf("/");
		if (slash <= 0) continue;
		const model = ctx.modelRegistry.find(id.slice(0, slash), id.slice(slash + 1));
		if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return model;
	}
	return ctx.model && ctx.modelRegistry.hasConfiguredAuth(ctx.model) ? ctx.model : undefined;
}

function cleanTitle(raw: string): string | undefined {
	const line = raw
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!line) return undefined;
	const title = line
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
		.replace(/^(title|name)\s*:\s*/i, "")
		.replace(/^["'`*_#\s]+|["'`*_.\s]+$/g, "")
		.trim();
	if (!title) return undefined;
	return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : title;
}

function buildPrompt(prompt: string, current: string | undefined, cwd: string): string {
	const lines = [
		"You name terminal tabs for a coding agent. Write a title of 2 to 5 words saying what the agent is working on,",
		"in sentence case, with no quotes, emoji or trailing punctuation. Prefer concrete nouns (the feature, file, tool or bug).",
		`Project directory: ${path.basename(cwd) || cwd}`,
	];
	if (current) {
		lines.push(
			`The tab is currently titled: ${current}`,
			"If the new request continues or follows up on that task, reply with exactly KEEP.",
			"Only reply with a new title when the request starts clearly different work.",
		);
	}
	lines.push("Reply with the title only.", "", "<request>", prompt.slice(0, MAX_PROMPT_CHARS), "</request>");
	return lines.join("\n");
}


// ---------------------------------------------------------------------------
// Terminal title
// ---------------------------------------------------------------------------

// Pi writes its title as OSC 0 with "Pi-Bolt - " (or "π - ") in front. The hook
// is installed once per process and survives /reload; each TUI session points
// it at its own title.
const TITLE_HOOK = Symbol.for("kai.auto-session-title.title-hook");
const PI_TITLE = /\x1b\]0;(?:Pi-Bolt|\u03c0) - [^\x07\x1b]*\x07/g;

type TitleHook = { title?: () => string | undefined };

function stripControls(text: string): string {
	return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
}

function titleHook(): TitleHook {
	const store = globalThis as typeof globalThis & { [TITLE_HOOK]?: TitleHook };
	const existing = store[TITLE_HOOK];
	if (existing) return existing;
	const hook: TitleHook = {};
	const stdout = process.stdout;
	const write = stdout.write.bind(stdout) as (...args: unknown[]) => boolean;
	stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk === "string" && chunk.includes("\x1b]0;")) {
			const title = hook.title?.();
			if (title) chunk = chunk.replace(PI_TITLE, `\x1b]0;${title}\x07`);
		}
		return write(chunk, ...rest);
	}) as typeof stdout.write;
	store[TITLE_HOOK] = hook;
	return hook;
}

// ---------------------------------------------------------------------------
// Rex labels
// ---------------------------------------------------------------------------

type RexKind = "session" | "window" | "block";

// Shared across extension instances so /new, /resume and /reload don't race.
const REX_STATE = Symbol.for("kai.auto-session-title.rex");
type RexState = {
	queue: Promise<void>;
	// The label each resource had before this extension first replaced it.
	originals: Map<string, string>;
};

function rexState(): RexState {
	const store = globalThis as typeof globalThis & { [REX_STATE]?: RexState };
	store[REX_STATE] ??= { queue: Promise.resolve(), originals: new Map() };
	return store[REX_STATE];
}

const REX_GENERATED: Record<RexKind, RegExp> = {
	// Rex names new sessions like "quiet-meadow".
	session: /^(?:[a-z]+-[a-z]+|Session [0-9a-f]{8})$/,
	window: /^Window [0-9a-f]{8}$/,
	block: /^Block [0-9a-f]{8}$/,
};
const GENERIC_LABELS = new Set(["", "shell", "terminal", "pi", "pi-bin", "pi-bolt", "bash", "zsh", "fish", "sh"]);

// Added by ~/.config/rex/status-badges.lua; keep the pattern in step with its BADGES.
const STATUS_BADGE = /^(?:\u{1F534}|\u{274C}|\u{2705}) /u;

function stripBadge(label: string): string {
	return label.replace(STATUS_BADGE, "");
}

function replaceable(kind: RexKind, label: string, ours: Set<string>): boolean {
	return ours.has(label) || GENERIC_LABELS.has(label.toLowerCase()) || REX_GENERATED[kind].test(label);
}

// What to put back when Pi lets go of a label. An empty label makes Rex restore
// its own default, which keeps a tab showing the terminal title.
function restoreLabel(kind: RexKind, original: string | undefined): string {
	if (original === undefined) return kind === "block" ? "shell" : "";
	return REX_GENERATED[kind].test(original) ? "" : original;
}

type RexTarget = { kind: RexKind; id: string; label: string; rename: (label: string) => string[] };

async function rexJson(pi: ExtensionAPI, args: string[]): Promise<Record<string, unknown> | undefined> {
	const out = await rexRun(pi, [...args, "--json"]);
	if (out === undefined) return undefined;
	try {
		return JSON.parse(out) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

async function rexRun(pi: ExtensionAPI, args: string[]): Promise<string | undefined> {
	const result = await pi.exec("rex", ["--autostart=false", ...args], { timeout: REX_TIMEOUT_MS });
	if (result.code !== 0) {
		debug("rex failed", { args, code: result.code, stderr: result.stderr.trim() });
		return undefined;
	}
	return result.stdout;
}

// The pane Pi runs in, its tab and its session, looked up afresh each time
// because tabs can move between sessions.
async function rexTargets(pi: ExtensionAPI, blockId: string): Promise<RexTarget[]> {
	const info = await rexJson(pi, ["block", "inspect", blockId]);
	const sessionId = typeof info?.session_id === "string" ? info.session_id : undefined;
	const block = info?.block as { label?: unknown; window_id?: unknown } | undefined;
	if (!sessionId || !block) return [];
	const windowId = typeof block.window_id === "string" ? block.window_id : undefined;
	const [session, window] = await Promise.all([
		rexJson(pi, ["session", "inspect", sessionId]),
		windowId ? rexJson(pi, ["window", "inspect", windowId, "-s", sessionId]) : Promise.resolve(undefined),
	]);
	const targets: RexTarget[] = [
		{
			kind: "block",
			id: blockId,
			label: String(block.label ?? ""),
			rename: (label) => ["block", "rename", blockId, label, "-s", sessionId],
		},
	];
	if (windowId && typeof window?.label === "string") {
		targets.push({
			kind: "window",
			id: windowId,
			label: window.label,
			rename: (label) => ["window", "rename", windowId, label, "-s", sessionId],
		});
	}
	if (typeof session?.label === "string") {
		targets.push({
			kind: "session",
			id: sessionId,
			label: session.label,
			rename: (label) => ["session", "rename", sessionId, label],
		});
	}
	return targets;
}

// Gives the pane, tab and session `name`, or with no name hands back the labels
// this Pi session set.
async function syncRex(pi: ExtensionAPI, name: string | undefined, ours: Set<string>): Promise<void> {
	const blockId = process.env.REX_BLOCK;
	if (!blockId || process.env.PI_AUTO_TITLE_REX === "0") return;
	const { originals } = rexState();
	for (const target of await rexTargets(pi, blockId)) {
		const current = stripBadge(target.label.trim());
		if (name) {
			if (current === name || !replaceable(target.kind, current, ours)) continue;
			if (!originals.has(target.id) && !ours.has(current)) originals.set(target.id, current);
			if ((await rexRun(pi, target.rename(name))) !== undefined) debug("rex renamed", { kind: target.kind, name });
		} else if (ours.has(current)) {
			await rexRun(pi, target.rename(restoreLabel(target.kind, originals.get(target.id))));
			originals.delete(target.id);
			debug("rex restored", { kind: target.kind });
		}
	}
}

function queueRex(pi: ExtensionAPI, name: string | undefined, ours: Set<string>): Promise<void> {
	const state = rexState();
	const names = new Set(ours);
	state.queue = state.queue
		.then(() => syncRex(pi, name, names))
		.catch((error) => debug("rex error", String(error)));
	return state.queue;
}

export default function (pi: ExtensionAPI) {
	const autoTitle = process.env.PI_AUTO_TITLE !== "0";

	let enabled = false;
	let cwdName = "";
	// Every name this Pi session has had, so its old Rex labels count as its own.
	const ours = new Set<string>();
	// The last name this extension set; any other name came from the user.
	let autoName: string | undefined;
	let manual = false;
	let inFlight: AbortController | undefined;

	pi.on("session_start", async (_event, ctx) => {
		inFlight?.abort();
		inFlight = undefined;
		// Interactive sessions only: subagents and print/RPC runs keep their own names.
		enabled = ctx.mode === "tui";
		autoName = undefined;
		manual = false;
		ours.clear();
		if (!enabled) return;

		cwdName = path.basename(ctx.cwd) || ctx.cwd;
		titleHook().title = () => stripControls(pi.getSessionName() ?? "") || cwdName;

		let lastAuto: string | undefined;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				lastAuto = (entry.data as { name?: string } | undefined)?.name;
				if (lastAuto) ours.add(lastAuto);
			}
		}
		const current = pi.getSessionName();
		if (current) {
			ours.add(current);
			if (current === lastAuto) autoName = current;
			else manual = true;
		}
		ctx.ui.setTitle(current ? stripControls(current) || cwdName : cwdName);
		if (current) void queueRex(pi, current, ours);
	});

	pi.on("session_info_changed", async (event) => {
		if (event.name === undefined) {
			manual = false;
			autoName = undefined;
		} else if (event.name !== autoName) {
			manual = true;
			inFlight?.abort();
		}
		if (!enabled) return;
		if (event.name) ours.add(event.name);
		void queueRex(pi, event.name, ours);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		debug("before_agent_start", { enabled, manual, messageType: event.messageType });
		if (!autoTitle || !enabled || manual || event.messageType !== "user") return;
		const prompt = event.prompt?.trim();
		if (!prompt || prompt.startsWith("/")) return;

		const current = pi.getSessionName();
		if (current && prompt.length < MIN_RENAME_PROMPT_CHARS) return;

		const model = pickModel(ctx);
		debug("model", model ? `${model.provider}/${model.id}` : null);
		if (!model) return;

		inFlight?.abort();
		const controller = new AbortController();
		inFlight = controller;
		const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
		timer.unref?.();

		// Fire and forget: the agent run must not wait for the title.
		void (async () => {
			try {
				// streamSimple without `reasoning` asks for no thinking, so the title comes back at once.
				const response = await ctx.modelRegistry
					.streamSimple(
						model,
						{
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: buildPrompt(prompt, current, ctx.cwd) }],
									timestamp: Date.now(),
								},
							],
						},
						{ maxTokens: 256, cacheRetention: "none", sessionId: uuidv7(), signal: controller.signal },
					)
					.result();
				debug("response", { stopReason: response.stopReason, errorMessage: response.errorMessage, content: response.content });
				if (controller.signal.aborted || manual) return;
				const text = response.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("\n");
				if (/^\s*KEEP\b/i.test(text)) return;
				const title = cleanTitle(text);
				if (!title || title === pi.getSessionName()) return;
				autoName = title;
				ours.add(title);
				pi.setSessionName(title);
				pi.appendEntry(ENTRY_TYPE, { name: title });
			} catch (error) {
				// Titles are cosmetic: ignore model, auth and network failures.
				debug("error", String(error));
			} finally {
				clearTimeout(timer);
				if (inFlight === controller) inFlight = undefined;
			}
		})();
	});

	pi.on("session_shutdown", async (event) => {
		inFlight?.abort();
		inFlight = undefined;
		// A reload keeps the same session, so its labels stay.
		if (enabled && event.reason !== "reload") await queueRex(pi, undefined, ours);
	});
}
