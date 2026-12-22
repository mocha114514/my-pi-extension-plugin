import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	SessionManager,
	type ContextEvent,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Messages = ContextEvent["messages"];
type Notice = Pick<Extract<Messages[number], { role: "custom" }>, "customType" | "content" | "display" | "details">;
type Listener = (event: unknown, ctx: ExtensionContext) => unknown;

/** Use Pi's real projection and branch traversal. The queue is intentionally
 * explicit: requests can precede the next passive-message flush in Pi 1.11. */
export function harness(t: TestContext, ...plugins: Array<(pi: ExtensionAPI) => void>) {
	const cwd = join(tmpdir(), `mpep-events-${randomUUID()}`);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const manager = SessionManager.inMemory(cwd);
	const listeners = new Map<string, Listener[]>();
	const bus = new EventEmitter();
	const queue: Notice[] = [];
	const prompts: string[] = [];
	const usage = { tokens: 0 as number | null, contextWindow: 100_000 };
	const ctx = {
		cwd, sessionManager: manager, hasUI: false, mode: "rpc",
		isIdle: () => true, hasPendingMessages: () => false, getContextUsage: () => usage,
		ui: { notify: (message: string) => assert.fail(message) },
	} as unknown as ExtensionContext;
	const pi = {
		on(name: string, listener: Listener) {
			const handlers = listeners.get(name) ?? [];
			handlers.push(listener);
			listeners.set(name, handlers);
		},
		events: {
			emit: bus.emit.bind(bus),
			on(name: string, listener: () => void) {
				bus.on(name, listener);
				return () => bus.off(name, listener);
			},
		},
		registerTool() {}, registerCommand() {}, registerEntryRenderer() {},
		getSettings: () => ({ compaction: { enabled: true, reserveTokens: 0 } }),
		appendEntry: manager.appendCustomEntry.bind(manager),
		sendMessage(message: Notice, options: { triggerTurn?: boolean }) {
			assert.equal(options.triggerTurn, false);
			queue.push(message);
		},
		sendUserMessage: (text: string) => prompts.push(text),
	} as unknown as ExtensionAPI;
	for (const plugin of plugins) plugin(pi);
	function emit(type: string, event: object = {}) {
		for (const listener of listeners.get(type) ?? []) listener({ ...event, type }, ctx);
	}
	function project() {
		let messages = manager.buildSessionProjection().messages;
		for (const listener of listeners.get("context") ?? []) {
			const result = listener({ type: "context", messages }, ctx) as { messages: Messages } | undefined;
			if (result) messages = result.messages;
		}
		return messages;
	}
	function flush() {
		for (const m of queue.splice(0)) manager.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
	}
	t.after(() => emit("session_shutdown"));
	return { manager, emit, project, flush, usage, queue, prompts };
}

type Assistant = Extract<Messages[number], { role: "assistant" }>;

export function assistant(stopReason: Assistant["stopReason"] = "stop"): Assistant {
	return {
		role: "assistant", api: "openai-responses", provider: "openai", model: "offline",
		stopReason, timestamp: 1, content: [{ type: "thinking", thinking: "internal" }],
		usage: {
			input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
