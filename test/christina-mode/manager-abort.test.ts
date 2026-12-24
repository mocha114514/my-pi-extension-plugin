import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { AgentSession, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import { ABORT_QUEUE_COMMAND, RESUME_WITHDRAWAL } from "../../mpep/christina-mode/worker/task-queue/withdrawal.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { WorkerActivity, type WorkerActivityPort } from "../../mpep/christina-mode/worker/control/activity.ts";
import { WorkerAbort, type WorkerAbortResult } from "../../mpep/christina-mode/worker/control/abort.ts";
import { WorkerMutationQueue } from "../../mpep/christina-mode/worker/control/queue.ts";
import { WorkerPrompt } from "../../mpep/christina-mode/worker/control/prompt.ts";
import { MAX_SETTLE_RETRIES } from "../../mpep/christina-mode/worker/types.ts";
import { registerWorkerTaskBoundaries } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";

const sessionId = "mock-session";
const idle = { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

/** Exercise the actual JSONL delivery fence and command handler without creating
 * an agent, process, archive or session. Only the queue methods use Pi's prototype. */
function fixture() {
	const client = new ChristinaRpcClient(".", []);
	const writes: Array<{ id: string; type: string; message?: string }> = [];
	const wire = client as unknown as { proc: unknown; handleData(line: string): void; handleClose(code: null): void };
	wire.proc = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write(line: string) { writes.push(JSON.parse(line)); } },
	};
	client.alive = true;
	const inject = (value: object) => wire.handleData(JSON.stringify(value) + "\n");
	const reply = (index: number, data?: unknown, error?: string) => {
		const { id, type: command } = writes[index]!;
		inject({ type: "response", id, command, success: !error, data, error });
	};

	const steeringQueue = { messages: [] as object[] };
	const followUpQueue = { messages: [] as object[] };
	const agent = {
		steeringQueue, followUpQueue, followUpMode: "all",
		steer(message: object) { steeringQueue.messages.push(message); },
		followUp(message: object) { followUpQueue.messages.push(message); },
		clearAllQueues() { steeringQueue.messages = []; followUpQueue.messages = []; },
	};
	const sessionManager = { getSessionId: () => sessionId };
	const session = Object.assign(Object.create(AgentSession.prototype), {
		sessionManager, agent, _steeringMessages: [], _followUpMessages: [],
		_emitQueueUpdate() {
			inject({ type: "queue_update", steering: this._steeringMessages, followUp: this._followUpMessages });
		},
	});
	const ctx = {
		sessionManager, isIdle: () => session.isIdle,
		ui: { notify: (message: string) => inject({ type: "extension_ui_request", id: randomUUID(), method: "notify", message }) },
	};
	const starts: Array<(event: object, context: typeof ctx) => void> = [];
	let handle!: (args: string, context: typeof ctx) => Promise<void>;
	registerWorkerTaskBoundaries({
		on(name: string, fn: typeof starts[number]) { if (name === "session_start") starts.push(fn); },
		registerCommand(name: string, command: { handler: typeof handle }) {
			assert.equal(name, ABORT_QUEUE_COMMAND);
			handle = command.handler;
		},
	} as unknown as ExtensionAPI);
	const bind = () => starts.forEach(fn => fn({}, ctx));
	bind();
	const queue = (mode: "steer" | "followUp", text: string) => {
		(mode === "steer" ? session._steeringMessages : session._followUpMessages).push(text);
		session._emitQueueUpdate();
		agent[mode]({ role: "user", content: [{ type: "text", text }] });
	};
	const deliver = (mode: "steer" | "followUp") => {
		const message = (mode === "steer" ? steeringQueue : followUpQueue).messages.shift();
		assert.ok(message);
		(mode === "steer" ? session._steeringMessages : session._followUpMessages).shift();
		session._emitQueueUpdate();
		inject({ type: "message_start", message });
	};
	const withdraw = async (index: number) => {
		const message = writes[index]!.message!;
		assert.ok(message.startsWith(`/${ABORT_QUEUE_COMMAND} `));
		await handle(message.slice(message.indexOf(" ") + 1), ctx);
		reply(index, { disposition: "handled" });
	};

	const relayed = [{ requestId: "independent-child" }];
	const relays = { busy: false, broker: { list: () => relays.busy ? relayed : [] }, disconnect() {} };
	const approvals = { size: 0, list: () => [] };
	const interruption = new WorkerAbort();
	const activity = {
		status: "idle", activeTools: new Map(), recentItems: [], lastActivityAt: Date.now(),
		getActiveToolSummary() {}, touchHeartbeat() {}, scheduleSettleConfirm() {},
	};
	const worker: ChristinaWorkerManager = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		client, activity, approvals, relays, interruption, workerId: "w1", meta: { sessionId },
		dir: `mock-absent-${randomUUID()}`, config: { stallTimeoutSeconds: 0 }, hooks: { onStateChange() {} },
		generation: 1, generationAbort: new AbortController(), activeRequests: 0,
		mutations: new WorkerMutationQueue(), prompt: new WorkerPrompt(), compaction: { snapshot() {} },
		navigationReceipts: { clear() {}, latestLate() {} },
	});
	const abort = async () => {
		let result!: WorkerAbortResult;
		await worker.control("abort", undefined, outcome => { result = outcome; });
		return result;
	};
	const complete = async (index: number, state = idle) => {
		await withdraw(index);
		assert.equal(writes[index + 1]?.type, "abort");
		reply(index + 1);
		await tick();
		assert.equal(writes[index + 2]?.type, "get_state");
		reply(index + 2, state);
	};
	return { worker, client, wire, writes, reply, abort, complete, queue, deliver, bind, withdraw, agent, session, activity, relays, interruption };
}

