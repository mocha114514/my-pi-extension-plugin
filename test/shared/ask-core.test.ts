import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { COMPACTION_HANDOFF } from "../../mpep/shared/compaction-request.ts";
import {
	askChildEnv, createAskCard, createAskChannel, getAskBridge, readChildAsk,
	type AskCard, type ChildAsk,
} from "../../mpep/shared/ask.ts";

type Context = ExtensionToolContext;
type Notice = Parameters<ExtensionAPI["sendMessage"]>[0];
type View = {
	read: () => readonly AskCard[];
	confirm: (id: string, answer: string) => void;
	changes: number;
	disposed: boolean;
};

/** Real Pi event bus, independent tool and widget fakes. No preferences, files or model calls. */
function setup(t: TestContext, mode: Context["mode"] = "tui", channel?: string) {
	let sessionId = "first";
	let idle = true;
	const controller = new AbortController();
	const ctx = {
		get signal() { return idle ? undefined : controller.signal; },
		mode, hasUI: true, isIdle: () => idle, sessionManager: { getSessionId: () => sessionId },
	} as unknown as Context;
	type Handler = (event: object, context: Context) => unknown;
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
		sendMessage(message: Notice, options: unknown) {
			assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
			notices.push(message);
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
	function start(id = sessionId) {
		sessionId = id;
		handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	}
	const shutdown = () => handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "new" }, ctx);
	const call = (name: string, args: object, signal?: AbortSignal) =>
		tools.get(name)!.execute("tool-call", args, signal, undefined, ctx);
	const ask = (question: string, options?: string[]) => call("ask", { question, options });
	const reply = (questionId: string, answer: string) => call("ask_reply", { questionId, answer });
	const emit = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
	function context(): Notice[] {
		const result = emit("context", { messages: [] }) as { messages: Notice[] } | undefined;
		return result?.messages ?? [];
	}
	const setIdle = (value: boolean) => { idle = value; };
	start();
	return { pi, ctx, start, shutdown, dispose, ask, reply, call, views, tools, notices, emit, context, setIdle };
}

function child(deliver: ChildAsk["deliver"]): ChildAsk {
	return { source: "Christina worker alpha", taskId: "task-a", card: createAskCard("Which branch?", ["main"]), deliver };
}

test("Ask: return immediately, append during answering and send exactly once at zero pending", async t => {
	const { ask, views: [view], notices } = setup(t, "tui", createAskChannel());
	const firstResult = await ask("Which branch?", ["main", "dev"]);
	await ask("Why?", []);
	const [first, second] = view.read();
	assert.notEqual(first.questionId, second.questionId);
	assert.deepEqual(firstResult.details, { card: first });
	assert.deepEqual(first.options, ["main", "dev"]);
	assert.equal(view.changes, 2);
	view.confirm(second.questionId, "Use a separate sandbox.");
	view.confirm(second.questionId, "Do not overwrite me");
	view.confirm("unknown", "ignored");
	assert.deepEqual(view.read(), [first]);
	assert.equal(view.changes, 3);

	await ask("Which branch?");
	const third = view.read()[1];
	assert.notEqual(third.questionId, first.questionId);
	assert.deepEqual(third.options, []);
	view.confirm(first.questionId, "dev");
	view.confirm(third.questionId, "  ");
	assert.equal(notices.length, 0);
	view.confirm(third.questionId, "custom/branch");
	view.confirm(third.questionId, "duplicate");
	assert.deepEqual(view.read(), []);
	assert.equal(view.changes, 6);
	assert.equal(notices.length, 1);
	const payload = {
		source: "user",
		answers: [
			{ questionId: first.questionId, question: first.question, answer: "dev" },
			{ questionId: second.questionId, question: second.question, answer: "Use a separate sandbox." },
			{ questionId: third.questionId, question: third.question, answer: "custom/branch" },
		],
	};
	assert.deepEqual(notices[0].details, payload);
	assert.ok(String(notices[0].content).includes(JSON.stringify(payload)));
	await ask("Next?");
	view.confirm(view.read()[0].questionId, "next answer");
	assert.equal(notices.length, 2);
	assert.ok(!String(notices[1].content).includes(first.questionId));
});

