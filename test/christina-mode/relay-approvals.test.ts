import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRpcClient, type RpcUIResponder } from "../../mpep/christina-mode/rpc-client.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import { readApprovalBatch } from "./helpers/approval-batch.ts";
import { WorkerApprovalBroker } from "../../mpep/christina-mode/worker/approvals/broker.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { WorkerActivity, type WorkerActivityPort } from "../../mpep/christina-mode/worker/control/activity.ts";
import { WorkerRelayApprovals } from "../../mpep/christina-mode/worker/approvals/relay.ts";
import {
	DELETE_CANCEL_PREFIX, DELETE_RELAY_END_PREFIX, DELETE_RELAY_PREFIX,
	encodeDeleteRelay, encodeDeleteRequest, type DeleteRelayRequest,
} from "../../mpep/shared/delete-approval.ts";
import { DeleteApprovalRelay, type ApprovalContext } from "../../mpep/subagent/delete-approval/relay.ts";

function child(instanceId = "fixture-1"): DeleteRelayRequest {
	return {
		relayId: randomUUID(), instanceId, agent: "fixture",
		request: {
			toolName: "fixture", toolCallId: "same", parentToolCallId: "parent", command: "simulated", cwd: "/fixture",
			reasons: ["fixture"], arguments: { workerId: "not-the-worker", channelId: "not-the-channel", items: [false, 2, null] },
		},
	};
}

interface Write {
	message: { id: string; value?: string; cancelled?: true };
	complete(error?: Error): void;
}

/** Real RPC framing, responder, manager routing and broker; no live Pi, archive,
 * system command or agent. The test controls the local write callback separately
 * from reception of the response, as the two can arrive in either order. */
function fixture(workerId = "w1") {
	const client = new ChristinaRpcClient("/fixture", []);
	const writes: Write[] = [];
	const wakeups: ChristinaWorkerEventPayload[] = [];
	const rpc = client as unknown as { proc: unknown; handleData(line: string): void };
	rpc.proc = {
		exitCode: null, signalCode: null,
		stdin: {
			writable: true,
			write(line: string, complete: Write["complete"]) {
				writes.push({ message: JSON.parse(line), complete });
				return true;
			},
		},
	};
	client.alive = true;
	const hooks = { onWakeup(event: ChristinaWorkerEventPayload) { wakeups.push(event); }, onStateChange() {} };
	const approvals = new WorkerApprovalBroker();
	const relays = new WorkerRelayApprovals();
	relays.bind(client, workerId);
	const activity = new WorkerActivity({
		currentClient: () => client, hooks, meta: () => ({}),
		approvalSize: () => approvals.size,
		clearSeenApprovals: () => approvals.clearSeen(),
		cancelPendingApprovals: (id?: string) => approvals.cancel(id),
	} as unknown as WorkerActivityPort);
	activity.status = "idle";
	const worker: ChristinaWorkerManager = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		client, workerId, hooks, generation: 1, generationAbort: new AbortController(), activity, approvals, relays,
		mutations: { size: 0 }, activeRequests: 0, compaction: {}, prompt: {}, navigationReceipts: { clear() {} },
	});
	const state = worker as unknown as {
		handleUIRequest(client: ChristinaRpcClient, message: Record<string, unknown>, respond: RpcUIResponder): boolean;
		advanceGeneration(): number;
		idleRelease?: { disturbed: boolean };
	};
	client.onUIRequest((message, respond) => state.handleUIRequest(client, message, respond));
	client.onEvent(event => activity.handleRpcEvent(client, event));
	const inject = (event: object) => rpc.handleData(JSON.stringify(event) + "\n");
	const select = (title: string, id: string, extra = {}) => inject({
		type: "extension_ui_request", id, method: "select", title, options: ["deny", "approve"], ...extra,
	});
	const notify = (message: string) => inject({ type: "extension_ui_request", id: randomUUID(), method: "notify", message });
	const end = (data: DeleteRelayRequest) => notify(DELETE_RELAY_END_PREFIX + data.relayId);
	return { worker, client, relays, activity, state, writes, wakeups, inject, select, notify, end };
}

function foreground(worker: ChristinaWorkerManager) {
	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	let approval: Tool | undefined;
	const api = { registerTool(tool: Tool) { if (tool.name === "christina_approval") approval = tool; } };
	const host: Pick<ChristinaToolsHost, "isActive" | "useWorker" | "getWorkerName"> = {
		isActive: () => true,
		getWorkerName: () => "fixture",
		async useWorker(_ctx, workerId, operation) {
			assert.equal(workerId, "w1");
			return operation(worker);
		},
	};
	const { approvalDeliveries } = registerChristinaTools(api as unknown as ExtensionAPI, host as ChristinaToolsHost);
	return async (args: Record<string, unknown>, signal?: AbortSignal, beforeFinish?: () => Promise<void>) => {
		const call = () => approval!.execute("call", { workerId: "w1", ...args }, signal, undefined, {} as ExtensionToolContext);
		const result = await (args.action === "list" ? readApprovalBatch(approvalDeliveries, call, beforeFinish) : call());
		const first = result.content[0]!;
		assert.ok(first.type === "text");
		assert.ok(Buffer.byteLength(first.text) <= 16 * 1024);
		return JSON.parse(first.text).data;
	};
}

