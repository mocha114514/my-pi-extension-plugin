import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COMPACTION_HANDOFF, compactionIdentity, type CompactionHandoff } from "../../mpep/shared/compaction-request.ts";
import { DELETE_CANCEL_PREFIX, encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";
import type { RpcEvent, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/rpc/client.ts";
import { DeleteApprovalBroker, type DeleteApprovalOwnership } from "../../mpep/subagent/delete-approval/broker.ts";
import { installSubagentNotices, type SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";

function pendingApprovals(queue: (content: string, guard: SubagentNoticeGuard) => void) {
	let ownership: DeleteApprovalOwnership = "owned";
	let available = true;
	let onEvent!: (event: RpcEvent) => void;
	let onUIRequest!: RpcUIRequestHandler;
	const broker = new DeleteApprovalBroker(queue, () => available);
	const run = broker.openRun({
		instanceId: "test-child",
		agent: "fixture",
		isCurrent: () => ownership,
		client: {
			alive: true,
			onEvent(listener) { onEvent = listener; return () => {}; },
			onUIRequest(listener) { onUIRequest = listener; return () => {}; },
			onExit: () => () => {},
		},
	});
	onEvent({ type: "agent_start" });
	onEvent({ type: "turn_start" });
	return {
		broker,
		run,
		setOwnership: (value: DeleteApprovalOwnership) => { ownership = value; },
		setAvailable: (value: boolean) => { available = value; },
		startTool: (toolCallId: string) => onEvent({ type: "tool_execution_start", toolCallId }),
		request(toolCallId: string) {
			onEvent({ type: "tool_execution_start", toolCallId });
			const replies: RpcUIResponse[] = [];
			assert.equal(onUIRequest({
				method: "select",
				title: encodeDeleteRequest({
					toolCallId, toolName: "bash", cwd: ".", command: "fixture command", reasons: ["fixture"], arguments: {},
				}),
				options: ["deny", "approve"],
			}, response => { replies.push(response); return true; }), true);
			return replies;
		},
		cancel: (toolCallId: string) => onUIRequest({ method: "notify", message: DELETE_CANCEL_PREFIX + toolCallId }, () => false),
	};
}

function noticeBus() {
	const listeners = new Set<(data: unknown) => void>();
	return {
		on(channel: string, listener: (data: unknown) => void) {
			assert.equal(channel, COMPACTION_HANDOFF);
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		handoff(signal: CompactionHandoff) {
			for (const listener of [...listeners]) listener(signal);
		},
		count: () => listeners.size,
	};
}

/** The scheduler assertions below compare logical rows. Keep the real wire
 * payload intact through message_start, message_end and both context hooks. */
function summaries(content: string): string {
	const { events, ...envelope } = JSON.parse(content);
	assert.deepEqual(envelope, {
		protocol: "subagent/v1", source: "subagent-extension", kind: "wakeup_batch", origin: "plugin",
	});
	assert.ok(Array.isArray(events) && events.length > 0);
	return events.map(event => {
		assert.equal(typeof event.eventType, "string");
		assert.equal(typeof event.summary, "string");
		return event.summary;
	}).join("\n");
}

function noticeRunner(events = noticeBus(), owner?: ExtensionContext) {
	const sessionManager = owner?.sessionManager ?? { getSessionId: () => "shared-id" } as ExtensionContext["sessionManager"];
	let idle = true;
	const listeners = new Map<string, (event: object) => unknown>();
	const messages: Array<{ content: string; details?: unknown }> = [];
	const sent: Array<{ content: string; triggerTurn: boolean }> = [];
	const pi = {
		events,
		on(type: string, listener: (event: object) => unknown) { listeners.set(type, listener); },
		sendMessage(message: { content: string; details?: unknown }, options: { triggerTurn: boolean }) {
			messages.push(message);
			sent.push({ content: summaries(message.content), triggerTurn: options.triggerTurn });
		},
	};
	const emit = (type: string, fields = {}) => listeners.get(type)?.({ type, ...fields });
	const deliver = (index: number) => {
		const message = { role: "custom", ...messages[index] };
		emit("message_start", { message });
		return message;
	};
	return {
		...installSubagentNotices(pi as unknown as ExtensionAPI, () => ({ isIdle: () => idle, sessionManager, modelRegistry: owner?.modelRegistry })),
		request: () => ({ sessionManager, sessionId: sessionManager.getSessionId() }),
		sent,
		emit,
		deliver,
		consume(index: number) {
			const message = deliver(index);
			const result = emit("message_end", { message }) as { message: object } | undefined;
			return result?.message ?? message;
		},
		project(phase: "context" | "context_with_system", history: object[]) {
			const messages = structuredClone(history);
			const result = emit(phase, { messages }) as { messages: object[] } | undefined;
			return result?.messages ?? messages;
		},
		assistantEnd(stopReason = "stop") { emit("message_end", { message: { role: "assistant", stopReason } }); },
		context() {
			const result = emit("context", { messages: [] }) as { messages: Array<{ content: string }> } | undefined;
			return result?.messages.map(message => summaries(message.content)) ?? [];
		},
		setIdle: (value: boolean) => { idle = value; },
		startRequest: (toolCallId = "request") => emit("tool_execution_start", { toolName: "request_compaction", toolCallId }),
		endRequest: (toolCallId = "request", accepted = true) => emit("tool_execution_end", {
			toolName: "request_compaction", toolCallId, result: { terminate: accepted }, isError: !accepted,
		}),
	};
}

test("ownership recovery wakes a live request once per retry edge, including retry seen only on an RPC event", () => {
	const notices: string[] = [];
	const approvals = pendingApprovals(text => notices.push(text));
	approvals.request("call");
	const [{ requestId }] = approvals.broker.list();
	assert.equal(notices.length, 1);

	approvals.setOwnership("retry");
	approvals.startTool("unrelated");
	approvals.setOwnership("owned");
	assert.equal(approvals.broker.list(requestId)[0].ownership, "owned");
	assert.match(notices[1], /Ownership could be verified again/);
	assert.ok(notices[1].includes(requestId));
	assert.equal(approvals.run.hasPending(), true);
	approvals.broker.list();
	assert.equal(notices.length, 2);

	approvals.setOwnership("retry");
	assert.equal(approvals.run.hasPending(), true);
	assert.equal(approvals.broker.list(requestId)[0].ownership, "retry");
	approvals.setOwnership("owned");
	assert.equal(approvals.run.hasPending(), true);
	approvals.broker.list();
	assert.equal(notices.length, 3);
});

test("reconciliation does not wake cancelled, directly decided, or disabled requests", () => {
	const keys: string[] = [];
	const approvals = pendingApprovals((_text, guard) => keys.push(guard.key));
	approvals.setOwnership("retry");
	const cancelled = approvals.request("cancelled");
	approvals.request("decided");
	approvals.request("retained");
	const [cancelledId, decidedId, retainedId] = keys;

	approvals.setOwnership("owned");
	approvals.cancel("cancelled");
	assert.deepEqual(cancelled, [{ cancelled: true }]);
	assert.throws(() => approvals.broker.decide(cancelledId, "deny", "fixture"), /retired/);
	approvals.broker.decide(decidedId, "deny", "fixture");
	assert.deepEqual(keys, [cancelledId, decidedId, retainedId, retainedId]);

	approvals.setOwnership("retry");
	approvals.run.hasPending();
	approvals.setAvailable(false);
	approvals.setOwnership("owned");
	assert.equal(approvals.run.hasPending(), false);
	assert.equal(keys.length, 4);
});

test("only the runner that requested compaction suppresses wakes, including the idle-to-compact gap", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const a = noticeRunner();
	const b = noticeRunner();
	const legacyPending = Symbol.for("mpep.compact-forewarn.pending");
	const previous = Object.getOwnPropertyDescriptor(globalThis, legacyPending);
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, legacyPending, previous);
		else Reflect.deleteProperty(globalThis, legacyPending);
	});
	Reflect.set(globalThis, legacyPending, true);
	a.setIdle(false);
	a.startRequest();
	a.queue("during request execution");
	assert.equal(a.sent.length, 0);
	b.queue("independent idle runner");
	assert.deepEqual(b.sent, [{ content: "independent idle runner", triggerTurn: true }]);

	// A different SDK runner can clear the legacy boolean without cancelling A's request.
	Reflect.set(globalThis, legacyPending, false);
	a.endRequest();
	a.setIdle(true);
	a.emit("agent_settled", { aborted: false });
	a.queue("forewarn hasn't entered compact yet");
	assert.deepEqual(a.sent, [
		{ content: "during request execution", triggerTurn: false },
		{ content: "forewarn hasn't entered compact yet", triggerTurn: false },
	]);

	a.setIdle(false);
	a.emit("session_before_compact");
	a.queue("during compaction");
	b.queue("another independent wake");
	assert.deepEqual(b.sent.at(-1), { content: "another independent wake", triggerTurn: true });
	a.emit("session_compact");
	t.mock.timers.tick(0);
	assert.equal(a.sent.length, 2); // Terminal event precedes controller teardown.
	a.setIdle(true);
	t.mock.timers.tick(250);
	assert.deepEqual(a.sent.at(-1), { content: "during compaction", triggerTurn: true });
});

