import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
	createEventBus, SessionManager,
	type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { askChildEnv, type AskCard } from "../../mpep/shared/ask.ts";
import { assistant } from "../shared/compaction-fixture.ts";

type Notice = Parameters<ExtensionAPI["sendMessage"]>[0];
type View = {
	read: () => readonly AskCard[];
	confirm: (id: string, answer: string) => void;
	changes: number;
	disposed: boolean;
};

/** Pi owns the log, branch traversal and fork. The test controls only the UI,
 * the event boundaries and when a queued message actually reaches the log. */
export function setup(
	t: TestContext,
	mode: ExtensionToolContext["mode"] = "tui",
	channel?: string,
	manager = SessionManager.inMemory(join(tmpdir(), "mpep-ask-history")),
) {
	let idle = true;
	const controller = new AbortController();
	const ctx = {
		get signal() { return idle ? undefined : controller.signal; },
		mode, hasUI: true, isIdle: () => idle, sessionManager: manager, modelRegistry: {},
	} as unknown as ExtensionToolContext;
	type Handler = (event: object, context: ExtensionToolContext) => unknown;
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, ToolDefinition>();
	const views: View[] = [];
	const notices: Notice[] = [];
	const pi = {
		events: createEventBus(),
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		getActiveTools: () => [...tools.keys()],
		appendEntry: manager.appendCustomEntry.bind(manager),
		sendMessage(message: Notice, options: unknown) {
			assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
			notices.push(message);
			if (idle) manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
		},
	} as unknown as ExtensionAPI;
	const dispose = installAsk(pi, (_ctx, read, confirm) => {
		const view = { read, confirm, changes: 0, disposed: false };
		views.push(view);
		return {
			changed() { view.changes++; },
			dispose() { view.disposed = true; },
		};
	}, askChildEnv(channel));
	t.after(dispose);
	const emit = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
	function start(newSession?: string) {
		if (newSession) manager.newSession();
		emit("session_start", { reason: newSession ? "new" : "startup" });
	}
	const shutdown = () => emit("session_shutdown", { reason: "new" });
	const call = (name: string, args: object, signal?: AbortSignal, id = "tool-call") =>
		tools.get(name)!.execute(id, args, signal, undefined, ctx);
	let sequence = 0;
	async function ask(question: string, options?: string[]) {
		const id = `call-${++sequence}`;
		const message = assistant("toolUse");
		message.content = [{ type: "toolCall", id, name: "ask", arguments: { question } }];
		const messageEntryId = manager.appendMessage(message);
		const result = await call("ask", { question, options }, undefined, id);
		emit("tool_execution_end", { toolName: "ask", toolCallId: id, result, isError: false });
		const receipt = manager.appendMessage({
			role: "toolResult", toolCallId: id, toolName: "ask", isError: false,
			content: result.content, details: JSON.parse(JSON.stringify(result.details)), timestamp: 2,
		});
		emit("turn_end", { message, messageEntryId, toolResultEntryIds: [receipt], context: { pendingMessages: [] } });
		return result;
	}
	function finish(reason: ReturnType<typeof assistant>["stopReason"], provisional = reason) {
		emit("message_end", { message: assistant(provisional) });
		const message = assistant(reason);
		const messageEntryId = manager.appendMessage(message);
		emit("turn_end", { message, messageEntryId, toolResultEntryIds: [], context: { pendingMessages: [] } });
		return messageEntryId;
	}
	const reply = (questionId: string, answer: string) => call("ask_reply", { questionId, answer });
	function context(messages: Notice[] = []): Notice[] {
		const result = emit("context", { messages }) as { messages: Notice[] } | undefined;
		return result?.messages ?? messages;
	}
	const setIdle = (value: boolean) => { idle = value; };
	const view = () => views.at(-1)!;
	start();
	return {
		pi, ctx, manager, start, shutdown, dispose, ask, reply, call, views, view, tools, notices,
		emit, context, setIdle, finish,
	};
}
