import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { resolve } from "import-meta-resolve";
import {
	createEventBus, createExtensionRuntime, ExtensionRunner, SessionManager,
	type Extension, type ExtensionAPI, type ExtensionUIContext, type KeybindingsManager,
	type ModelRegistry, type Theme,
} from "@earendil-works/pi-coding-agent";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { installAsk } from "../../mpep/ask/runtime.ts";
import deleteGuard from "../../mpep/delete-guard/index.ts";
import { HUMAN_APPROVAL_TIMEOUT_MS } from "../../mpep/delete-guard/approval.ts";
import { askChildEnv, createAskChannel, type AskCard } from "../../mpep/shared/ask.ts";
import { DELETE_GUARD_CHILD_ENV } from "../../mpep/shared/delete-approval.ts";
import { listenForAttention } from "../../mpep/shared/human-attention.ts";
import { t as translate } from "../../mpep/shared/i18n/index.ts";
import { registerTurnNotifications } from "../../mpep/turn-notify/index.ts";
import { assistant } from "./compaction-fixture.ts";

const cwd = join(process.cwd(), "vb-test", "turn-notify", randomUUID());
const id = randomUUID();
const bus = createEventBus();
const previous = process.env;
test.beforeEach(() => {
	process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd };
});
test.afterEach(() => { process.env = previous; });