test("C12: another runner's first hold or cancellation cannot release our notice guard", () => {
	const bus = noticeBus();
	let header = {};
	const manager = { getSessionId: () => "shared-id", getHeader: () => header };
	const context = () => ({ sessionManager: manager, modelRegistry: {} }) as ExtensionContext;
	const local = context();
	const runner = noticeRunner(bus, local);
	const own = compactionIdentity(local);
	const peer = compactionIdentity(context());
	runner.startRequest();
	bus.handoff({ kind: "hold", request: peer });
	bus.handoff({ kind: "hold", request: own });
	runner.endRequest();
	bus.handoff({ kind: "cancelled", request: peer });
	bus.handoff({ kind: "cancelled", request: { ...own } });
	runner.queue("still waiting");
	header = {}; // Replacement can precede the original cancellation.
	bus.handoff({ kind: "cancelled", request: own });
	runner.queue("ready");
	assert.deepEqual(runner.sent.map(message => message.triggerTurn), [false, true]);
	assert.equal(bus.count(), 0);
});

test("boundary handoff releases only its own queued request without a session_compact event", () => {
	const bus = noticeBus();
	const a = noticeRunner(bus);
	const b = noticeRunner(bus);
	const first = a.request();
	const second = b.request();
	a.startRequest();
	b.startRequest();
	bus.handoff({ kind: "hold", request: { ...first, sessionId: "other" } });
	bus.handoff({ kind: "hold", request: second });
	bus.handoff({ kind: "hold", request: first });
	a.endRequest();
	b.endRequest();
	a.emit("agent_settled", { aborted: false });
	bus.handoff({ kind: "continued", request: { ...first } });
	a.queue("not the same request");
	bus.handoff({ kind: "resume", request: first, text: "continue" });
	a.queue("completion");
	const approvals = pendingApprovals(a.queue);
	approvals.request("waiting");
	b.queue("still queued");
	assert.deepEqual(a.sent.map(message => message.triggerTurn), [false, true, true]);
	assert.equal(b.sent[0].triggerTurn, false);
	bus.handoff({ kind: "continued", request: second });
	b.queue("done");
	assert.equal(b.sent[1].triggerTurn, true);
	assert.equal(bus.count(), 0);
});