test("Ask: UI rebind preserves live work; retirement invalidates callbacks, partial answers and routes", async t => {
	const { pi, ask, reply, start, shutdown, dispose, notices, views } = setup(t);
	const original = getAskBridge(pi)!;
	await ask("Old A?");
	await ask("Old B?");
	const [a, b] = views[0].read();
	views[0].confirm(a.questionId, "old answer");
	start();
	assert.equal(getAskBridge(pi), original);
	assert.ok(views[0].disposed);
	views[0].confirm(b.questionId, "stale view");
	assert.deepEqual(views[1].read(), [b]);
	assert.equal(notices.length, 0);
	const request = child(async () => assert.fail("retired route"));
	assert.ok(original.register(request));
	shutdown();
	assert.ok(original.signal.aborted && views[1].disposed);
	assert.equal(getAskBridge(pi), undefined);
	assert.equal(original.register(request), undefined);
	await assert.rejects(ask("Too late?"), /not active/);
	start("second");
	assert.notEqual(getAskBridge(pi), original);
	views[1].confirm(b.questionId, "retired view");
	await assert.rejects(reply(request.card.questionId, "wrong session"), /No pending/);
	await ask("New?");
	views[2].confirm(views[2].read()[0].questionId, "new answer");
	assert.equal(notices.length, 2);
	assert.ok(!String(notices[1].content).includes("old answer"));
	dispose();
	start();
	assert.equal(getAskBridge(pi), undefined);
	assert.ok(views[2].disposed);
});

test("Ask: only explicit RPC can go upward; serving a child needs no upward channel", async t => {
	for (const mode of ["print", "json", "rpc"] as const) {
		const runtime = setup(t, mode, mode === "rpc" ? undefined : createAskChannel());
		await assert.rejects(runtime.ask("Anyone?"), /direct-parent RPC channel/);
		assert.equal(runtime.views.length, 0);
		assert.equal(runtime.notices.length, 0);
		if (mode === "rpc") assert.ok(getAskBridge(runtime.pi));
	}
	const { ask, call, views } = setup(t);
	await assert.rejects(ask("   "), /non-empty/);
	await assert.rejects(call("ask", { question: "Cancelled?" }, AbortSignal.abort()), /abort/i);
	assert.deepEqual(views[0].read(), []);
});

test("Ask: independent upward and downward routes, no automatic forwarding or child UI", async t => {
	const channel = createAskChannel();
	const owner = setup(t);
	const middle = setup(t, "rpc", channel);
	const leafReplies: string[] = [];
	const leaf = child(async answer => { leafReplies.push(answer); return "queued"; });
	const bridge = getAskBridge(middle.pi)!;
	assert.ok(bridge.register(leaf));
	assert.equal(middle.views.length, 0);
	assert.equal(middle.notices.length, 1);
	assert.equal(owner.notices.length, 0);

	const result = await middle.ask("Which branch is in scope?");
	const event = JSON.parse(JSON.stringify({ type: "tool_execution_end", toolName: "ask", isError: false, result }));
	const card = readChildAsk(event, channel);
	assert.ok(card);
	const answers: string[] = [];
	assert.ok(getAskBridge(owner.pi)!.register({
		card, source: "Subagent beta", taskId: "task-b",
		async deliver(answer) { answers.push(answer); return "started"; },
	}));
	assert.deepEqual(owner.views[0].read(), []);
	assert.equal(owner.notices[0].display, false);
	assert.deepEqual(owner.notices[0].details, { source: "Subagent beta", taskId: "task-b", ...card });
	await assert.rejects(owner.reply(leaf.card.questionId, "main"), /No pending/);
	await assert.rejects(middle.reply(card.questionId, "main"), /No pending/);
	await owner.reply(card.questionId, "Only main is in scope.");
	assert.deepEqual(answers, ["Only main is in scope."]);
	assert.deepEqual(leafReplies, []);
	await middle.reply(leaf.card.questionId, "main");
	assert.deepEqual(leafReplies, ["main"]);
	assert.equal(middle.notices.length, 1);
});

test("Ask: one in-flight delivery per ID, retry only while live, never reopen accepted or cancelled IDs", async t => {
	const { pi, reply, tools, notices } = setup(t);
	const bridge = getAskBridge(pi)!;
	const schema = tools.get("ask_reply")!.parameters;
	assert.ok("properties" in schema && schema.properties && typeof schema.properties === "object");
	assert.deepEqual(Object.keys(schema.properties), ["questionId", "answer"]);
	assert.ok("additionalProperties" in schema && schema.additionalProperties === false);
	const gate = Promise.withResolvers<"started">();
	let calls = 0;
	const request = child(async () => {
		if (++calls === 1) throw new Error("rejected by transport");
		return gate.promise;
	});
	const id = request.card.questionId;
	const cancel = bridge.register(request);
	assert.ok(cancel);
	assert.equal(bridge.register({ ...request, source: "different worker" }), undefined);
	await assert.rejects(reply(id, "   "), /written response/);
	await assert.rejects(reply(id, "main"), /rejected by transport/);
	const sending = reply(id, "main");
	await assert.rejects(reply(id, "main"), /already being sent/);
	gate.resolve("started");
	await sending;
	cancel();
	assert.equal(bridge.register(request), undefined);
	await assert.rejects(reply(id, "main"), /No pending/);
	assert.equal(calls, 2);
	assert.equal(notices.length, 1);

	const late = Promise.withResolvers<"queued">();
	const other = child(() => late.promise);
	const withdraw = bridge.register(other)!;
	const pending = reply(other.card.questionId, "custom");
	withdraw();
	late.resolve("queued");
	await assert.rejects(pending, /expired/);
	await assert.rejects(reply(other.card.questionId, "again"), /No pending/);
});

