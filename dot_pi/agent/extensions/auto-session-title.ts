/**
 * Auto session title
 *
 * Names the Pi session after the task in hand, using a small, fast model.
 * Pi shows the session name in its terminal title and sends it as the message
 * of its program status reports (OSC 7501), so terminals such as Rex label the
 * pane and its working/blocked/done indicators with it.
 *
 * - The first prompt of a session names it.
 * - A later prompt can rename it when the work moves to something else; the
 *   model answers KEEP when the prompt continues the same task.
 * - A name set by hand with /name is never overwritten. Clear it with
 *   `/name` (no argument) to hand naming back to this extension.
 *
 * PI_AUTO_TITLE_MODEL=provider/model picks the model; PI_AUTO_TITLE=0 turns it off.
 */

import { appendFileSync } from "node:fs";
import path from "node:path";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "auto-session-title";
const CANDIDATE_MODELS = [
	"anthropic/claude-haiku-5-5",
	"github-copilot/claude-haiku-5.5",
	"anthropic/claude-haiku-4-5",
	"github-copilot/claude-haiku-4.5",
];
const MAX_TITLE_CHARS = 48;
const MAX_PROMPT_CHARS = 2000;
// Short follow-ups ("yes", "try again now") never rename an existing title.
const MIN_RENAME_PROMPT_CHARS = 40;
const TIMEOUT_MS = 20_000;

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

export default function (pi: ExtensionAPI) {
	if (process.env.PI_AUTO_TITLE === "0") return;

	let enabled = false;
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
		if (!enabled) return;

		let lastAuto: string | undefined;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				lastAuto = (entry.data as { name?: string } | undefined)?.name;
			}
		}
		const current = pi.getSessionName();
		if (current) {
			if (current === lastAuto) autoName = current;
			else manual = true;
		}
	});

	pi.on("session_info_changed", async (event) => {
		if (event.name === undefined) {
			manual = false;
			autoName = undefined;
		} else if (event.name !== autoName) {
			manual = true;
			inFlight?.abort();
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		debug("before_agent_start", { enabled, manual, messageType: event.messageType });
		if (!enabled || manual || event.messageType !== "user") return;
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

	pi.on("session_shutdown", async () => {
		inFlight?.abort();
		inFlight = undefined;
	});
}
