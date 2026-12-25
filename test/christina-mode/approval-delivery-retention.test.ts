import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import { WorkerApprovalBroker, type WorkerApprovalDelivery } from "../../mpep/christina-mode/worker/approvals/broker.ts";
import { WorkerRelayApprovals } from "../../mpep/christina-mode/worker/approvals/relay.ts";
import { WorkerActivity, type WorkerActivityPort } from "../../mpep/christina-mode/worker/control/activity.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { DELETE_RELAY_END_PREFIX, encodeDeleteRelay, encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";
import { readApprovalBatch } from "./helpers/approval-batch.ts";

// Neither the manager nor a subprocess is started. Hold the fake stdin callback
// independently of tool ends, relay receipts, and changes of RPC generation.
function fixture() {
	const worker = Object.create(ChristinaWorkerManager.prototype) as ChristinaWorkerManager;
	const approvals = new WorkerApprovalBroker();
	const relays = new WorkerRelayApprovals();
	const hooks = { onStateChange() {}, onWakeup() {} };
	const activity = new WorkerActivity({
		hooks,
		currentClient: () => worker["client"],
		approvalSize: () => approvals.size,
		clearSeenApprovals: () => approvals.clearSeen(),
		cancelPendingApprovals: (...args: Parameters<WorkerActivityPort["cancelPendingApprovals"]>) =>
			worker["cancelPendingApprovals"](...args),
	} as unknown as WorkerActivityPort);
	Object.assign(worker, {
		workerId: "w1", approvals, relays, activity, hooks, generation: 1,
		generationAbort: new AbortController(), navigationReceipts: { clear() {} },
	});
	const writes: Array<{ complete(error?: Error): void }> = [];
	function bind() {
		const client = new ChristinaRpcClient("/synthetic", []);
		Object.assign(client, {
			alive: true,
			proc: {
				exitCode: null, signalCode: null,
				stdin: {
					writable: true,
					write(_line: string, complete: (error?: Error) => void) {
						writes.push({ complete });
						return true;
					},
				},
			},
		});
		worker["client"] = client;
		relays.bind(client, "w1");
		client.onEvent(event => worker["handleRpcEvent"](client, event));
		client.onUIRequest((message, respond) => worker["handleUIRequest"](client, message, respond));
		const emit = (event: object) => client["handleData"](JSON.stringify(event) + "\n");
		const end = (relayId: string) => emit({
			type: "extension_ui_request", method: "notify", id: randomUUID(), message: DELETE_RELAY_END_PREFIX + relayId,
		});
		function request(relayId?: string) {
			const toolCallId = relayId ? "reused" : randomUUID();
			const data = {
				toolCallId, toolName: "fixture", cwd: "/synthetic", command: "private-fixture-command",
				arguments: { text: "private-fixture-body" }, reasons: ["fixture"],
			};
			if (!relayId) emit({ type: "tool_execution_start", toolCallId, toolName: "fixture", args: {} });
			const title = relayId
				? encodeDeleteRelay({ relayId, instanceId: "fixture", agent: "fixture", request: data })
				: encodeDeleteRequest(data);
			emit({ type: "extension_ui_request", id: randomUUID(), method: "select", options: ["deny", "approve"], title });
			const { requestId } = worker.listApprovals().at(-1)!;
			return {
				requestId,
				finish: () => relayId ? end(relayId) : emit({ type: "tool_execution_end", toolCallId, toolName: "fixture" }),
			};
		}
		return {
			request, end,
			stopAcceptingWrites() { Object.assign(client["proc"]!.stdin!, { writable: false }); },
		};
	}

	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	let approval: Tool | undefined;
	const api = { registerTool(tool: Tool) { if (tool.name === "christina_approval") approval = tool; } };
	const host: Pick<ChristinaToolsHost, "isActive" | "useWorker" | "getWorkerName"> = {
		isActive: () => true,
		getWorkerName: () => "fixture",
		async useWorker(_context, _workerId, operation) { return operation(worker); },
	};
	const { approvalDeliveries } = registerChristinaTools(api as unknown as ExtensionAPI, host as ChristinaToolsHost);
	async function tool(args: Record<string, unknown>) {
		const execute = () => approval!.execute("call", { workerId: "w1", ...args }, undefined, undefined, {} as ExtensionToolContext);
		const result = await (args.action === "list" ? readApprovalBatch(approvalDeliveries, execute) : execute());
		const block = result.content[0];
		assert.ok(block.type === "text");
		return JSON.parse(block.text).data;
	}
	const decide = (requestId: string) => tool({ action: "deny", requestId, reason: "private-fixture-reason" });
	async function submit(requestId: string) {
		await tool({ action: "list", requestId });
		const index = writes.length;
		const result = decide(requestId);
		assert.equal(writes.length, index + 1);
		return { result, complete: writes[index].complete };
	}
	async function deliveries() {
		const rows: WorkerApprovalDelivery[] = [];
		let cursor: string | undefined;
		do {
			const page = await tool({ action: "list", limit: 7, ...(cursor ? { cursor } : {}) });
			assert.deepEqual(page.pending, []);
			assert.doesNotMatch(JSON.stringify(page), /private-fixture/);
			rows.push(...page.submitting, ...page.recentDeliveries);
			cursor = page.pagination?.nextAction.args.cursor;
		} while (cursor);
		assert.equal(new Set(rows.map(row => row.requestId)).size, rows.length);
		return rows;
	}
	return { worker, writes, bind, decide, submit, deliveries, ...bind() };
}