test("idle relay reaches the original christina_approval; paging covers provenance and complete raw arguments before either decision", async () => {
	const f = fixture();
	const tool = foreground(f.worker);
	const request = child("subagent-" + "长😀".repeat(4_000));
	request.request.arguments.body = "\n📜\u202e".repeat(5_000);
	const lifetime = new AbortController();
	let receive!: (value?: string) => void;
	const context: ApprovalContext = {
		mode: "rpc", hasUI: true,
		ui: {
			select(title, options) {
				f.select(title, "dialog", { options });
				return new Promise<string | undefined>(resolve => { receive = resolve; });
			},
			notify: f.notify,
		},
	};
	const reply = new DeleteApprovalRelay(() => context).request(request, lifetime.signal);
	assert.equal(f.activity.status, "idle");
	assert.equal(f.activity.activeTools.size, 0);
	assert.equal(f.wakeups.length, 1);
	assert.equal(f.wakeups[0]!.eventType, "worker_awaiting_deletion_approval");
	await assert.rejects(f.worker.releaseIdle(), /approval is pending/);
	const [item] = (await tool({ action: "list" })).pending;
	assert.equal(item.sourceKind, "subagent");
	assert.equal(item.request, undefined);
	const requestId = item.requestId;
	const decide = (action: string, signal?: AbortSignal) => tool({ action, requestId, reason: "fixture" }, signal);
	await assert.rejects(f.worker.decideApproval(requestId, "approve", "shortcut"), /inspection/);
	await assert.rejects(tool({ action: "list", requestId, offset: 1 }), /Invalid approval detail offset/);
	let page = await tool(item.nextAction.args);
	for (const action of ["approve", "deny"]) await assert.rejects(decide(action), /Read the full details/);
	let text = page.workerRequestText;
	while (page.page.nextAction) {
		page = await tool(page.page.nextAction.args, undefined, async () => {
			// Even the final page is not visible to decisions in its own batch.
			for (const action of ["approve", "deny"]) await assert.rejects(decide(action), /Read the full details/);
			assert.equal(f.writes.length, 0);
		});
		assert.equal(page.sourceKind, "subagent");
		text += page.workerRequestText;
	}
	const { source, request: original } = JSON.parse(text);
	assert.deepEqual(original, request.request);
	assert.equal(source.workerId, "w1");
	assert.notEqual(source.channelId, request.request.arguments.channelId);
	assert.equal(source.instanceId, request.instanceId);
	assert.equal(source.agent, request.agent);
	assert.equal(source.relayId, request.relayId);
	await assert.rejects(decide("approve", AbortSignal.abort()), /cancelled/);
	assert.equal(f.writes.length, 0);
	const decision = decide("approve");
	await assert.rejects(decide("deny"), /already being submitted/);
	const [write] = f.writes;
	assert.equal(write!.message.id, "dialog");
	write!.complete();
	assert.equal((await decision).delivery, "submitted_not_acknowledged");
	assert.equal(f.relays.busy, true);
	receive(write!.message.value);
	assert.deepEqual(await reply, { decision: "approve", reason: "fixture" });
	lifetime.abort();
	assert.equal(f.relays.busy, false);
	assert.equal(f.activity.status, "idle");
	assert.equal(f.writes.length, 1);
});

test("unrecognized worker notifications are not model-visible activity or wakeups", () => {
	const f = fixture();
	f.notify("arbitrary UI text");
	f.inject({ type: "extension_ui_request", id: "warning", method: "notify", notifyType: "warning", message: "fixture warning" });
	assert.deepEqual(f.activity.recentItems, []);
	assert.deepEqual(f.wakeups, []);
});

test("a reused direct ID needs fresh approval next turn without touching the relay", () => {
	const f = fixture();
	const one = child();
	f.select(encodeDeleteRelay(one), "relay");
	f.inject({ type: "turn_start" });
	f.select(encodeDeleteRequest(one.request), "first");
	const first = f.worker.listApprovals().find(row => !row.source)!;
	assert.ok(first);
	f.notify(DELETE_CANCEL_PREFIX + "same");
	f.writes[0]!.complete();
	f.select(encodeDeleteRequest(one.request), "duplicate");
	assert.equal(f.writes[1]!.message.cancelled, true);
	f.writes[1]!.complete();
	assert.equal(f.worker.listApprovals().length, 1);
	f.inject({ type: "turn_start" });
	f.select(encodeDeleteRequest(one.request), "second");
	const pending = f.worker.listApprovals();
	assert.equal(pending.length, 2);
	assert.equal(pending.find(row => row.source)?.source?.instanceId, one.instanceId);
	assert.notEqual(pending.find(row => !row.source)!.requestId, first.requestId);
	assert.equal(f.writes.length, 2, "no decision was replayed");
});