function foreground(worker: ChristinaWorkerManager, admit?: (requireCurrentFor?: string) => void) {
	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	const tools = new Map<string, Tool>();
	const api = { registerTool(tool: Tool) { tools.set(tool.name, tool); } };
	const host: Pick<ChristinaToolsHost, "isActive" | "useWorker" | "getRow"> = {
		isActive: () => true,
		getRow: () => ({ state: "live", workerId: "w1", snapshot: worker.getSnapshot() }),
		async useWorker(_ctx, _id, operation, requireCurrentFor) {
			admit?.(requireCurrentFor);
			return operation(worker);
		},
	};
	registerChristinaTools(api as unknown as ExtensionAPI, host as ChristinaToolsHost);
	return async (name: string, args: Record<string, unknown>) => {
		const result = await tools.get(name)!.execute("call", { workerId: "w1", ...args }, undefined, undefined, {} as ExtensionToolContext);
		const first = result.content[0]!;
		assert.equal(first.type, "text");
		assert.ok(Buffer.byteLength(first.text) <= 16 * 1024);
		return JSON.parse(first.text);
	};
}

test("abort withdraws both queues in insertion order, not history or custom notice tickets", async () => {
	const f = fixture();
	const tool = foreground(f.worker);
	const ticket = { role: "custom", customType: "mpep-subagent-notice", details: {}, content: "private notice" };
	f.queue("followUp", "already delivered");
	f.agent.followUpQueue.messages.shift();
	f.session._followUpMessages.shift();
	f.queue("followUp", "same");
	f.agent.steer(ticket);
	f.queue("steer", "same");
	f.queue("followUp", "same");
	f.queue("steer", "\n\u202eDo not execute\t");
	const first = tool("christina_control", { action: "abort" });
	const joined = f.abort();
	assert.equal(f.writes.length, 2);
	assert.notEqual(f.worker.getSnapshot().status, "idle");
	await assert.rejects(f.worker.sendInstruction("too soon", "prompt"), /interruption/i);
	await f.complete(0);
	const { data, origin } = await first;
	assert.equal(origin, "worker");
	assert.equal(data.queueCleared, true);
	assert.deepEqual(data.withdrawn, [
		{ mode: "followUp", text: "same" }, { mode: "steer", text: "same" },
		{ mode: "followUp", text: "same" }, { mode: "steer", text: "\n\u202eDo not execute\t" },
	]);
	assert.deepEqual((await joined).withdrawn, data.withdrawn);
	assert.equal(f.session.pendingMessageCount, 0);
	assert.equal(f.agent.steeringQueue.messages.length, 1);
	assert.equal(f.agent.steeringQueue.messages[0], ticket);
	assert.deepEqual(f.agent.followUpQueue.messages, []);
	assert.doesNotMatch(JSON.stringify(data), /private notice|already delivered/);
	const next = f.worker.sendInstruction("next", "prompt");
	await tick();
	assert.equal(f.writes[3]?.message, "next");
	f.reply(3, { disposition: "started" });
	await next;
	assert.equal(f.writes.length, 4);
});