test("Ask: Escape or dequeue recovers the whole answer batch on the next request, never wakes again", async t => {
	for (const aborted of [true, false]) {
		const { ask, views: [view], emit, context, notices, setIdle } = setup(t);
		setIdle(false);
		await ask("Branch?");
		await ask("Why?");
		for (const card of view.read()) view.confirm(card.questionId, `Answer: ${card.question}`);
		assert.deepEqual(view.read(), []);
		assert.deepEqual(context(), [], "the steer may still be queued");
		emit("turn_end", { context: { pendingMessages: [] } });
		if (aborted) emit("agent_settled", { aborted });
		for (const stopReason of ["aborted", "error", "toolUse"]) {
			emit("turn_start");
			const recovered = context();
			assert.equal(recovered.length, 1);
			assert.equal(recovered[0].content, notices[0].content);
			assert.deepEqual(recovered[0].details, notices[0].details);
			emit("message_end", { message: { role: "assistant", stopReason } });
		}
		assert.deepEqual(context(), []);
		assert.equal(notices.length, 1);
	}
});

test("Ask: real FIFO head protects hidden notices; normal delivery and idle sends are not replayed", async t => {
	const { ask, views: [view], emit, context, notices, setIdle } = setup(t);
	async function answer() {
		await ask("Branch?");
		view.confirm(view.read()[0].questionId, "main");
	}
	await answer(); // Idle startup does not enter the clearable queue.
	setIdle(false);
	await answer();
	const head = { role: "custom", customType: "other-extension" };
	emit("turn_end", { context: { pendingMessages: [head] } });
	emit("turn_start");
	emit("message_start", { message: head });
	assert.deepEqual(context(), []);
	emit("message_start", { message: { role: "custom", ...notices[1] } });
	emit("agent_before_settle", { context: { pendingMessages: [] } });
	assert.deepEqual(context(), []);
	assert.equal(notices.length, 2);
});

test("Ask: only live child questions survive dequeue, retries and same-session UI rebinding", async t => {
	const { pi, emit, context, notices, setIdle, reply, start, shutdown } = setup(t);
	setIdle(false);
	const bridge = getAskBridge(pi)!;
	const cancel = bridge.register(child(async () => "queued"))!;
	const answered = child(async () => "started");
	const live = child(async () => "queued");
	assert.ok(bridge.register(answered));
	assert.ok(bridge.register(live));
	emit("agent_before_settle", { context: { pendingMessages: [] } });
	cancel();
	start();
	assert.deepEqual(context().map(m => m.content), [notices[1].content, notices[2].content]);
	emit("message_end", { message: { role: "assistant", stopReason: "error" } });
	await reply(answered.card.questionId, "main");
	assert.deepEqual(context().map(m => m.content), [notices[2].content]);
	shutdown();
	start("another");
	assert.deepEqual(context(), []);
	assert.equal(notices.length, 3);
});

test("Ask: a queued compaction holds a whole answer batch and only live questions until resume", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { pi, ctx, ask, views: [view], notices, emit, setIdle } = setup(t);
	const bridge = getAskBridge(pi)!;
	const request = { sessionManager: ctx.sessionManager, sessionId: ctx.sessionManager.getSessionId() };
	setIdle(false);
	pi.events.emit(COMPACTION_HANDOFF, { kind: "hold", request });
	await ask("A?");
	await ask("B?");
	for (const card of view.read()) view.confirm(card.questionId, card.question);
	const cancel = bridge.register(child(async () => "started"))!;
	const live = child(async () => "queued");
	assert.ok(bridge.register(live));
	setIdle(true);
	emit("agent_settled", { aborted: false });
	t.mock.timers.tick(200);
	assert.equal(notices.length, 0, "the idle-to-compaction gap is reserved");
	setIdle(false);
	emit("session_before_compact");
	cancel();
	emit("session_compact", { willRetry: false });
	pi.events.emit(COMPACTION_HANDOFF, { kind: "resume", request, text: "continue" });
	t.mock.timers.tick(200);
	assert.equal(notices.length, 0, "terminal event is not controller teardown");
	setIdle(true);
	t.mock.timers.tick(60_000);
	assert.equal(notices.length, 0, "idle during resume preflight is not permission to wake");
	setIdle(false);
	emit("agent_start");
	emit("turn_start");
	assert.deepEqual(notices.map(n => n.customType), ["mpep-ask-answers", "mpep-ask-child"]);
	assert.match(String(notices[0].content), /A[?].*B[?]/);
	assert.ok(String(notices[1].content).includes(live.card.questionId));
	t.mock.timers.tick(500);
	assert.equal(notices.length, 2);
});

