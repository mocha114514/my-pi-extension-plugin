import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { WorkerActivity, type WorkerActivityPort } from "../../mpep/christina-mode/worker/control/activity.ts";
import { WorkerApprovalBroker } from "../../mpep/christina-mode/worker/approvals/broker.ts";
import { WorkerRelayApprovals } from "../../mpep/christina-mode/worker/approvals/relay.ts";
import { TASK_BOUNDARY_PREFIX } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";
import {
	DELETE_RELAY_END_PREFIX, encodeDeleteRelay, encodeDeleteRequest,
} from "../../mpep/shared/delete-approval.ts";

function request(toolCallId: string, parentToolCallId?: string) {
	return {
		toolCallId, parentToolCallId, toolName: "fixture", cwd: "/synthetic",
		command: "simulated", arguments: {}, reasons: ["fixture"],
	};
}

// Real frame parsing and manager callbacks, but no worker, archive, or foreground user.
// Hold each local write callback separately so a retirement can race its outcome.
function fixture(t: TestContext) {
	const client = new ChristinaRpcClient("/synthetic", []);
	const writes: Array<{ id: string; cancelled?: boolean; complete(error?: Error): void }> = [];
	const notices: string[] = [];
	Object.assign(client, {
		alive: true,
		proc: {
			exitCode: null, signalCode: null,
			stdin: {
				writable: true,
				write(line: string, complete: (error?: Error) => void) {
					const { id, cancelled } = JSON.parse(line);
					writes.push({ id, cancelled, complete });
					if (cancelled) complete();
					return true;
				},
			},
		},
	});
	const worker = Object.create(ChristinaWorkerManager.prototype) as ChristinaWorkerManager;
	const approvals = new WorkerApprovalBroker();
	const relays = new WorkerRelayApprovals();
	relays.bind(client, "w1");
	const hooks = {
		onWakeup(event: { requestId?: string }) { if (event.requestId) notices.push(event.requestId); },
		onStateChange() {},
	};
	const activity = new WorkerActivity({
		currentClient: () => client,
		generation: () => 1,
		backgroundAllowed: () => false,
		deferSettlement() {},
		meta: () => ({ sessionId: "fixture" }),
		workerId: () => "w1",
		recordRunCompletion() {},
		approvalSize: () => approvals.size,
		approvalRevision: () => approvals.revision,
		clearSeenApprovals: () => approvals.clearSeen(),
		cancelPendingApprovals: (...args: Parameters<WorkerActivityPort["cancelPendingApprovals"]>) =>
			worker["cancelPendingApprovals"](...args),
		hooks,
	} as unknown as WorkerActivityPort);
	Object.assign(worker, { client, workerId: "w1", hooks, activity, approvals, relays, generation: 1 });
	t.after(client.onEvent(event => worker["handleRpcEvent"](client, event)));
	t.after(client.onUIRequest((message, respond) => worker["handleUIRequest"](client, message, respond)));
	t.after(() => activity.clearTimers());
	const emit = (event: object) => client["handleData"](JSON.stringify(event) + "\n");
	const notify = (message: string) => emit({ type: "extension_ui_request", method: "notify", id: randomUUID(), message });
	const boundary = (kind: string, extra = {}) => notify(TASK_BOUNDARY_PREFIX + JSON.stringify({
		sessionId: "fixture", kind, ...extra,
	}));
	const start = (toolCallId: string, parentToolCallId?: string) => emit({
		type: "tool_execution_start", toolCallId, parentToolCallId, toolName: "fixture", args: {},
	});
	const end = (toolCallId: string, parentToolCallId?: string) => emit({
		type: "tool_execution_end", toolCallId, parentToolCallId, toolName: "fixture", isError: false,
	});
	const select = (id: string, title: string) => emit({
		type: "extension_ui_request", method: "select", options: ["deny", "approve"], id, title,
	});
	const ask = (id: string, call: string, parent?: string) => select(id, encodeDeleteRequest(request(call, parent)));
	const branch = () => {
		start("root");
		start("middle", "root");
		start("leaf", "middle");
	};
	emit({ type: "agent_start" });
	emit({ type: "turn_start" });
	boundary("start");
	return { client, worker, activity, writes, notices, emit, notify, boundary, start, end, select, ask, branch };
}

