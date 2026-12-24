import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { WorkerAbort } from "../../mpep/christina-mode/worker/control/abort.ts";
import { WorkerPrompt } from "../../mpep/christina-mode/worker/control/prompt.ts";
import { WorkerMutationQueue } from "../../mpep/christina-mode/worker/control/queue.ts";

/** Feed the real client parser and manager callbacks, never a real worker or archive. */
function fixture() {
	const events: ChristinaWorkerEventPayload[] = [];
	const activity = {
		status: "running", activeTools: new Map(), touchHeartbeat() {}, handleRpcEvent() {}, clearTimers() {}, scheduleSettleConfirm() {},
		setStatus(value: string) { this.status = value; },
	};
	const worker: ChristinaWorkerManager = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		activity, workerId: "w1", generation: 1, generationAbort: new AbortController(), activeRequests: 0,
		dir: `mock-absent-${randomUUID()}`, meta: { sessionId: "mock" }, writeMeta() {},
		approvals: { size: 0, cancel() {} }, relays: { disconnect() {} }, navigationReceipts: { clear() {} },
		compaction: { disconnect() {}, retire() {} }, mutations: new WorkerMutationQueue(),
		prompt: new WorkerPrompt(), interruption: new WorkerAbort(),
		hooks: { onStateChange() {}, onWakeup(event: ChristinaWorkerEventPayload) { events.push(event); } },
	});
	const connect = () => {
		const client = new ChristinaRpcClient(".", []);
		const writes: Array<{ id: string; type: string }> = [];
		const wire = client as unknown as { proc: unknown; handleData(line: string): void; handleClose(code: number): void };
		const proc = {
			exitCode: null as number | null, signalCode: null,
			stdin: { writable: true, write(line: string) { writes.push(JSON.parse(line)); } },
		};
		wire.proc = proc;
		client.alive = true;
		worker["client"] = client;
		client.onEvent(event => worker["handleRpcEvent"](client, event));
		client.onExit(code => worker["handleRpcExit"](client, code));
		const emit = (event: object) => wire.handleData(JSON.stringify(event) + "\n");
		const update = (steering: string[], followUp: string[]) => emit({ type: "queue_update", steering, followUp });
		return {
			writes, emit, update,
			async queued(text: string, mode: "steer" | "followUp", steering: string[], followUp: string[]) {
				const sending = worker.sendInstruction(text, mode);
				await tick();
				const request = writes.at(-1)!;
				assert.equal(request.type, "prompt");
				update(steering, followUp);
				emit({ type: "response", command: "prompt", id: request.id, success: true, data: { disposition: "queued" } });
				const result = await sending;
				const hint = /submitted text hint: ([0-9a-f]+)/.exec(result)?.[1];
				assert.ok(hint);
				return hint;
			},
			exit() { proc.exitCode = 7; wire.handleClose(7); },
		};
	};
	const first = connect();
	let current = first;
	worker["spawnProcess"] = async () => { current = connect(); return true; };
	return { worker, events, first, current: () => current };
}

test("queued then exit: one bounded last-observation warning, including duplicates, without instruction text", async () => {
	const { first, worker, events } = fixture();
	const text = "sensitive work material 🧪".repeat(200);
	const hint = await first.queued(text, "steer", [text], []);
	const next = await first.queued("other task", "followUp", [text, text], ["other task"]);
	first.update([text, text], ["other task", text, text, text]);
	first.exit();
	assert.equal(events.length, 1);
	const event = events[0]!;
	assert.equal(event.eventType, "worker_crashed");
	assert.ok(event.summary.includes(`steer=2 [${hint}, ${hint}], followUp=4 [${next}, ${hint}, ${hint}, …]`));
	assert.match(event.summary, /last observed.*execution.*uncertain.*confirm/i);
	assert.ok(event.summary.length < 600);
	assert.doesNotMatch(JSON.stringify([events, worker["meta"]]), /sensitive work material|other task/);
	assert.doesNotMatch(await worker.control("restart"), /last observed/i);
	assert.equal(first.writes.length, 2, "reporting never replays a prompt");
});

test("queued then actually taken: the empty queue update before message_start supersedes the queued ACK", async () => {
	const { first, events } = fixture();
	await first.queued("consumed", "followUp", [], ["consumed"]);
	first.update([], []);
	first.emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "consumed" }] } });
	first.exit();
	assert.equal(events.length, 1);
	assert.doesNotMatch(events[0]!.summary, /last observed|text hint/i);
});

test("a confirmed abort clears the old observation even without another queue event", async () => {
	const { first, worker, events } = fixture();
	await first.queued("withdrawn", "steer", ["withdrawn"], []);
	// C1 has its own wire tests. Here the manager receives the final proof but
	// we deliberately omit the usual earlier queue_update([]) notification.
	worker["interruption"].interrupt = async () => ({
		abortAcknowledged: true, queueCleared: true, promptUnconfirmed: false,
		withdrawn: [{ mode: "steer", text: "withdrawn" }], notDispatched: [],
		message: "confirmed", retain: () => undefined,
	});
	await worker.control("abort");
	first.exit();
	assert.equal(events.length, 1);
	assert.doesNotMatch(events[0]!.summary, /last observed/i);
});

test("restart reports only the old connection's last queue; late traffic cannot contaminate its successor", async () => {
	const { first, worker, events, current } = fixture();
	const taken = await first.queued("first", "steer", ["first"], []);
	const remaining = await first.queued("second", "followUp", ["first"], ["second"]);
	first.update([], ["second"]);
	const restarted = await worker.control("restart");
	assert.match(restarted, /last observed.*steer=0, followUp=1.*uncertain/i);
	assert.ok(restarted.includes(remaining));
	assert.ok(!restarted.includes(taken));
	first.update(["stale"], []);
	first.exit();
	current().exit();
	assert.equal(events.length, 1);
	assert.doesNotMatch(events[0]!.summary, /last observed/i);
});