test("handoff cancellation beats late tool success and cannot release an unrelated compaction gate", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const bus = noticeBus();
	const runner = noticeRunner(bus);
	const request = runner.request();
	runner.startRequest();
	bus.handoff({ kind: "hold", request });
	runner.queue("during call");
	bus.handoff({ kind: "cancelled", request });
	runner.endRequest();
	assert.equal(runner.sent[0].triggerTurn, true);
	const next = runner.request();
	runner.startRequest();
	bus.handoff({ kind: "hold", request: next });
	runner.endRequest();
	bus.handoff({ kind: "cancelled", request });
	runner.queue("unrelated cancellation");
	assert.equal(runner.sent[1].triggerTurn, false);
	runner.emit("session_before_compact");
	bus.handoff({ kind: "cancelled", request: next });
	runner.queue("wait for controller teardown");
	assert.equal(runner.sent.length, 2);
	runner.emit("session_compact_failed");
	t.mock.timers.tick(0);
	assert.equal(runner.sent[2].triggerTurn, true);
	runner.startRequest();
	runner.clear();
	assert.equal(bus.count(), 0);
});

test("blocked, aborted, and preflight-failed compaction requests do not leave wake suppression behind", () => {
	const runner = noticeRunner();
	runner.startRequest();
	runner.queue("blocked request");
	runner.endRequest("request", false);
	assert.deepEqual(runner.sent, [{ content: "blocked request", triggerTurn: true }]);

	runner.startRequest();
	runner.endRequest();
	runner.emit("agent_settled", { aborted: true });
	runner.queue("after abort");

	runner.startRequest();
	runner.endRequest();
	runner.emit("agent_settled", { aborted: false });
	runner.emit("session_compact_failed"); // No session_before_compact: nothing to compact.
	runner.queue("after prepare failure");
	assert.deepEqual(runner.sent.slice(1), [
		{ content: "after abort", triggerTurn: true },
		{ content: "after prepare failure", triggerTurn: true },
	]);
});