// Only Pi's in-memory dispatch, log and UI wrappers run. No tool executor,
// provider, sound, desktop helper or real permission channel is installed.
async function host(t: TestContext, options: {
	manager?: SessionManager;
	copies?: number;
	failNotify?: boolean;
	rpc?: boolean;
} = {}) {
	const entry = resolve("@earendil-works/pi-coding-agent", import.meta.url);
	const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
	const runtime = createExtensionRuntime();
	const load = (factory: (pi: ExtensionAPI) => void): Promise<Extension> =>
		loadExtensionFromFactory(factory, cwd, bus, runtime);
	const manager = options.manager ?? SessionManager.inMemory(cwd, { id });
	const notices: string[][] = [];
	const errors: string[] = [];
	let now = 1000;
	let deliveries = 0;
	const extensions: Extension[] = [];
	for (let i = 0; i < (options.copies ?? 1); i++) {
		extensions.push(await load(pi => registerTurnNotifications(pi, (title, body) => {
			notices.push([title, body]);
			if (options.failNotify) throw new Error("synthetic backend failure");
		}, () => now)));
	}
	let view!: { read(): readonly AskCard[]; confirm(id: string, answer: string): void };
	const ask = await load(pi => {
		installAsk(pi, (_ctx, read, confirm) => {
			view = { read, confirm };
			return { changed() {}, dispose() {} };
		}, askChildEnv(createAskChannel()));
	});
	if (options.rpc) process.env[DELETE_GUARD_CHILD_ENV] = "1";
	try { extensions.push(ask, await load(deleteGuard)); }
	finally { delete process.env[DELETE_GUARD_CHILD_ENV]; }
	const registry = {} as ModelRegistry;
	const runner = new ExtensionRunner(extensions, runtime, cwd, manager, registry);
	const run = new AbortController();
	runner.onError(error => errors.push(error.error));
	runner.bindCore({
		getActiveTools: () => ["ask", "ask_reply"], getAllTools: () => [],
		appendEntry: manager.appendCustomEntry.bind(manager), sendMessage: () => { deliveries++; },
	} as unknown as Parameters<ExtensionRunner["bindCore"]>[0], {
		getSignal: () => run.signal, isIdle: () => false,
	} as Parameters<ExtensionRunner["bindCore"]>[1]);

	const dialogs: Array<{ show(): void; close(): void }> = [];
	const ui: ExtensionUIContext = {
		...runner.getUIContext(),
		select: async () => undefined,
		custom: (factory, opts) => new Promise((resolve, reject) => {
			const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} } as unknown as TUI;
			Promise.resolve(factory(tui, {} as Theme, {} as KeybindingsManager, resolve)).then(() => {
				dialogs.push({
					show: () => opts?.onHandle?.({ isFocused: () => true, isHidden: () => false } as OverlayHandle),
					close: () => resolve(undefined as never),
				});
			}, reject);
		}),
	};
	const bind = async () => {
		runner.setUIContext(ui, options.rpc ? "rpc" : "tui");
		await runner.emit({ type: "session_start", reason: "startup" });
	};
	const shutdown = () => runner.emit({ type: "session_shutdown", reason: "reload" });
	t.after(async () => {
		run.abort();
		await shutdown();
		runner.invalidate();
		assert.deepEqual(errors, []);
	});
	await bind();
	const start = () => runner.emit({ type: "agent_start" });
	await start();
	let seq = 0;
	async function question(action: "pending" | "early" | "failed" | "aborted" | "rebind" = "pending") {
		const toolCallId = `ask-${++seq}`;
		const params = { question: "PRIVATE QUESTION", options: ["PRIVATE OPTION"] };
		const message = assistant("toolUse");
		message.content = [{ type: "toolCall", name: "ask", id: toolCallId, arguments: params }];
		const messageEntryId = manager.appendMessage(message);
		const controller = new AbortController();
		const result = await ask.tools.get("ask")!.definition.execute(toolCallId, params, controller.signal,
			undefined, runner.createToolContext(toolCallId, controller.signal));
		const { card } = result.details as { card: AskCard };
		if (action === "early") view.confirm(card.questionId, "PRIVATE ANSWER");
		if (action === "aborted") controller.abort();
		if (action === "rebind") await bind();
		const isError = action === "failed" || action === "aborted";
		await runner.emit({ type: "tool_execution_end", toolCallId, toolName: "ask", result, isError });
		const receipt = manager.appendMessage({
			role: "toolResult", toolName: "ask", toolCallId, timestamp: now, isError,
			content: result.content, details: JSON.parse(JSON.stringify(result.details)),
		});
		await runner.emitBoundary({
			type: "turn_end", message, messageEntryId, turnIndex: seq, toolResultEntryIds: [receipt],
			toolResults: [], outcome: "completed",
		}, () => ({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true }));
		return card.questionId;
	}
	async function settle(reason: Parameters<typeof assistant>[0] = "stop") {
		await runner.emitMessageEnd({ type: "message_end", message: assistant(reason) });
		await runner.emit({ type: "agent_settled", aborted: false });
	}
	const review = () => runner.emitToolCall({
		type: "tool_call", toolName: "delete_file", toolCallId: "reused-id", input: { path: "PRIVATE PATH" },
	});
	return {
		manager, registry, notices, dialogs, run, bind, shutdown, start, question, settle, review,
		advance: (ms: number) => { now += ms; }, deliveries: () => deliveries,
		answer: (id: string) => view.confirm(id, "PRIVATE ANSWER"), pending: () => view.read().length,
	};
}

const questionNotice = () => [translate("turnNotify.title"), translate("turnNotify.question")];
const reviewNotice = () => [translate("turnNotify.title"), translate("turnNotify.approval")];

test("attention: coalesce local arrivals, not their identities; suppress only this pending batch's success", async t => {
	const a = await host(t, { copies: 2 });
	const first = await a.question("rebind");
	a.advance(300);
	await a.question();
	a.answer(first);
	assert.equal(a.pending(), 1);
	await a.bind();
	await a.settle();
	assert.deepEqual(a.notices, [questionNotice()]);
	await a.start();
	a.advance(2000);
	await a.settle();
	assert.deepEqual(a.notices[1], [translate("turnNotify.title"), translate("turnNotify.bodyWithSeconds", { elapsed: "2s" })]);
	const restored = await host(t, { manager: a.manager });
	assert.equal(restored.pending(), 1);
	assert.deepEqual(restored.notices, []);
});