for (const relay of [false, true]) {
	test(`delivery retention: ${relay ? "relay receipt" : "tool end"} before write callback keeps the attempt inspectable`, async () => {
		const f = fixture();
		const item = f.request(relay ? randomUUID() : undefined);
		await assert.rejects(f.decide(item.requestId), /full details/);
		const write = await f.submit(item.requestId);
		item.finish();
		const during = await f.deliveries();
		const blocked = f.worker["hasPendingApprovals"];
		const duplicate = assert.rejects(f.decide(item.requestId), /being submitted/);
		write.complete(relay ? new Error("synthetic write failure") : undefined);
		if (relay) await assert.rejects(write.result, /unconfirmed/);
		else await write.result;
		await duplicate;
		assert.equal(blocked, false, "observation must not reinstate the old operation gate");
		assert.equal(during.length, 1);
		assert.equal(during[0].requestId, item.requestId);
		assert.equal(during[0].delivery, "submitting");
		assert.equal(during[0].awaitingWorker, undefined);
		const [settled] = await f.deliveries();
		assert.equal(settled.delivery, relay ? "submission_unknown" : "submitted_not_acknowledged");
		assert.equal(settled.awaitingWorker, undefined);
		assert.equal(f.writes.length, 1);
	});
}

test("delivery retention: relay gate survives twenty newer final records and ends only on its own receipt", async () => {
	const f = fixture();
	const held = f.request(randomUUID());
	const write = await f.submit(held.requestId);
	write.complete();
	await write.result;
	const terminal: string[] = [];
	for (let i = 0; i < 20; i++) {
		const item = f.request(randomUUID());
		const next = await f.submit(item.requestId);
		next.complete();
		await next.result;
		item.finish();
		terminal.push(item.requestId);
	}
	f.end(randomUUID());
	const rows = await f.deliveries();
	assert.equal(f.worker["hasPendingApprovals"], true);
	assert.equal(rows.length, 21);
	assert.deepEqual(rows.filter(row => row.awaitingWorker).map(row => row.requestId), [held.requestId]);
	assert.equal(rows.find(row => row.requestId === held.requestId)?.delivery, "submitted_not_acknowledged");
	await assert.rejects(f.decide(held.requestId));
	held.finish();
	held.finish();
	const history = await f.deliveries();
	assert.equal(f.worker["hasPendingApprovals"], false);
	assert.equal(history.length, 20);
	assert.ok(history.every(row => !row.awaitingWorker));
	assert.ok(history.some(row => row.requestId === held.requestId));
	assert.ok(!history.some(row => row.requestId === terminal[0]));
	assert.equal(f.writes.length, 21);
});

test("delivery retention: an uncertain direct write does not displace finished history while fenced", async () => {
	const f = fixture();
	for (let i = 0; i < 20; i++) {
		const item = f.request();
		const write = await f.submit(item.requestId);
		write.complete();
		await write.result;
		item.finish();
	}
	const held = f.request();
	const uncertain = await f.submit(held.requestId);
	uncertain.complete(new Error("synthetic"));
	await assert.rejects(uncertain.result, /unconfirmed/);
	const visible = await f.deliveries();
	assert.equal(visible.length, 21);
	assert.equal(visible.find(row => row.requestId === held.requestId)?.awaitingWorker, true);
	assert.equal(f.worker["hasPendingApprovals"], true);
	await assert.rejects(f.decide(held.requestId), /do not resend/);
	held.finish();
	assert.equal(f.worker["hasPendingApprovals"], false);
	assert.equal((await f.deliveries()).length, 20);
	assert.equal(f.writes.length, 21);
});

test("delivery retention: an unwritable pipe before submission leaves no delivery or new gate", async () => {
	const f = fixture();
	f.stopAcceptingWrites();
	for (const relayId of [undefined, randomUUID()]) {
		const item = f.request(relayId);
		const detail = f.worker.readApprovalDetail(item.requestId)!;
		assert.ok(detail.recordDelivery(0, detail.text.length));
		await assert.rejects(f.worker.decideInspectedApproval(item.requestId, "deny", "synthetic"), /not submitted/);
		assert.deepEqual(await f.deliveries(), []);
		assert.equal(f.worker["hasPendingApprovals"], false);
		assert.equal(f.writes.length, 0);
	}
});

test("delivery retention: late writes and receipts cannot settle a reused relay ID on a replacement client", async () => {
	const f = fixture();
	const relayId = randomUUID();
	const old = f.request(relayId);
	const late = await f.submit(old.requestId);
	const other = f.request(randomUUID());
	const submitted = await f.submit(other.requestId);
	submitted.complete();
	await submitted.result;
	const before = await f.deliveries();
	f.worker["advanceGeneration"]();
	const successor = f.bind();
	const current = successor.request(relayId);
	const fresh = await f.submit(current.requestId);
	fresh.complete();
	await fresh.result;
	old.finish();
	late.complete();
	await late.result;
	assert.equal(before.filter(row => row.awaitingWorker).length, 2);
	assert.notEqual(current.requestId, old.requestId);
	assert.equal(f.worker["hasPendingApprovals"], true);
	const rows = await f.deliveries();
	assert.equal(rows.length, 3);
	assert.deepEqual(rows.filter(row => row.awaitingWorker).map(row => row.requestId), [current.requestId]);
	current.finish();
	assert.equal(f.worker["hasPendingApprovals"], false);
	assert.ok((await f.deliveries()).every(row => !row.awaitingWorker));
	assert.equal(f.writes.length, 3);
});