test("compaction batches one live approval wake and drops notices answered or cancelled before the resumed turn", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	runner.emit("session_before_compact");
	approvals.setOwnership("retry");
	approvals.request("retained");
	approvals.request("decided");
	approvals.request("cancelled");
	const [{ requestId: retained }, { requestId: decided }, { requestId: cancelled }] = approvals.broker.list();
	approvals.setOwnership("owned");
	approvals.run.hasPending();
	approvals.broker.decide(decided, "deny", "fixture");
	approvals.cancel("cancelled");
	runner.queue("regular completion");
	assert.equal(runner.sent.length, 0);

	runner.emit("session_compact");
	runner.emit("turn_start"); // Native continuation: safe to steer even while not idle.
	t.mock.timers.tick(250);
	const [batch] = runner.sent;
	assert.equal(runner.sent.length, 1);
	assert.equal(batch.triggerTurn, true);
	assert.equal(batch.content.split("\n").length, 2);
	assert.ok(batch.content.includes(retained));
	assert.match(batch.content, /Ownership could be verified again/);
	assert.ok(batch.content.includes("regular completion"));
	assert.ok(!batch.content.includes(decided) && !batch.content.includes(cancelled));
});

test("a revoked approval leaves no model reminder when its FIFO ticket is consumed", () => {
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	approvals.request("withdrawn");
	assert.equal(runner.sent.length, 1);
	approvals.cancel("withdrawn");
	assert.deepEqual(runner.project("context", [runner.consume(0)]), []);
});

test("a mixed FIFO batch keeps unverified approvals and unrelated rows in order through first delivery", () => {
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	runner.startRequest();
	approvals.request("withdrawn");
	runner.queue("completion", { key: "delivery:fixture", isLive: () => true });
	const replies = approvals.request("pending");
	let batching = true;
	runner.queue("unrelated", { key: "other-route", isLive: () => batching });
	runner.queue("plain");
	runner.endRequest("request", false);
	assert.equal(runner.sent.length, 1);
	const [withdrawn, retained] = approvals.broker.list();
	const lines = runner.sent[0].content.split("\n");
	assert.ok(lines[0].includes(withdrawn.requestId));
	assert.ok(lines[2].includes(retained.requestId));

	batching = false;
	approvals.setOwnership("retry");
	approvals.cancel("withdrawn");
	assert.equal(approvals.broker.list(retained.requestId)[0].ownership, "retry");
	const history = [runner.consume(0)];
	const first = runner.project("context", history);
	const final = runner.project("context_with_system", first);
	const content = ["completion", lines[2], "unrelated", "plain"].join("\n");
	assert.deepEqual(final, history);
	assert.equal(summaries((final[0] as { content: string }).content), content);
	assert.deepEqual(replies, []);
	runner.assistantEnd();

	approvals.cancel("pending");
	assert.deepEqual(runner.project("context", history), final, "do not retract delivered history");
	assert.equal(runner.sent.length, 1);
});

test("an approval revoked between context hooks stays out of this and later requests", () => {
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	approvals.request("late");
	const history = [runner.consume(0)];
	const first = runner.project("context", history);
	assert.deepEqual(first, history);
	approvals.cancel("late");
	assert.deepEqual(runner.project("context_with_system", first), []);
	runner.assistantEnd();
	assert.deepEqual(runner.project("context", history), []);
});