test("Ask: cancelled navigation and failed compaction release held answers only in the owning session", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const path of ["tree", "failure", "retire"] as const) {
		const { ask, views: [view], notices, emit, setIdle, start, shutdown } = setup(t);
		setIdle(false);
		emit(path === "failure" ? "session_before_compact" : "session_before_tree");
		await ask("Pending?");
		view.confirm(view.read()[0].questionId, "answer");
		if (path === "failure") emit("session_compact_failed", { aborted: true });
		t.mock.timers.tick(300);
		assert.equal(notices.length, 0);
		if (path === "retire") {
			shutdown();
			start("new session");
		}
		// A cancelled navigation does not emit session_tree.
		setIdle(true);
		t.mock.timers.tick(500);
		assert.equal(notices.length, path === "retire" ? 0 : 1);
	}
});

test("Ask: explicit recovery replays a projected batch; failure without omission does not", async t => {
	for (const path of ["retry", "settled", "continued", "failed"] as const) {
		const { ask, views: [view], notices, emit, context, setIdle } = setup(t);
		setIdle(false);
		await ask("Which one?");
		view.confirm(view.read()[0].questionId, "A");
		emit("turn_end", { context: { pendingMessages: [] } });
		assert.equal(context()[0].content, notices[0].content);
		emit("message_end", { message: { role: "assistant", stopReason: "length" } });
		if (path === "retry") {
			emit("session_compact", { reason: "overflow", willRetry: true });
			emit("agent_start");
			assert.equal(context()[0].content, notices[0].content);
			emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
		} else if (path === "failed") {
			emit("session_compact_failed", { reason: "overflow", willRetry: false });
		}
		if (path !== "continued") emit("agent_settled", { aborted: false });
		assert.deepEqual(context(), []);
		assert.equal(notices.length, 1);
	}
});

test("Ask: recover only the omitted answer batch before another request in the same run", async t => {
	const { ask, views: [view], notices, emit, context, setIdle, ctx } = setup(t);
	setIdle(false);
	await ask("A?");
	await ask("B?");
	for (const card of view.read()) view.confirm(card.questionId, card.question);
	const boundary = { context: { pendingMessages: [] } };
	emit("turn_end", boundary);
	assert.deepEqual(context().map(n => n.content), [notices[0].content]);

	// A later message_end handler replaced the provisional reply. Pi records
	// the actual entry in turn_end and omits it before the failed summary.
	const message = { role: "assistant", stopReason: "length" };
	emit("message_end", { message: { ...message, stopReason: "stop" } });
	emit("turn_end", { ...boundary, message, messageEntryId: "truncated" });
	Object.assign(ctx.sessionManager, {
		getLeafEntry: () => ({ type: "context_edit", id: "tail", targetId: "other", replacement: null, parentId: "omit" }),
		getEntry: (id: string) => id === "omit" ? {
			type: "context_edit", id, targetId: "truncated", replacement: null, parentId: "truncated",
		} : undefined,
	});
	emit("session_compact_failed", { reason: "overflow", willRetry: false });
	emit("agent_start");
	emit("turn_start");
	assert.deepEqual(context().map(n => n.content), [notices[0].content]);
	assert.match(String(notices[0].content), /A[?].*B[?]/);
	// The retry limit also reports failure but does not omit this attempt.
	emit("message_end", { message });
	emit("turn_end", { ...boundary, message, messageEntryId: "kept" });
	emit("session_compact_failed", { reason: "overflow", willRetry: false });
	emit("agent_settled", { aborted: false });
	assert.deepEqual(context(), []);
	assert.equal(notices.length, 1);
});

test("Ask: a withdrawn FIFO notice is hidden by route, not by text or by ID alone", t => {
	const { pi, notices, emit, setIdle } = setup(t);
	setIdle(false);
	const bridge = getAskBridge(pi)!;
	const revoke = bridge.register(child(async () => "queued"))!;
	const delivered = bridge.register(child(async () => "started"))!;
	const [first, second] = notices.map(n => ({ ...n, role: "custom", timestamp: 1 }));
	revoke();
	emit("message_start", { message: first });
	emit("message_start", { message: second });
	delivered(); // Revocation after delivery must not erase existing conversation.
	const others = [
		second,
		{ ...first, customType: "other-plugin" },
		{ ...first, details: { ...first.details as object, taskId: "different" } },
		{ ...first, role: "user" },
	];
	const messages = structuredClone([first, ...others]);
	for (let i = 0; i < 2; i++) {
		assert.deepEqual(emit("context", { messages }), { messages: others });
	}
	assert.deepEqual(messages, [first, ...others]);
});