test("abort bypasses a stuck dispatch, separates local cancellation and fences a late prompt ACK", async () => {
	const f = fixture();
	const inFlight = f.worker.sendInstruction("unconfirmed", "steer");
	await tick();
	const queued = assert.rejects(f.worker.sendInstruction("never written", "followUp"), /before dispatch/);
	const stopping = f.abort();
	assert.equal(f.writes[2]?.type, "abort");
	await queued;
	await f.withdraw(1);
	f.reply(2);
	const result = await stopping;
	assert.equal(result.promptUnconfirmed, true);
	assert.equal(result.queueCleared, false);
	assert.deepEqual(result.withdrawn, []);
	assert.deepEqual(result.notDispatched, [{ mode: "followUp", text: "never written" }]);
	f.queue("steer", "unconfirmed");
	f.reply(0, { disposition: "queued" });
	await inFlight;
	await assert.rejects(f.worker.sendInstruction("do not inherit", "prompt"), /interruption/i);
	assert.equal(f.worker.getSnapshot().interruption, "unknown");
	const retry = f.abort();
	await f.complete(3);
	assert.deepEqual((await retry).withdrawn, [{ mode: "steer", text: "unconfirmed" }]);
	assert.equal(f.worker.getSnapshot().interruption, undefined);
});

test("an input hook can enqueue and deliver after the withdrawal but before the stop ACK", async () => {
	for (const mode of ["steer", "followUp"] as const) {
		const f = fixture();
		const sending = f.worker.sendInstruction("B", mode);
		await tick(); // The original RPC was written but Pi is still preparing the input.
		const stopping = f.abort();
		assert.equal(f.writes[2]?.type, "abort", "do not wait for the old prompt ACK");
		await f.withdraw(1); // Both queues were empty at this instant.
		f.queue(mode, "B");
		f.reply(0, { disposition: "queued" });
		f.deliver(mode);
		assert.equal(f.session.pendingMessageCount, 0);
		f.reply(2);
		await sending;
		await tick();
		// The old implementation queried state here and accepted this empty sample.
		if (f.writes[3]?.type === "get_state") f.reply(3, idle);
		const result = await stopping;
		assert.equal(f.client.hasUnconfirmedPrompt(), false);
		assert.equal(result.abortAcknowledged, true);
		assert.equal(result.promptUnconfirmed, true);
		assert.equal(result.queueCleared, false);
		assert.deepEqual(result.withdrawn, []);
		assert.deepEqual(result.notDispatched, []);
		assert.match(result.message, /history or executed/i);
		await assert.rejects(f.worker.sendInstruction("C", "prompt"), /interruption/i);

		const next = f.writes.length;
		const retry = f.abort();
		await f.complete(next);
		const recovery = await retry;
		assert.equal(recovery.queueCleared, true);
		assert.match(recovery.message, /earlier delivery remains unknown/i);
		assert.equal(f.writes.filter(write => write.message === "B").length, 1);
	}
});

test("the pre-write snapshot survives a detached dispatch ACK without queue events, retaining other withdrawals", async () => {
	const f = fixture();
	f.queue("followUp", "old");
	const cancel = new AbortController();
	const detached = assert.rejects(f.worker.sendInstruction("B", "steer", cancel.signal), /delivery is unknown/i);
	await tick();
	cancel.abort();
	await detached;
	const stopping = f.abort();
	await f.withdraw(1);
	f.reply(0, { disposition: "started" });
	f.reply(2);
	const result = await stopping;
	assert.equal(result.queueCleared, false);
	assert.equal(result.promptUnconfirmed, true);
	assert.deepEqual(result.withdrawn, [{ mode: "followUp", text: "old" }]);
	assert.equal(f.interruption.phase, "unknown");
});

test("only one internal delivery belongs to this withdrawal; no proof can clear earlier uncertainty", async () => {
	for (const scenario of ["stale", "duplicate", "external-first", "in-flight"] as const) {
		const f = fixture();
		const dispatch = scenario === "in-flight" ? f.worker.sendInstruction("same", "followUp") : undefined;
		if (dispatch) await tick();
		const index = f.writes.length;
		const stopping = f.abort();
		await f.withdraw(index);
		const nonce = f.writes[index].message!.split(" ")[2];
		const user = (proof?: string) => f.wire.handleData(JSON.stringify({
			type: "message_start", message: { role: "user", content: "same" }, [RESUME_WITHDRAWAL]: proof,
		}) + "\n");
		if (scenario === "external-first") user();
		user(scenario === "stale" ? randomUUID() : nonce);
		if (scenario === "duplicate") user(nonce);
		if (dispatch) {
			f.reply(0, { disposition: "queued" });
			await dispatch;
		}
		f.reply(index + 1);
		await tick();
		if (f.writes[index + 2]?.type === "get_state") f.reply(index + 2, idle);
		const result = await stopping;
		assert.equal(result.promptUnconfirmed, true, scenario);
		assert.equal(result.queueCleared, false, scenario);
		assert.equal(f.interruption.phase, "unknown", scenario);
	}
});