test("Esc and plain dequeue recover a missing steer once, without ringing the doorbell again", () => {
	for (const aborted of [true, false]) {
		const runner = noticeRunner();
		runner.setIdle(false);
		runner.queue("lost during provider call");
		assert.deepEqual(runner.context(), [], "the steer may still be queued");
		runner.emit("turn_end", { context: { pendingMessages: [] } });
		if (aborted) runner.emit("agent_settled", { aborted });
		// Dequeue alone can leave the same agent run going for another tool turn.
		assert.deepEqual(runner.context(), ["lost during provider call"]);
		runner.assistantEnd();
		assert.deepEqual(runner.context(), []);
		assert.equal(runner.sent.length, 1);
	}
});

test("one-at-a-time queue previews, equal text and an SDK abort are not delivery receipts", () => {
	const runner = noticeRunner();
	runner.setIdle(false);
	runner.queue("same text");
	runner.queue("same text");
	runner.emit("turn_end", { context: { pendingMessages: [{}] } });
	runner.emit("agent_settled", { aborted: true });
	runner.deliver(0);
	assert.deepEqual(runner.context(), [], "the other steer can still be queued");
	runner.emit("agent_before_settle", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), ["same text"], "only the undelivered copy is recovered");
	runner.assistantEnd();

	runner.queue("delivered normally");
	runner.deliver(2);
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), []);
});

test("a passive custom append cannot mask a cleared steer or implicate a later one", () => {
	const runner = noticeRunner();
	runner.setIdle(false);
	runner.queue("cleared");
	const head = { role: "custom", customType: "another-extension", content: "same" };
	runner.emit("turn_end", { context: { pendingMessages: [head] } });
	runner.emit("agent_settled", { aborted: true });
	assert.deepEqual(runner.context(), [], "no evidence until the next turn polls");
	runner.queue("after the snapshot");
	runner.emit("turn_start");
	runner.emit("message_start", { message: { ...head } }); // Not the original head.
	assert.deepEqual(runner.context(), ["cleared"]);
	runner.assistantEnd();
	runner.deliver(1);
	assert.deepEqual(runner.context(), []);
});

test("an actual custom queue head protects a hidden steer in one-at-a-time mode", () => {
	const runner = noticeRunner();
	runner.setIdle(false);
	const head = { role: "custom", customType: "another-extension", content: "same" };
	runner.queue("behind the head");
	runner.emit("turn_end", { context: { pendingMessages: [head, { ...head }] } });
	runner.emit("turn_start");
	runner.emit("message_start", { message: head });
	assert.deepEqual(runner.context(), []);
	runner.deliver(0);
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), []);
});

test("a user queue head protects a hidden notice only when Pi starts that exact message", () => {
	for (const cleared of [false, true]) {
		const runner = noticeRunner();
		runner.setIdle(false);
		const head = { role: "user", content: "same input" };
		runner.queue("behind the user");
		runner.emit("agent_before_settle", { context: { pendingMessages: [head] } });
		runner.emit("turn_start");
		runner.emit("message_start", { message: cleared ? { ...head } : head });
		assert.deepEqual(runner.context(), cleared ? ["behind the user"] : []);
		runner.assistantEnd();
		if (!cleared) runner.deliver(0);
		runner.emit("turn_end", { context: { pendingMessages: [] } });
		assert.deepEqual(runner.context(), []);
		assert.equal(runner.sent.length, 1);
	}
});

test("a new steer after dequeue proves only earlier unacknowledged batches were skipped", () => {
	const runner = noticeRunner();
	runner.setIdle(false);
	runner.queue("lost");
	runner.queue("first after clear");
	runner.queue("still behind it");
	runner.emit("turn_end", { context: { pendingMessages: [{}] } });
	runner.deliver(1);
	assert.deepEqual(runner.context(), ["lost"]);
	runner.assistantEnd();
	runner.deliver(2);
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), []);
});