test("direct lifetime: retiring a real ancestor revokes only its undecided subtree", async t => {
	const f = fixture(t);
	f.start("outer");
	f.start("branch", "outer");
	f.start("middle", "branch");
	f.start("leaf", "middle");
	f.start("branch/1", "outer"); // Textual prefixes are not ancestry.
	f.ask("one", "leaf", "middle");
	f.ask("sibling", "branch/1", "outer");
	const [old, sibling] = f.worker.listApprovals();
	const detail = f.worker.readApprovalDetail(old.requestId)!;
	assert.ok(detail.recordDelivery(0, detail.text.length));
	f.end("branch", "outer");
	assert.equal(detail.isCurrent?.(), false);
	assert.equal(detail.recordDelivery(0, detail.text.length), false);
	assert.deepEqual(f.worker.listApprovals(), [sibling]);
	assert.equal(f.activity.status, "waiting_approval");
	await assert.rejects(f.worker.decideInspectedApproval(old.requestId, "deny", "synthetic"), /expired/);
	f.end("outer");
	assert.equal(f.worker["hasPendingApprovals"], false);
	assert.equal(f.activity.status, "running");
	assert.deepEqual(f.writes.map(row => [row.id, row.cancelled]), [["one", true], ["sibling", true]]);
});

test("direct lifetime: delayed selects and nested starts cannot revive a retired branch", t => {
	const f = fixture(t);
	f.branch();
	f.end("root");
	f.ask("late", "leaf", "middle");
	f.start("later", "leaf");
	f.ask("later", "later", "leaf");
	assert.deepEqual(f.worker.listApprovals(), []);
	assert.deepEqual(f.notices, []);
	assert.deepEqual(f.writes.map(row => row.cancelled), [true, true]);
	assert.equal(f.activity.status, "running");
});

for (const boundary of ["turn_end", "followUp", "agent_end", "agent_settled"]) {
	test(`direct lifetime: ${boundary} expires pending and delayed requests, not fresh calls`, t => {
		const f = fixture(t);
		f.branch();
		f.start("other", "root");
		f.ask("old", "leaf", "middle");
		const [previous] = f.worker.listApprovals();
		if (boundary === "followUp") f.boundary(boundary);
		else f.emit({ type: boundary, messages: [], aborted: false });
		assert.equal(f.worker.readApprovalDetail(previous.requestId), undefined);
		f.ask("retired", "other", "root");
		assert.equal(f.worker["hasPendingApprovals"], false);
		assert.equal(f.notices.length, 1);
		if (boundary.startsWith("agent_")) f.emit({ type: "agent_start" });
		f.emit({ type: "turn_start" });
		f.ask("no-new-start", "other", "root");
		assert.equal(f.notices.length, 1);
		f.branch();
		f.ask("new", "leaf", "middle");
		const [current] = f.worker.listApprovals();
		assert.notEqual(current.requestId, previous.requestId);
		assert.equal(f.notices.length, 2);
		assert.equal(f.worker.readApprovalDetail(current.requestId)?.deliveredThrough, 0);
		assert.deepEqual(f.writes.map(row => row.id), ["old", "retired", "no-new-start"]);
	});
}

test("direct lifetime: a delayed end with a different parent cannot retire a new invocation", t => {
	const f = fixture(t);
	f.start("reused");
	f.ask("old", "reused");
	f.emit({ type: "turn_start" });
	f.start("outer");
	f.start("reused", "outer");
	f.ask("new", "reused", "outer");
	const [fresh] = f.worker.listApprovals();
	assert.equal(fresh.request.parentToolCallId, "outer");
	f.end("reused");
	f.end("reused", "different");
	assert.deepEqual(f.worker.listApprovals(), [fresh]);
	assert.deepEqual(f.writes.map(row => row.id), ["old"]);
	f.end("reused", "outer");
	assert.equal(f.worker["hasPendingApprovals"], false);
});