test("a previously acknowledged user delivery during withdrawal is not proof of removal", async () => {
	const f = fixture();
	f.queue("steer", "B");
	const stopping = f.abort();
	f.deliver("steer");
	await f.withdraw(0);
	f.reply(1);
	const result = await stopping;
	assert.equal(result.queueCleared, false);
	assert.equal(result.promptUnconfirmed, true);
	assert.deepEqual(result.withdrawn, []);
});

test("a queued ACK before abort and the helper's own empty queue update allow confirmed withdrawal", async () => {
	const f = fixture();
	const sending = f.worker.sendInstruction("B", "followUp");
	await tick();
	f.queue("followUp", "B");
	f.reply(0, { disposition: "queued" });
	await sending;
	const stopping = f.abort();
	await f.complete(1);
	const result = await stopping;
	assert.equal(result.queueCleared, true);
	assert.equal(result.promptUnconfirmed, false);
	assert.deepEqual(result.withdrawn, [{ mode: "followUp", text: "B" }]);
	assert.equal(f.interruption.phase, undefined);
});

test("an internal control prompt is not an in-flight ordinary dispatch", async () => {
	const f = fixture();
	const internal = f.client.prompt("/mpep-christina-compact-idle fixture");
	assert.equal(f.client.hasUnconfirmedPrompt(), true);
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), false);
	const stopping = f.abort();
	f.reply(0, { disposition: "handled" });
	await internal;
	await f.complete(1);
	assert.equal((await stopping).queueCleared, true);
});

test("a stale idle sample cannot settle a stopped turn across an unverified withdrawal", async () => {
	const f = fixture();
	const activity = new WorkerActivity({
		generation: () => 1, approvalRevision: () => 0, approvalSize: () => 0,
		backgroundAllowed: () => true, abortBlocked: () => Boolean(f.interruption.phase),
		meta: () => ({}), currentClient: () => f.client, hooks: { onStateChange() {} },
	} as unknown as WorkerActivityPort);
	activity.status = "running";
	activity["runSettlement"] = { aborted: true };
	const stale = activity.confirmSettled(f.client, MAX_SETTLE_RETRIES);
	const stopping = f.abort();
	f.reply(0, idle);
	await stale;
	assert.equal(activity.settlementPending, true);
	assert.equal(activity.status, "running");
	await f.complete(1);
	await stopping;
	const busy = activity.confirmSettled(f.client, MAX_SETTLE_RETRIES);
	f.reply(4, { ...idle, pendingMessageCount: 1 });
	await busy;
	assert.equal(activity.status, "running");
	const verified = activity.confirmSettled(f.client, MAX_SETTLE_RETRIES);
	f.reply(5, idle);
	await verified;
	assert.equal(activity.status, "idle");
});

test("a drained message is not a withdrawal and a missing binding never triggers a raw clear", async () => {
	const f = fixture();
	f.queue("steer", "between drain and history");
	f.agent.steeringQueue.messages.shift();
	const stopping = f.abort();
	await f.withdraw(0);
	f.reply(1);
	const result = await stopping;
	assert.equal(result.queueCleared, false);
	assert.deepEqual(result.withdrawn, []);
	assert.equal(f.session.pendingMessageCount, 1);

	const unbound = fixture();
	unbound.client.abortQueue.binding = undefined;
	const soft = unbound.abort();
	assert.deepEqual(unbound.writes.map(write => write.type), ["abort"]);
	unbound.reply(0);
	assert.match((await soft).message, /binding unavailable.*restart/i);
	await assert.rejects(unbound.worker.sendInstruction("blocked", "prompt"), /interruption/i);
});

test("a rejected helper, nonempty probe, or disconnect never reports idle", async () => {
	const f = fixture();
	const failed = f.abort();
	f.reply(0, undefined, "rejected");
	f.reply(1);
	assert.equal((await failed).queueCleared, false);
	assert.notEqual(f.worker.getSnapshot().status, "idle");
	const retry = f.abort();
	await f.complete(2, { ...idle, pendingMessageCount: 1 });
	assert.equal((await retry).queueCleared, false);
	const stale = f.abort();
	await f.withdraw(5);
	f.reply(6);
	await tick();
	f.reply(7, idle);
	f.wire.handleData(JSON.stringify({ type: "queue_update", steering: ["late"], followUp: [] }) + "\n");
	assert.equal((await stale).queueCleared, false);
	const lost = f.abort();
	f.wire.handleClose(null);
	assert.match((await lost).message, /restart/i);
	await assert.rejects(f.worker.sendInstruction("blocked", "prompt"), /interruption/i);
});