for (const terminal of ["session_compact", "session_compact_failed"]) {
	test(`length recovery rechecks missing steers after ${terminal} without a second wake`, t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const runner = noticeRunner();
		runner.setIdle(false);
		let unread = true;
		runner.queue("read meanwhile", { key: "mailbox", isLive: () => unread });
		runner.queue("still pending");
		runner.emit("turn_end", { context: { pendingMessages: [] } });
		assert.deepEqual(runner.context(), ["read meanwhile\nstill pending"]);
		runner.assistantEnd("length");
		runner.emit("turn_end", { messageEntryId: "cut", context: { pendingMessages: [] } });
		runner.emit("agent_end");
		runner.emit("session_before_compact", { reason: "overflow", willRetry: true });
		const retry = terminal === "session_compact";
		runner.emit(terminal, { reason: "overflow", willRetry: retry, aborted: false });
		if (!retry) {
			runner.emit("agent_before_settle", { context: { pendingMessages: [] } });
			runner.emit("agent_settled", { aborted: false });
		}
		unread = false;
		runner.emit("agent_start");
		assert.deepEqual(runner.context(), ["still pending"]);
		runner.assistantEnd();
		assert.deepEqual(runner.context(), []);
		assert.equal(runner.sent.length, 2);
	});
}

test("ordinary length is consumed on continuation or settlement, but cancellation preserves the projection", () => {
	for (const end of ["continuation", "settled", "cancelled"]) {
		const runner = noticeRunner();
		runner.setIdle(false);
		runner.queue("missing");
		runner.emit("turn_end", { context: { pendingMessages: [] } });
		assert.deepEqual(runner.context(), ["missing"]);
		runner.assistantEnd("length");
		if (end === "continuation") runner.emit("turn_start");
		else runner.emit("agent_settled", { aborted: end === "cancelled" });
		assert.deepEqual(runner.context(), end === "cancelled" ? ["missing"] : []);
		assert.equal(runner.sent.length, 1);
	}
});

test("inter-turn threshold completion queues before Pi's second steering poll, even on failure", () => {
	for (const terminal of ["session_compact", "session_compact_failed"]) {
		const runner = noticeRunner();
		runner.setIdle(false);
		runner.emit("agent_start");
		runner.emit("turn_start");
		runner.emit("turn_end", { context: { pendingMessages: [] } });
		runner.emit("session_before_compact", { reason: "threshold", signal: new AbortController().signal });
		runner.queue("during compaction");
		assert.equal(runner.sent.length, 0);
		runner.emit(terminal, { reason: "threshold", willRetry: false, aborted: false });
		// prepareNextTurn returns and steering is polled before turn_start.
		assert.deepEqual(runner.sent, [{ content: "during compaction", triggerTurn: true }]);
		runner.emit("turn_start");
		runner.deliver(0);
		assert.deepEqual(runner.context(), []);
		assert.equal(runner.sent.length, 1);
	}
});

test("busy, ended, aborted, manual and navigation controllers never authorize early steering", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const mode of ["busy", "ended", "aborted", "manual", "tree"]) {
		const runner = noticeRunner();
		runner.setIdle(false);
		if (mode !== "busy") runner.emit("agent_start");
		if (mode === "tree") runner.emit("session_before_tree");
		const reason = mode === "manual" ? "manual" : "threshold";
		const controller = new AbortController();
		runner.emit("session_before_compact", { reason, signal: controller.signal });
		runner.queue(mode);
		if (mode === "ended") runner.emit("agent_end");
		if (mode === "aborted") controller.abort();
		runner.emit(mode === "aborted" ? "session_compact_failed" : "session_compact", {
			reason, aborted: mode === "aborted", willRetry: false,
		});
		t.mock.timers.tick(0);
		assert.equal(runner.sent.length, 0, mode);
		runner.setIdle(true);
		t.mock.timers.tick(250);
		assert.deepEqual(runner.sent, [{ content: mode, triggerTurn: true }]);
	}
});

test("an aborted projection survives until an assistant succeeds without another wakeup", () => {
	const runner = noticeRunner();
	runner.setIdle(false);
	runner.queue("keep until success");
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), ["keep until success"]);
	runner.emit("message_end", { message: { role: "custom" } });
	runner.assistantEnd("aborted");
	assert.deepEqual(runner.context(), ["keep until success"]);
	runner.assistantEnd("toolUse");
	assert.deepEqual(runner.context(), []);
	assert.equal(runner.sent.length, 1);
});

