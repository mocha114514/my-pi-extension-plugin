import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { WorkerActivity } from "../../mpep/christina-mode/worker/control/activity.ts";
import { truncateLine, type WorkerMeta } from "../../mpep/christina-mode/worker/types.ts";

// Only the idle probe and completion sink are synthetic. No process, transcript
// or timer advancement is needed to exercise the real settlement path.
function fixture(t: TestContext) {
	const meta: WorkerMeta = { sessionId: "session", cwd: ".", createdAt: 0, updatedAt: 0 };
	const client = {
		async getState() { return { isStreaming: false, isCompacting: false, pendingMessageCount: 0 }; },
	} as unknown as ChristinaRpcClient;
	const reports: string[] = [];
	let changes = 0;
	const activity = new WorkerActivity({
		currentClient: () => client,
		generation: () => 1,
		backgroundAllowed: candidate => candidate === client,
		meta: () => meta,
		persistMeta() {},
		refreshIdentity: () => false,
		cancelPendingApprovals() {},
		clearSeenApprovals() {},
		approvalSize: () => 0,
		approvalRevision: () => 0,
		deferSettlement() {},
		deferCompaction() {},
		onPromptError: () => undefined,
		promptDispatch: () => undefined,
		stallTimeoutSeconds: () => 0,
		workerId: () => "w1",
		statusCall: () => "status",
		restartCall: () => "restart",
		recordRunCompletion(event, output) { reports.push(output?.text ?? event.eventType); },
		hooks: { onStateChange() { changes++; }, onWakeup() {} },
	});
	t.after(() => activity.clearTimers());
	const emit = (type: string, data?: object) => activity.handleRpcEvent(client, { type, ...data });
	const delta = (text: string) => emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
	const settle = async () => {
		emit("agent_settled", { aborted: false });
		await activity.confirmSettled(client, 0);
	};
	emit("agent_start");
	return { activity, client, meta, reports, emit, delta, settle, changes: () => changes };
}

test("incremental previews match the original first-line renderer at every chunk boundary", t => {
	const { activity, emit, delta } = fixture(t);
	for (const parts of [
		["", "\n", "hidden"],
		["line\r", "\nnext", "\nmore"],
		["a".repeat(200), "", "\nnot overflow"],
		["a".repeat(199), "b", "c", "more"],
		["a".repeat(196), "\ud83d", "\ude80", "xyz"],
		["b".repeat(512) + "\nnext"],
	]) {
		emit("agent_start");
		let text = "";
		for (const part of parts) {
			delta(part);
			text += part;
			assert.equal(activity.recentItems.at(-1)?.text, truncateLine(text, 200));
			assert.ok(activity["currentTextItem"].length <= 200);
		}
	}
});

test("a sealed preview stops rescanning without dropping updates or changing reset boundaries", t => {
	const { activity, client, emit, delta, changes } = fixture(t);
	const chunks = Array<string>(8).fill("x".repeat(64));
	const before = changes();
	// Count string units sent to the shared LF splitter, not elapsed time.
	// Keep instrumentation synchronous and restore it before any assertions.
	const split = String.prototype.split;
	let units = 0;
	const probe = t.mock.method(String.prototype, "split", function (this: string, ...args: unknown[]) {
		if (args[0] === "\n") units += this.length;
		return Reflect.apply(split, this, args);
	});
	let baseline = 0;
	try {
		let previous = "";
		for (const chunk of chunks) {
			previous += chunk;
			truncateLine(previous, 200);
		}
		baseline = units;
		units = 0;
		for (const chunk of chunks) delta(chunk);
	} finally { probe.mock.restore(); }
	t.diagnostic(`LF split input: ${baseline} -> ${units} UTF-16 units`);
	assert.equal(baseline, 2304);
	assert.ok(units <= 201);
	assert.equal(changes() - before, chunks.length);
	assert.equal(activity.recentItems.length, 1);
	assert.equal(activity.recentItems[0].text, "x".repeat(197) + "...");

	emit("tool_execution_start", { toolName: "read", toolCallId: "call" });
	delta("after tool\nhidden");
	assert.equal(activity.recentItems.at(-1)?.text, "after tool");
	activity.handleTaskBoundary({ kind: "followUp", sessionId: "session" });
	delta("next task\nhidden");
	assert.equal(activity.recentItems.at(-1)?.text, "next task");
	activity.invalidateBranch(client, true);
	delta("new branch");
	assert.deepEqual(activity.recentItems, [{ type: "text", text: "new branch" }]);
});

test("idle releases the RPC batch while retaining the full report, turns and latest usable stats", async t => {
	const { activity, reports, emit, delta, settle } = fixture(t);
	const body = "first line\n" + "正文🚀".repeat(80) + "\n";
	delta(body);
	const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: body }] };
	const messages = [
		{ role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 3, cacheRead: 4, cacheWrite: 5 } },
		{ role: "toolResult", content: [{ type: "image", data: "synthetic attachment" }] },
		assistant,
	];
	emit("turn_end", { message: assistant });
	emit("agent_end", { messages });
	await settle();
	assert.equal(activity.status, "idle");
	assert.equal(activity.lastMessages, undefined);
	assert.equal(activity.recentItems.at(-1)?.text, "first line");
	assert.equal(activity.contextTokens, 32);
	assert.equal(activity.turns, 1);
	assert.equal(activity.finalOutput, body);
	assert.deepEqual(reports, [body]);
});

test("navigation compares a detached terminal error and never clears an unrelated failure", async t => {
	const { activity, client, meta, emit, reports, settle } = fixture(t);
	const failed = {
		role: "assistant", stopReason: "error", errorMessage: "  terminal failure  ",
		content: [{ type: "text", text: "discarded body" }], usage: { totalTokens: 17 },
	};
	const messages = [failed, { role: "toolResult", content: ["unrelated"] }];
	emit("agent_end", { messages });
	await settle();
	assert.equal(activity.status, "error");
	assert.equal(activity.contextTokens, 17);
	assert.equal(meta.lastError, "terminal failure");
	assert.notEqual(activity.lastMessages, messages);
	assert.notEqual(activity.lastMessages?.[0], failed);
	assert.deepEqual(activity.lastMessages?.[0].content, []);
	failed.errorMessage = "changed after settlement";
	activity.invalidateBranch(client, true);
	assert.equal(meta.lastError, undefined);
	assert.equal(activity.status, "idle");
	assert.equal(activity.lastMessages, undefined);

	emit("agent_start");
	emit("agent_end", { messages });
	await settle();
	meta.lastError = "separate failure";
	activity.invalidateBranch(client, true);
	assert.equal(meta.lastError, "separate failure");
	assert.equal(activity.status, "error");
	assert.deepEqual(reports, ["worker_stopped_with_error", "worker_stopped_with_error"]);
});