test("an old command cannot withdraw from a rebound session or unlock a new generation", async () => {
	const f = fixture();
	const old = f.abort();
	f.bind(); // Same session ID, different worker extension binding.
	f.queue("followUp", "new binding");
	await f.withdraw(0);
	f.reply(1);
	assert.equal((await old).queueCleared, false);
	assert.equal(f.session.pendingMessageCount, 1);
	await assert.rejects(f.abort(), /restart/i);
	assert.equal(f.writes.length, 2);

	const replacement = fixture();
	const retiring = replacement.abort();
	replacement.worker["advanceGeneration"]();
	replacement.interruption.reset();
	const fresh = replacement.abort();
	await replacement.withdraw(0);
	replacement.reply(1);
	assert.equal((await retiring).queueCleared, false);
	assert.equal(replacement.interruption.phase, "pending");
	await replacement.complete(2);
	assert.equal((await fresh).queueCleared, true);
});

test("timed-out withdrawal preserves late evidence but cannot reopen dispatch on its own", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	f.queue("steer", "late");
	const pending = f.abort();
	t.mock.timers.tick(5_000);
	assert.equal((await pending).abortAcknowledged, false);
	await f.withdraw(0);
	f.reply(1);
	assert.equal(f.interruption.phase, "unknown");
	const retry = f.abort();
	await f.complete(2);
	assert.deepEqual((await retry).withdrawn, [{ mode: "steer", text: "late" }]);
});

test("abort_retry does not touch queues; abort leaves independent approvals in charge of admission", async () => {
	const f = fixture();
	f.relays.busy = true;
	f.queue("steer", "keep until abort");
	const retry = f.worker.control("abort_retry");
	assert.deepEqual(f.writes.map(write => write.type), ["abort_retry"]);
	f.reply(0);
	await retry;
	assert.equal(f.session.pendingMessageCount, 1);
	const stopping = f.abort();
	await f.complete(1);
	assert.equal((await stopping).queueCleared, true);
	assert.equal(f.worker.listApprovals()[0]?.requestId, "independent-child");
	await assert.rejects(f.worker.sendInstruction("still blocked", "prompt"), /waiting for deletion approval/i);
});

test("retained managers cannot receive new work; observation and an unverified soft abort remain available", async () => {
	const f = fixture();
	const proofs: Array<string | undefined> = [];
	let stops = 0;
	f.worker.sendInstruction = async () => assert.fail("a predecessor must not dispatch");
	f.worker.control = async action => {
		assert.equal(action, "abort");
		stops++;
		return "Abort signal sent.";
	};
	const tool = foreground(f.worker, proof => {
		proofs.push(proof);
		if (proof) throw new Error(`Previous runtime cannot verify ${proof}; restart first.`);
	});
	for (const mode of ["prompt", "steer", "followUp"]) {
		await assert.rejects(tool("christina_send", { mode, message: "new task" }), /cannot verify deletion approval relay and queue-safe dispatch/);
	}
	assert.equal((await tool("christina_status", {})).data.rosterState, "live");
	const { data } = await tool("christina_control", { action: "abort" });
	assert.equal(stops, 1);
	assert.equal(data.status, "unconfirmed");
	assert.equal(data.queueCleared, false);
	assert.match(data.message, /not verified.*restart/i);
	assert.equal(data.withdrawn, undefined);
	assert.deepEqual(proofs, [...Array(3).fill("deletion approval relay and queue-safe dispatch"), undefined]);
});

test("only oversized withdrawals page; escaping and surrogate pairs round-trip exactly", async () => {
	const f = fixture();
	const tool = foreground(f.worker);
	const text = "\u202e\"🧪\n".repeat(3_000);
	f.queue("followUp", text);
	const result = tool("christina_control", { action: "abort" });
	await f.complete(0);
	const { data } = await result;
	assert.equal(data.withdrawnCount, 1);
	assert.equal(data.withdrawn, undefined);
	let next = data.nextAction;
	let body = "";
	while (next) {
		const page = await tool(next.tool, next.args);
		assert.equal(page.data.workerReceiptText.origin, "worker");
		body += page.data.workerReceiptText.text;
		next = page.data.page.nextAction;
	}
	assert.deepEqual(JSON.parse(body), { withdrawn: [{ mode: "followUp", text }], notDispatched: [] });
	f.bind();
	await assert.rejects(tool(data.nextAction.tool, data.nextAction.args), /expired/i);
});
