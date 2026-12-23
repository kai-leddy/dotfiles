/**
 * Load `@codexstar/pi-listen` without Space hold-to-talk.
 *
 * pi-listen exposes `voice.toggleShortcut` (default `ctrl+shift+v`) for hotkey
 * start/stop, but has no built-in option to disable Space hold-to-talk.
 * Rather than patching files inside `node_modules`, `settings.json` filters
 * `@codexstar/pi-listen`'s own extension (`"extensions": []`) and this wrapper
 * loads it with a proxied `ExtensionAPI` that drops Space events before they
 * reach pi-listen's `ctx.ui.onTerminalInput` listener.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";

type TerminalInputListener = Parameters<ExtensionUIContext["onTerminalInput"]>[0];

function wrapUi(ui: ExtensionUIContext, cache: WeakMap<object, object>): ExtensionUIContext {
	const existing = cache.get(ui);
	if (existing) return existing as ExtensionUIContext;

	const proxy = new Proxy(ui, {
		get(target, prop) {
			if (prop === "onTerminalInput") {
				return (listener: TerminalInputListener) =>
					target.onTerminalInput((data: string) => {
						if (matchesKey(data, "space")) return undefined;
						return listener(data);
					});
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	cache.set(ui, proxy);
	return proxy;
}

function wrapContext<T extends ExtensionContext>(ctx: T, cache: WeakMap<object, object>): T {
	if (!ctx || typeof ctx !== "object") return ctx;
	const existing = cache.get(ctx);
	if (existing) return existing as T;

	const proxy = new Proxy(ctx, {
		get(target, prop) {
			if (prop === "ui") {
				const ui = Reflect.get(target, "ui", target) as ExtensionUIContext | undefined;
				return ui && typeof ui === "object" ? wrapUi(ui, cache) : ui;
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	cache.set(ctx, proxy);
	return proxy;
}

export function createNoSpacePiProxy(pi: ExtensionAPI): ExtensionAPI {
	const cache = new WeakMap<object, object>();

	return new Proxy(pi, {
		get(target, prop) {
			if (prop === "on") {
				return (event: string, handler: (...args: unknown[]) => unknown) =>
					(target.on as (e: string, h: (...args: unknown[]) => unknown) => void)(
						event,
						(...args: unknown[]) => {
							if (args.length >= 2 && args[1] && typeof args[1] === "object" && "ui" in args[1]) {
								args[1] = wrapContext(args[1] as ExtensionContext, cache);
							}
							return handler(...args);
						},
					);
			}

			if (prop === "registerCommand") {
				return (name: string, options: Record<string, unknown>) => {
					const handler = options?.handler;
					if (typeof handler !== "function") {
						return (target.registerCommand as (n: string, o: unknown) => void)(name, options);
					}
					return (target.registerCommand as (n: string, o: unknown) => void)(name, {
						...options,
						handler: (args: string, ctx: ExtensionContext) =>
							(handler as (a: string, c: ExtensionContext) => unknown)(args, wrapContext(ctx, cache)),
					});
				};
			}

			if (prop === "registerShortcut") {
				return (shortcut: string, options: Record<string, unknown>) => {
					const handler = options?.handler;
					if (typeof handler !== "function") {
						return (target.registerShortcut as (s: string, o: unknown) => void)(shortcut, options);
					}
					return (target.registerShortcut as (s: string, o: unknown) => void)(shortcut, {
						...options,
						handler: (ctx: ExtensionContext) =>
							(handler as (c: ExtensionContext) => unknown)(wrapContext(ctx, cache)),
					});
				};
			}

			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export default async function piListenToggleOnly(pi: ExtensionAPI): Promise<void> {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
	const entryPath = join(agentDir, "npm/node_modules/@codexstar/pi-listen/extensions/voice.ts");

	let loadError: string | undefined;
	try {
		const mod = (await import(pathToFileURL(entryPath).href)) as { default?: unknown };
		if (typeof mod.default !== "function") {
			throw new Error("missing default extension factory");
		}
		await (mod.default as (api: ExtensionAPI) => unknown)(createNoSpacePiProxy(pi));
	} catch (error) {
		loadError = error instanceof Error ? error.message : String(error);
	}

	if (loadError) {
		pi.on("session_start", (_event, ctx) => {
			if (ctx.hasUI) {
				ctx.ui.notify(`pi-listen-toggle-only: failed to load @codexstar/pi-listen (${loadError})`, "warning");
			}
		});
	}
}