test("retry after a provider error rechecks each missing result and approval before projecting again", () => {
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	let unread = true;
	runner.setIdle(false);
	runner.startRequest();
	runner.queue("already read", { key: "mailbox", isLive: () => unread });
	runner.queue("still unread");
	const cancelled = approvals.request("cancelled");
	const decided = approvals.request("decided");
	const live = approvals.request("live");
	runner.endRequest("request", false);
	assert.equal(runner.sent.length, 1);
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	const [, decision, retained] = approvals.broker.list();
	assert.deepEqual(runner.context(), [runner.sent[0].content]);
	runner.assistantEnd("error");
	unread = false;
	approvals.cancel("cancelled");
	approvals.broker.decide(decision.requestId, "deny", "fixture");
	const [recovered] = runner.context();
	assert.equal(recovered.split("\n").length, 2);
	assert.ok(recovered.startsWith("still unread\n"));
	assert.ok(recovered.includes(retained.requestId));
	assert.deepEqual(approvals.broker.list(), [retained]);
	assert.deepEqual(cancelled, [{ cancelled: true }]);
	assert.equal(decided.length, 1);
	assert.deepEqual(live, []);
	runner.assistantEnd();
	assert.deepEqual(runner.context(), []);
	assert.equal(runner.sent.length, 1);
});

test("idle triggers, silent compaction messages and a retired session are never replayed", () => {
	const runner = noticeRunner();
	runner.queue("idle");
	runner.setIdle(false);
	runner.startRequest();
	runner.endRequest();
	runner.queue("silent");
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	assert.deepEqual(runner.context(), []);
	runner.emit("session_compact_failed");
	runner.queue("retired");
	runner.emit("turn_end", { context: { pendingMessages: [] } });
	runner.clear();
	assert.deepEqual(runner.context(), []);
});

test("tree navigation holds completions and approvals until the new branch is installed", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	const approvals = pendingApprovals(runner.queue);
	runner.setIdle(false);
	runner.emit("session_before_tree");
	runner.queue("finished");
	approvals.request("retained");
	approvals.request("cancelled");
	const [retained, cancelled] = approvals.broker.list();
	approvals.cancel("cancelled");
	t.mock.timers.tick(500);
	assert.equal(runner.sent.length, 0);
	runner.setIdle(true);
	runner.emit("session_tree");
	t.mock.timers.tick(500);
	assert.equal(runner.sent.length, 1);
	assert.ok(runner.sent[0].content.startsWith("finished\n"));
	assert.ok(runner.sent[0].content.includes(retained.requestId));
	assert.ok(!runner.sent[0].content.includes(cancelled.requestId));
});

test("cancelled and failed navigation need no session_tree or abort signal to recover", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const aborted of [true, false]) {
		const runner = noticeRunner();
		const controller = new AbortController();
		runner.setIdle(false);
		runner.emit("session_before_tree", { signal: controller.signal });
		runner.queue("held");
		if (aborted) controller.abort();
		t.mock.timers.tick(250);
		assert.equal(runner.sent.length, 0, "an abort is not proof of controller teardown");
		runner.setIdle(true);
		t.mock.timers.tick(250);
		assert.deepEqual(runner.sent, [{ content: "held", triggerTurn: true }]);
	}
});

test("a prompt can beat the tree poll; compaction and session cleanup remain independent", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	runner.setIdle(false);
	runner.emit("session_before_tree");
	runner.queue("resume now");
	runner.emit("before_agent_start", { messageType: "user" });
	assert.equal(runner.sent.length, 1);

	// The previous navigation failed and a manual compaction started before the poll.
	runner.emit("session_before_tree");
	runner.queue("after both");
	runner.emit("session_before_compact");
	runner.setIdle(true);
	t.mock.timers.tick(250);
	assert.equal(runner.sent.length, 1);
	runner.emit("session_compact_failed");
	t.mock.timers.tick(0);
	assert.equal(runner.sent[1].content, "after both");

	runner.emit("session_before_tree");
	runner.queue("old session");
	runner.clear();
	t.mock.timers.tick(500);
	runner.queue("fresh");
	assert.deepEqual(runner.sent.map(item => item.content), ["resume now", "after both", "fresh"]);
});

test("session reset discards held notices and clears local request and flush state", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runner = noticeRunner();
	runner.emit("session_before_compact");
	runner.queue("stale compaction notice");
	runner.emit("session_compact_failed");
	runner.startRequest();
	runner.clear();
	runner.emit("turn_start");
	t.mock.timers.tick(250);
	runner.queue("new session notice");
	assert.deepEqual(runner.sent, [{ content: "new session notice", triggerTurn: true }]);
});