test("attention: answered, uncommitted and parent-only cards stay silent; namesake runners are independent", async t => {
	const a = await host(t), b = await host(t), rpc = await host(t, { rpc: true });
	await a.question("early");
	await a.question("failed");
	await a.question("aborted");
	await rpc.question();
	assert.equal((await rpc.review())?.block, true);
	assert.equal(rpc.dialogs.length, 0);
	assert.deepEqual(a.notices, []);
	assert.deepEqual(rpc.notices, []);
	await a.question();
	await b.question();
	assert.deepEqual(a.notices, [questionNotice()]);
	assert.deepEqual(b.notices, [questionNotice()]);
	await a.shutdown();
	b.advance(1500);
	await b.question();
	assert.deepEqual(b.notices, [questionNotice(), questionNotice()]);
});

test("attention: a confirmed answer restores normal completion; errors and length retain elapsed time", async t => {
	const a = await host(t);
	const id = await a.question();
	a.answer(id);
	assert.equal(a.deliveries(), 1);
	a.advance(3000);
	await a.settle();
	for (const reason of ["error", "length"] as const) {
		await a.start();
		await a.question();
		a.advance(3000);
		await a.settle(reason);
	}
	const title = translate("turnNotify.title");
	assert.deepEqual(a.notices, [
		questionNotice(), [title, translate("turnNotify.bodyWithSeconds", { elapsed: "3s" })],
		questionNotice(), [title, translate("turnNotify.failedWithSeconds", { elapsed: "3s" })],
		questionNotice(), [title, translate("turnNotify.truncatedWithSeconds", { elapsed: "3s" })],
	]);
});

test("attention: only a mounted, live TUI review alerts; queued and aborted requests do not", async t => {
	const a = await host(t, { copies: 2 });
	const first = a.review(), second = a.review(), late = a.review(), queued = a.review();
	await flush();
	assert.equal(a.dialogs.length, 1);
	assert.deepEqual(a.notices, []);
	a.dialogs[0].show();
	a.dialogs[0].show();
	assert.deepEqual(a.notices, [reviewNotice()]);
	a.dialogs[0].close();
	assert.equal((await first)?.block, true);
	await flush();
	assert.equal(a.dialogs.length, 2);
	a.dialogs[1].show();
	a.dialogs[1].close();
	assert.equal((await second)?.block, true);
	await flush();
	assert.equal(a.dialogs.length, 3);
	a.run.abort();
	a.dialogs[2].show();
	assert.equal((await late)?.block, true);
	assert.equal((await queued)?.block, true);
	assert.deepEqual(a.notices, [reviewNotice(), reviewNotice()]);
});

test("attention: expired and replaced UI mounts cannot alert; observer failures cannot grant permission", async t => {
	let now = 100;
	t.mock.method(Date, "now", () => now);
	const a = await host(t, { failNotify: true });
	const retired = a.review();
	await flush();
	await a.bind();
	a.dialogs[0].show();
	a.dialogs[0].close();
	assert.equal((await retired)?.block, true);
	const expired = a.review();
	await flush();
	now += HUMAN_APPROVAL_TIMEOUT_MS;
	a.dialogs[1].show();
	a.dialogs[1].close();
	assert.equal((await expired)?.block, true);
	assert.deepEqual(a.notices, []);
	const live = a.review();
	await flush();
	a.dialogs[2].show();
	a.dialogs[2].close();
	assert.equal((await live)?.block, true);
	const id = await a.question();
	a.answer(id);
	assert.equal(a.deliveries(), 1);
	assert.deepEqual(a.notices, [reviewNotice(), questionNotice()]);
});

test("attention: disabled listener is inert and private signals carry only kind and empty identity", async t => {
	const a = await host(t, { copies: 0 });
	a.answer(await a.question());
	assert.equal(a.deliveries(), 1);
	const signals: unknown[][] = [];
	const off = listenForAttention(a.registry, (...args) => signals.push(args));
	t.after(off);
	a.answer(await a.question());
	const review = a.review();
	await flush();
	a.dialogs[0].show();
	a.dialogs[0].close();
	await review;
	assert.deepEqual(signals, [["question", {}], ["withdraw", {}], ["approval", {}]]);
	assert.equal(signals[0][1], signals[1][1]);
	assert.notEqual(signals[0][1], signals[2][1]);
});