test("direct lifetime: a stale client, retry, compaction and unrelated end have no authority", t => {
	const f = fixture(t);
	f.branch();
	f.ask("valid", "leaf", "middle");
	const [item] = f.worker.listApprovals();
	const old = new ChristinaRpcClient("/synthetic", []);
	f.worker["handleRpcEvent"](old, { type: "tool_execution_end", toolCallId: "root" });
	f.worker["handleRpcEvent"](old, { type: "agent_end", messages: [] });
	f.end("unrelated");
	f.emit({ type: "auto_retry_start", attempt: 1 });
	f.emit({ type: "auto_retry_end", success: true });
	f.boundary("compaction", { requestId: 1, phase: "accepted" });
	f.emit({ type: "agent_settled", aborted: false });
	f.boundary("compaction", { requestId: 1, phase: "resume" });
	assert.deepEqual(f.worker.listApprovals(), [item]);
	assert.equal(f.writes.length, 0);
});

test("direct lifetime: relay identity and its independent end receipt survive direct retirement", t => {
	const f = fixture(t);
	const relayId = randomUUID();
	f.branch();
	f.select("relay", encodeDeleteRelay({
		relayId, instanceId: "synthetic", agent: "fixture", request: request("leaf", "middle"),
	}));
	f.ask("direct", "leaf", "middle");
	f.end("root");
	f.emit({ type: "turn_end" });
	f.boundary("followUp");
	f.emit({ type: "agent_end", messages: [] });
	assert.deepEqual(f.worker.listApprovals().map(item => item.source?.relayId), [relayId]);
	assert.deepEqual(f.writes.map(row => row.id), ["direct"]);
	f.notify(DELETE_RELAY_END_PREFIX + relayId);
	assert.equal(f.worker["hasPendingApprovals"], false);
});

test("direct lifetime: subtree and task retirement cannot release a fenced local write", async t => {
	const f = fixture(t);
	f.branch();
	f.ask("held", "leaf", "middle");
	const [{ requestId }] = f.worker.listApprovals();
	const detail = f.worker.readApprovalDetail(requestId)!;
	assert.ok(detail.recordDelivery(0, detail.text.length));
	const submission = f.worker.decideInspectedApproval(requestId, "deny", "synthetic");
	f.end("root");
	f.end("middle", "root");
	const duringWrite = f.worker.listApprovalDeliveries()[0]?.delivery;
	f.writes[0].complete(new Error("synthetic failure"));
	await assert.rejects(submission, /unconfirmed/);
	assert.equal(duringWrite, "submitting");
	f.emit({ type: "turn_end" });
	f.boundary("followUp");
	assert.equal(f.worker.listApprovalDeliveries()[0]?.awaitingWorker, true);
	assert.equal(f.worker["hasPendingApprovals"], true);
	assert.deepEqual(f.worker.listApprovals(), []);
	assert.equal(f.writes.length, 1);
});

test("direct lifetime: a new turn's exact end does not release an older same-ID write fence", async t => {
	const f = fixture(t);
	f.branch();
	f.ask("older", "leaf", "middle");
	const [{ requestId }] = f.worker.listApprovals();
	const detail = f.worker.readApprovalDetail(requestId)!;
	assert.ok(detail.recordDelivery(0, detail.text.length));
	const submission = f.worker.decideInspectedApproval(requestId, "deny", "synthetic");
	f.writes[0].complete(new Error("synthetic failure"));
	await assert.rejects(submission, /unconfirmed/);
	f.emit({ type: "turn_end" });
	f.emit({ type: "turn_start" });
	f.branch();
	f.ask("fresh", "leaf", "middle");
	assert.equal(f.worker.listApprovals().length, 1);
	f.end("leaf", "middle");
	assert.deepEqual(f.worker.listApprovals(), []);
	assert.deepEqual(f.writes.map(row => row.id), ["older", "fresh"]);
	assert.equal(f.worker.listApprovalDeliveries()[0]?.awaitingWorker, true);
	assert.equal(f.worker["hasPendingApprovals"], true);
});