test("worker tool retirement, agent_end and a new task cannot settle, revoke or adopt another process's calls", async () => {
	const f = fixture();
	const one = child();
	const two = child("fixture-2");
	f.select(encodeDeleteRelay(one), "first");
	f.select(encodeDeleteRelay(two), "second");
	f.select(encodeDeleteRequest(one.request), "direct");
	assert.equal(f.worker.listApprovals().length, 3);
	f.notify(DELETE_CANCEL_PREFIX + "parent");
	assert.equal(f.writes[0]!.message.id, "direct");
	f.writes[0]!.complete();
	f.inject({ type: "tool_execution_end", toolCallId: "same" });
	f.inject({ type: "agent_end", messages: [] });
	const tool = foreground(f.worker);
	const { pending } = await tool({ action: "list" });
	assert.equal(pending.length, 2);
	f.end(one);
	assert.equal(f.writes[1]!.message.id, "first");
	assert.equal(f.writes[1]!.message.cancelled, true);
	f.writes[1]!.complete();
	const [{ requestId, source }] = f.worker.listApprovals();
	assert.equal(source?.instanceId, two.instanceId);
	const deciding = tool({ action: "deny", requestId, reason: "fixture" });
	f.inject({ type: "agent_start" });
	f.inject({ type: "tool_execution_start", toolName: "fixture", toolCallId: "same" });
	f.activity.lastActivityAt = 42;
	assert.equal(f.writes[2]!.message.id, "second");
	f.writes[2]!.complete();
	await deciding;
	f.end(two);
	assert.equal(f.activity.status, "running");
	assert.equal(f.activity.lastActivityAt, 42);
	assert.ok(f.activity.activeTools.has("same"));
	assert.equal(f.activity.settleTimer, undefined);
	assert.equal(f.writes.length, 3);
});

test("uncertain delivery is fenced until the exact retirement receipt, even if the receipt races the failed callback", async () => {
	for (const early of [false, true]) {
		const f = fixture();
		const data = child();
		f.select(encodeDeleteRelay(data), "unknown");
		const tool = foreground(f.worker);
		const [{ requestId }] = (await tool({ action: "list" })).pending;
		const submitting = tool({ action: "approve", requestId, reason: "fixture" });
		if (early) f.end(data);
		f.writes[0]!.complete(new Error("simulated RPC failure"));
		await assert.rejects(submitting, /unconfirmed; do not resend/);
		assert.equal(f.relays.busy, !early);
		assert.deepEqual(f.worker.listApprovals(), []);
		await assert.rejects(tool({ action: "approve", requestId, reason: "duplicate" }));
		f.end(data);
		assert.equal(f.relays.busy, false);
		const [history] = f.worker.listApprovalDeliveries();
		assert.equal(history?.delivery, "submission_unknown");
		assert.equal(history?.awaitingWorker, undefined);
		assert.equal(f.writes.length, 1);
	}
});

test("channel and worker are locally bound; stale clients, replayed IDs and invalid envelopes cannot acquire authority", () => {
	const f = fixture();
	const other = fixture("w2");
	const data = child();
	const title = encodeDeleteRelay(data);
	f.state.idleRelease = { disturbed: false };
	f.select(title, "original");
	assert.equal(f.state.idleRelease.disturbed, true);
	f.state.idleRelease = undefined;
	other.select(title, "other");
	const first = f.worker.listApprovals()[0]!;
	const second = other.worker.listApprovals()[0]!;
	assert.notEqual(first.source?.channelId, second.source?.channelId);
	assert.equal(second.source?.workerId, "w2");
	assert.notEqual(first.requestId, second.requestId);
	const detail = f.worker.readApprovalDetail(first.requestId)!;
	f.state.advanceGeneration();
	assert.equal(detail.recordDelivery(0, detail.text.length), false);
	assert.equal(f.writes[0]!.message.cancelled, true);
	f.writes[0]!.complete();
	assert.equal(f.relays.busy, false);
	f.select(title, "old-client");
	assert.equal(f.writes[1]!.message.cancelled, true);
	f.writes[1]!.complete();
	f.end(data);
	assert.equal(other.worker.listApprovals().length, 1);
	other.end(data);
	other.select(title, "replay");
	other.select(DELETE_RELAY_PREFIX + JSON.stringify({ ...child(), workerId: "spoof" }), "spoof");
	other.select(encodeDeleteRelay(child()), "options", { options: ["approve", "deny"] });
	other.select(encodeDeleteRelay(child()), "timeout", { timeout: 1 });
	assert.equal(other.writes.length, 5);
	for (const write of other.writes) {
		assert.equal(write.message.cancelled, true);
		write.complete();
	}
	assert.equal(other.wakeups.length, 1);
	assert.equal(other.relays.busy, false);
});
