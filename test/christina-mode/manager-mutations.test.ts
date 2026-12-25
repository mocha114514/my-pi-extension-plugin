import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createJiti } from "jiti";
import {
	attachWorkerId,
	type ChristinaNoticeEvent,
	type ChristinaWorkerEventPayload,
} from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRpcClient, type RpcEvent, type RpcUIResponder } from "../../mpep/christina-mode/rpc-client.ts";
import { workerDir } from "../../mpep/christina-mode/paths.ts";
import { WORKER_SLOT_FILE } from "../../mpep/christina-mode/roster/worker-name.ts";
import { FleetSession } from "../../mpep/christina-mode/foreground/fleet-session.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/storage/unread-events.ts";
import type { WorkerActivity } from "../../mpep/christina-mode/worker/control/activity.ts";
import { COMPACT_COMMAND, type WorkerCompaction } from "../../mpep/christina-mode/worker/control/compact.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { NAVIGATION_CAPABILITY, NAVIGATION_COMMAND, NAVIGATION_PREFIX } from "../../mpep/christina-mode/worker/navigation/commands.ts";
import { RESUME_WITHDRAWAL } from "../../mpep/christina-mode/worker/task-queue/withdrawal.ts";
import { TASK_BOUNDARY_PREFIX } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";
import { MAX_SETTLE_RETRIES, META_FILE, CHRISTINA_COMPACT_PREFIX, SETTLE_CONFIRM_MS, type ChristinaWorkerHooks } from "../../mpep/christina-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

function managed(t: TestContext, hooks?: ChristinaWorkerHooks, storageKey = "manager-mutation") {
	const dir = mkdtempSync(join(tmpdir(), "christina-manager-mutation-"));
	const isolateAgentDir = storageKey === "manager-mutation";
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	if (isolateAgentDir) process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	const notices: ChristinaWorkerEventPayload[] = [];
	const worker = new ChristinaWorkerManager("manager-mutation", storageKey, dir, dir, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", undefined, true, hooks ?? { onWakeup: event => notices.push(event), onStateChange() {} });
	const state = worker as unknown as {
		client: ChristinaRpcClient;
		dir: string;
		generationAbort: AbortController;
		sessionIdentityConflict?: string;
		relays: { bind(client: ChristinaRpcClient, id: string): void; isCurrent(client: ChristinaRpcClient): boolean };
		activity: WorkerActivity;
		compaction: WorkerCompaction;
		status: string;
		startupPromise?: Promise<void>;
		spawnProcess(...args: unknown[]): Promise<boolean>;
		acquireOwnership(): { ok: boolean };
		dirLock: { releaseOwnership(): boolean };
		detachListeners: Array<() => void>;
		handleRpcEvent(client: ChristinaRpcClient, event: RpcEvent): void;
		handleRpcExit(client: ChristinaRpcClient, code: number | null): void;
		handleUIRequest(client: ChristinaRpcClient, event: Record<string, unknown>, respond: RpcUIResponder): boolean;
	};
	const client = new ChristinaRpcClient(dir, []);
	const requests: Record<string, unknown>[] = [];
	const wire = client as unknown as {
		proc: unknown;
		handleData(text: string): void;
		handleClose(code: number | null): void;
	};
	wire.proc = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write: (line: string) => { requests.push(JSON.parse(line)); } },
	};
	state.client = client;
	state.status = "idle";
	client.alive = true;
	state.detachListeners.push(
		client.onEvent(event => state.handleRpcEvent(client, event)),
		client.onExit(code => state.handleRpcExit(client, code)),
		client.onUIRequest((event, respond) => state.handleUIRequest(client, event, respond)),
	);
	const inject = (value: unknown) => wire.handleData(JSON.stringify(value) + "\n");
	const reply = (index: number, data: unknown, error?: string) => inject({
		type: "response", id: requests[index]?.id, command: requests[index]?.type, data, success: error === undefined, error,
	});
	t.after(() => {
		state.activity.clearTimers();
		for (const detach of state.detachListeners) detach();
		wire.handleClose(null);
		state.dirLock.releaseOwnership();
		if (isolateAgentDir) {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return { worker, state, notices, requests, inject, reply, disconnect: () => wire.handleClose(null) };
}

const available = (name: string) => ({ commands: [{ name, source: "extension",
	description: name === NAVIGATION_COMMAND ? NAVIGATION_CAPABILITY : undefined }] });

test("cancellation removes a queued send without waiting for an unacknowledged prompt", async t => {
	const f = managed(t);
	const first = f.worker.sendInstruction("first", "prompt");
	await tick();
	const cancellation = new AbortController();
	const queued = f.worker.sendInstruction("cancel this", "prompt", cancellation.signal);
	cancellation.abort();
	await assert.rejects(queued, /abort/i);
	assert.equal(f.requests.length, 1);
	f.reply(0, { disposition: "started" });
	await first;
	await tick();
	assert.equal(f.requests.length, 1, "the cancelled item must not run once the queue advances");
});

test("navigation preflight cancels promptly without dispatching or retaining its mutation reservation", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const sessionId = f.worker.getSnapshot().sessionId;
	const pending = f.worker.navigate({
		targetId: "entry", expectedSessionId: sessionId, expectedInstanceId: "fixture-writer",
	}, cancellation.signal);
	await tick();
	assert.deepEqual(f.requests.map(request => request.type), ["get_commands", "get_state"]);
	cancellation.abort();
	assert.equal((await pending).outcome, "cancelled");
	assert.equal(f.worker.getSnapshot().navigation, undefined);
	f.reply(0, available(NAVIGATION_COMMAND));
	f.reply(1, { sessionId });
	await tick();
	assert.equal(f.requests.length, 2);
});

test("a cancelled compact fences mutations until both its ACK and correlated receipt arrive", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const compact = f.worker.control("compact", cancellation.signal);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	assert.equal(f.requests[1]?.type, "prompt");
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	cancellation.abort();
	await assert.rejects(compact, /outcome is unknown.*Do not retry/);
	assert.equal(f.state.compaction.snapshot().pending, true);
	await assert.rejects(f.worker.control("compact"), /outcome is unknown/);
	f.reply(1, { disposition: "handled" });
	await assert.rejects(f.worker.sendInstruction("must not write", "prompt"), /not reached a confirmed terminal response/);
	assert.equal((await f.worker.navigate({
		targetId: "entry", expectedSessionId: f.worker.getSnapshot().sessionId, expectedInstanceId: "fixture-writer",
	})).outcome, "busy");
	f.inject({ type: "extension_ui_request", id: "compact-done", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "ok" });
	const sent = f.worker.sendInstruction("allowed after proof", "prompt");
	await tick();
	assert.equal(f.requests[2]?.type, "get_state", "a late successful disposition independently schedules a stats read");
	assert.equal(f.requests[3]?.message, "allowed after proof");
	f.reply(3, { disposition: "started" });
	f.reply(2, { isStreaming: true });
	await sent;
});

test("compaction waits for the matching receipt and reports unknown on confirmed retirement", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const pending = f.state.compaction.dispatch(f.state.client, unknown);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, { disposition: "handled" });
	await tick();
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}wrong:ok`);
	assert.equal(f.state.compaction.snapshot().pending, true);
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${nonce}:busy`);
	assert.equal(await pending, "busy");
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "busy" });

	const cancellation = new AbortController();
	const retired = assert.rejects(f.state.compaction.dispatch(f.state.client, unknown, cancellation.signal), /unknown compaction/);
	const secondNonce = String(f.requests[1]?.message).split(" ")[1];
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${secondNonce}:ok`);
	cancellation.abort();
	await retired;
	assert.equal(f.state.compaction.snapshot().pending, true, "a receipt without its ACK is not terminal");
	f.state.compaction.retire(); // The manager calls this only after confirming the writer has stopped.
	assert.equal(f.state.compaction.snapshot().pending, false);
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
	f.reply(1, { disposition: "handled" });
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
});

test("compaction preserves correlated outcomes when local cancellation races the evidence", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const first = new AbortController();
	const committed = f.state.compaction.dispatch(f.state.client, unknown, first.signal);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, { disposition: "handled" });
	first.abort();
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok`);
	assert.equal(await committed, "ok");

	const second = new AbortController();
	const rejected = assert.rejects(f.state.compaction.dispatch(f.state.client, unknown, second.signal), /unknown compaction/);
	second.abort();
	await rejected;
	assert.equal(f.state.compaction.pending, true);
	f.reply(1, undefined, "late refusal");
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "err:late refusal" });
	assert.equal(f.requests.length, 2, "neither local cancellation replays the command");
});

test("compaction accepts its old writer's matching receipt and ACK during retirement", async t => {
	const f = managed(t);
	const enteredStop = Promise.withResolvers<void>();
	const finishStop = Promise.withResolvers<void>();
	f.state.client.isProcessConfirmedDead = () => false;
	f.state.client.gracefulStop = async () => { enteredStop.resolve(); await finishStop.promise; };
	const compact = assert.rejects(f.worker.control("compact"), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];

	const restart = assert.rejects(f.worker.control("restart"), /refusing to spawn a second writer/);
	await enteredStop.promise;
	try {
		await compact;
		f.inject({ type: "extension_ui_request", id: "retiring-noise", method: "notify", message: "old worker chatter" });
		f.inject({ type: "extension_ui_request", id: "wrong-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}wrong:ok` });
		f.reply(1, { disposition: "handled" });
		assert.deepEqual(f.worker.getSnapshot().compaction, { pending: true });
		f.inject({ type: "extension_ui_request", id: "retiring-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
		assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "ok" });
		assert.equal(f.requests.length, 2, "a retiring writer cannot hydrate the current session");
		assert.ok(!f.worker.getSnapshot().recentItems.some(item => item.text.includes("chatter")));
	} finally {
		finishStop.resolve();
		await restart;
	}
});

test("pipe loss after compact ACK ends only the local receipt wait", async t => {
	const f = managed(t);
	f.state.client.isProcessConfirmedDead = () => false;
	const compact = assert.rejects(f.worker.control("compact"), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	f.reply(1, { disposition: "handled" });
	await tick();
	f.disconnect();
	const ended = await Promise.race([compact.then(() => true), tick().then(() => false)]);
	assert.equal(ended, true, "no outstanding prompt promise remains to interrupt the receipt wait");
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: true });
	assert.equal(f.worker.getSnapshot().physicalAlive, true);
});

test("late compact ACK restarts stats hydration after compaction_end could not read them", async t => {
	const f = managed(t);
	const cancel = new AbortController();
	const compact = assert.rejects(f.worker.control("compact", cancel.signal), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	cancel.abort();
	await compact;
	f.inject({ type: "compaction_start" });
	f.inject({ type: "compaction_end" });
	f.reply(2, { isCompacting: false });
	await tick();
	assert.equal(f.requests.length, 3, "the unconfirmed prompt blocks the first stats sample");
	f.inject({ type: "extension_ui_request", id: "late-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
	assert.equal(f.requests.length, 3, "the receipt is not sufficient on its own");
	f.reply(1, { disposition: "handled" });
	assert.equal(f.requests[3]?.type, "get_state");
	f.reply(3, { isCompacting: false });
	await tick();
	assert.equal(f.requests[4]?.type, "get_session_stats");
	f.reply(4, { assistantMessages: 4, contextUsage: { tokens: 37 } });
	await tick();
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "ok" });
	assert.equal(f.worker.getSnapshot().turns, 4);
	assert.equal(f.worker.getSnapshot().contextTokens, 37);
});

test("reset preflight failures leave the current writer and its relay generation intact", async t => {
	const { worker, state } = managed(t);
	assert.equal(state.acquireOwnership().ok, true);
	const { client, generationAbort, sessionIdentityConflict } = state;
	state.relays.bind(client, "w1");
	const stillCurrent = () => {
		assert.equal(state.client, client);
		assert.equal(client.alive, true);
		assert.equal(state.generationAbort, generationAbort);
		assert.equal(generationAbort.signal.aborted, false);
		assert.equal(state.relays.isCurrent(client), true);
		assert.equal(state.sessionIdentityConflict, sessionIdentityConflict);
	};
	t.mock.method(state, "acquireOwnership", () => ({ ok: false }), { times: 1 });
	await assert.rejects(worker.control("reset"), /owns this worker directory/);
	stillCurrent();

	const foreign = JSON.stringify({ mainSessionFile: join(state.dir, "another-session.jsonl") });
	writeFileSync(join(state.dir, META_FILE), foreign);
	await assert.rejects(worker.control("reset"), /different foreground session file/);
	stillCurrent();
	assert.equal(readFileSync(join(state.dir, META_FILE), "utf8"), foreign);
});

test("successful reset does not expose the old session's compact outcome", async t => {
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const original = f.worker.getSnapshot().sessionId;
	const compact = f.worker.control("compact");
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	f.inject({ type: "extension_ui_request", id: "busy-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:busy` });
	f.reply(1, { disposition: "handled" });
	await assert.rejects(compact, /became busy/);
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "busy" });

	// Keep reset ownership, old-writer teardown and fresh metadata real; replace only process launch.
	f.state.client.gracefulStop = async () => f.disconnect();
	f.state.spawnProcess = async () => true;
	assert.match(await f.worker.control("reset"), /started fresh session/);
	assert.notEqual(f.worker.getSnapshot().sessionId, original);
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false });
});

test("heartbeat still probes an unconfirmed prompt after the local waiter is gone", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const rejected = assert.rejects(f.worker.sendInstruction("might be running", "prompt", cancellation.signal), /delivery is unknown/);
	await tick();
	cancellation.abort();
	await rejected;
	const activity = f.state.activity as unknown as { checkHeartbeat(): Promise<void>; lastProbeAt: number };
	const probe = activity.checkHeartbeat();
	assert.deepEqual(f.requests.map(request => request.type), ["prompt", "get_state"]);
	activity.lastProbeAt = 0;
	await activity.checkHeartbeat();
	assert.equal(f.requests.length, 2, "one health probe may be in flight");
	f.reply(1, { isStreaming: false });
	await probe;
	assert.equal(f.state.client.hasUnconfirmedPrompt(), true);
	f.reply(0, { disposition: "started" });
	await activity.checkHeartbeat();
	assert.equal(f.requests.length, 2, "an idle worker no longer needs probes after the ACK");
});

test("settlement recovers once an exhausted confirmation observes an idle heartbeat", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const activity = f.state.activity as unknown as { checkHeartbeat(): Promise<void>; lastProbeAt: number };
	f.inject({ type: "agent_start" });
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled" });
	for (let i = 0; i <= MAX_SETTLE_RETRIES; i++) {
		t.mock.timers.tick(i === 0 ? SETTLE_CONFIRM_MS : 500);
		assert.equal(f.requests.at(-1)?.type, "get_state");
		f.reply(i, { pendingMessageCount: 1 });
		await tick();
	}
	const settledProbes = f.requests.length;
	t.mock.timers.tick(5_000);
	assert.equal(f.requests.length, settledProbes);
	assert.equal(f.state.status, "running");
	assert.equal(f.notices.length, 0);

	const stillBusy = activity.checkHeartbeat();
	f.reply(settledProbes, { isStreaming: true });
	await stillBusy;
	t.mock.timers.tick(500);
	assert.equal(f.requests.length, settledProbes + 1, "busy heartbeats do not restart the retry burst");

	activity.lastProbeAt = 0;
	const recovered = activity.checkHeartbeat();
	f.reply(settledProbes + 1, { pendingMessageCount: 0 });
	await recovered;
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(settledProbes + 2, { pendingMessageCount: 0 });
	await tick();
	assert.equal(f.state.status, "idle");
	assert.equal(f.notices.length, 1);
	assert.equal(f.notices[0]?.eventType, "worker_finished");
	assert.match(f.notices[0]!.summary, /worker finished/i);
});

function endRun(f: ReturnType<typeof managed>, text: string) {
	f.inject({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
	f.inject({ type: "agent_settled" });
}

test("each terminal run is recorded once even when a follow-up outruns the idle probe", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const root = mkdtempSync(join(tmpdir(), "christina-fleet-settle-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const notified: ChristinaNoticeEvent[] = [];
	let f!: ReturnType<typeof managed>;
	let workerHooks!: ChristinaWorkerHooks;
	const fleet = FleetSession.open("settle", false, root, { cwd: root }, {
		make(_id, hooks) {
			workerHooks = hooks;
			f = managed(t, hooks, "settle");
			// The real parser is attached to an in-memory wire, not an OS process.
			t.mock.method(f.worker, "startReady", async () => {});
			t.mock.method(f.worker, "hasLiveProcess", () => true);
			return f.worker;
		},
		changed() {}, wake: event => notified.push(event),
	});
	t.after(() => {
		fleet.retire(); fleet.store.close();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	fleet.commitBinding();
	const empty = await fleet.roster.manage("list");
	assert.equal(empty.aliveCount, 0);
	assert.deepEqual(empty.workers, []);
	const name = "Run reporter";
	assert.equal((await fleet.roster.manage("create", undefined, undefined, undefined, name)).workerId, "w1");
	const slotFile = join(workerDir(fleet.key, "w1", root), WORKER_SLOT_FILE);
	const originalSlot = readFileSync(slotFile, "utf8");
	assert.deepEqual(JSON.parse(originalSlot), { name });
	// Read through a separate storage handle rather than the fleet's retry queue.
	const saved = () => ChristinaUnreadEvents.open(fleet.store).list("w1").map(event => event.message);
	f.inject({ type: "agent_start" });
	endRun(f, "first result");
	f.inject({ type: "agent_settled" });
	assert.equal(saved().length, 1);
	const firstEvent = JSON.parse(saved()[0]!);
	assert.equal(firstEvent.name, name);
	const firstId = firstEvent.outputId;
	assert.equal(fleet.getOutput("w1", firstId)?.text, "first result");
	assert.doesNotMatch(saved()[0]!, /first result/);
	assert.deepEqual(notified, []);
	assert.equal(f.worker.getSnapshot().status, "running");

	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[0]?.type, "get_state");
	f.inject({ type: "agent_start" });
	f.reply(0, {});
	await tick();
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.deepEqual(notified, []);

	endRun(f, "second result");
	const recorded = saved();
	assert.equal(recorded.length, 2);
	const secondId = JSON.parse(recorded[1]!).outputId;
	assert.notEqual(secondId, firstId);
	assert.equal(fleet.getOutput("w1", secondId)?.text, "second result");
	assert.doesNotMatch(recorded[1]!, /second result/);
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(1, {});
	await tick();
	f.inject({ type: "agent_settled" });
	assert.deepEqual(notified, recorded.map(message => JSON.parse(message)));
	assert.deepEqual(saved(), recorded, "late delivery must not record the same run again");
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(f.worker.getSnapshot().finalOutput, "second result");
	assert.equal(fleet.getLatestOutput("w1")?.outputId, secondId);

	f.state.client.gracefulStop = async () => f.disconnect();
	f.state.spawnProcess = async () => true;
	assert.match(await f.worker.control("reset"), /started fresh session/);
	assert.equal(readFileSync(slotFile, "utf8"), originalSlot, "reset must preserve the exact slot metadata");
	assert.equal(fleet.store.nameOf("w1"), name);
	assert.equal(fleet.getOutput("w1", firstId), undefined);
	assert.equal(fleet.getOutput("w1", secondId), undefined);
	assert.equal(fleet.getLatestOutput("w1"), undefined);
	assert.deepEqual(saved(), recorded, "reset still leaves the unread history intact");

	// A retained pre-upgrade manager only supplies the old event, not its full report.
	const retiredReport = {
		eventType: "worker_finished" as const, hasTextOutput: true, elapsedSeconds: 1, summary: "Read the full report",
		untrustedPreview: { text: "retired report preview" }, nextActions: [],
	};
	workerHooks.onRunCompletion?.(retiredReport)?.();
	const legacy = JSON.parse(saved().at(-1)!);
	assert.equal(legacy.outputId, undefined);
	assert.equal(legacy.untrustedPreview, undefined);
	assert.match(legacy.summary, /no full report is available/i);
	assert.equal(fleet.getLatestOutput("w1"), undefined);
});

for (const continuation of ["overflow recovery", "provider retry", "pre-settlement continuation"] as const) {
	test(`task time survives another agent_start during ${continuation}`, async t => {
		const startedAt = 80_000;
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startedAt });
		const completions: ChristinaWorkerEventPayload[] = [];
		const f = managed(t, {
			onStateChange() {},
			onWakeup() {},
			onRunCompletion(event) { completions.push(event); },
		});
		const finished = { role: "assistant", stopReason: "stop", content: "done" };
		const failure = { role: "assistant", stopReason: "error", errorMessage: continuation };
		const first = continuation === "pre-settlement continuation" ? finished : failure;

		f.inject({ type: "agent_start" });
		f.inject({ type: "turn_start" });
		t.mock.timers.tick(12_000);
		f.inject({ type: "message_end", message: first });
		f.inject({ type: "turn_end", message: first });
		f.inject({ type: "agent_end", messages: [first], willRetry: continuation === "provider retry" });
		if (continuation === "overflow recovery") {
			f.inject({ type: "compaction_start", reason: "overflow" });
			assert.equal(f.worker.getSnapshot().status, "compacting");
			assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);
		} else if (continuation === "provider retry") {
			f.inject({ type: "auto_retry_start", attempt: 1 });
		}
		assert.equal(completions.length, 0);

		t.mock.timers.tick(3_000);
		if (continuation === "overflow recovery") {
			f.inject({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true });
			assert.equal(f.requests[0]?.type, "get_state");
		}
		f.inject({ type: "agent_start" });
		f.inject({ type: "turn_start" });
		if (continuation === "overflow recovery") {
			f.reply(0, { isStreaming: true, isCompacting: false });
			await tick();
		}
		assert.equal(f.worker.getSnapshot().status, "running");
		assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);

		t.mock.timers.tick(5_000);
		f.inject({ type: "message_end", message: finished });
		if (continuation === "provider retry") f.inject({ type: "auto_retry_end", success: true, attempt: 1 });
		f.inject({ type: "turn_end", message: finished });
		f.inject({ type: "agent_end", messages: [finished], willRetry: false });
		f.inject({ type: "agent_settled" });
		assert.equal(completions.length, 1);
		const completion = completions[0];
		assert.equal(completion?.eventType, "worker_finished");
		assert.equal(completion.elapsedSeconds, 20);
	});
}

test("threshold compaction between turns preserves the task start until confirmed idle", async t => {
	const startedAt = 80_000;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startedAt });
	const f = managed(t);
	const toolTurn = { role: "assistant", stopReason: "toolUse", content: [] };
	const finished = { role: "assistant", stopReason: "stop", content: "done" };
	f.inject({ type: "agent_start" });
	f.inject({ type: "turn_start" });
	t.mock.timers.tick(10_000);
	f.inject({ type: "turn_end", message: toolTurn });
	f.inject({ type: "compaction_start", reason: "threshold" });
	t.mock.timers.tick(4_000);
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);
	f.inject({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
	assert.equal(f.requests[0]?.type, "get_state");
	f.reply(0, { isStreaming: true, isCompacting: false });
	await tick();
	f.inject({ type: "turn_start" });
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);

	f.inject({ type: "turn_end", message: finished });
	f.inject({ type: "agent_end", messages: [toolTurn, finished], willRetry: false });
	f.inject({ type: "agent_settled" });
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt, "settlement does not replace the idle probe");
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[1]?.type, "get_state");
	f.reply(1, { isStreaming: false, isCompacting: false });
	await tick();
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(f.worker.getSnapshot().runStartedAt, undefined);
});

test("a resumed turn outruns the compaction probe without letting it overwrite newer activity", async t => {
	const f = managed(t);
	f.inject({ type: "agent_start" });
	const startedAt = f.worker.getSnapshot().runStartedAt;
	f.inject({ type: "compaction_start", reason: "threshold" });
	f.inject({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
	assert.equal(f.requests[0]?.type, "get_state");
	f.inject({ type: "message_start", message: { role: "custom" } });
	assert.equal(f.worker.getSnapshot().status, "compacting");
	f.inject({ type: "turn_start" });
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);

	// Routing can compact again inside this turn. The first reply belongs to neither
	// the new compaction nor the approval that follows the assistant response.
	f.inject({ type: "compaction_start", reason: "threshold" });
	f.reply(0, { isStreaming: true, isCompacting: false });
	await tick();
	assert.equal(f.worker.getSnapshot().status, "compacting");
	f.inject({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
	assert.equal(f.requests[1]?.type, "get_state");
	f.inject({ type: "message_start", message: { role: "assistant" } });
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.state.handleUIRequest(f.state.client, {
		method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({
			toolCallId: "approval", toolName: "fixture", cwd: f.worker.dir,
			command: "fixture", reasons: ["fixture"], arguments: {},
		}),
	}, async () => true), true);
	f.reply(1, { isStreaming: false, isCompacting: false });
	await tick();
	assert.equal(f.worker.getSnapshot().status, "waiting_approval");
	assert.equal(f.requests.length, 2);
});

test("a new prompt after settlement starts a fresh task even while the previous idle probe is pending", async t => {
	const startedAt = 80_000;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startedAt });
	const elapsed: number[] = [];
	const f = managed(t, {
		onStateChange() {},
		onWakeup() {},
		onRunCompletion(event) { if (event.eventType === "worker_finished") elapsed.push(event.elapsedSeconds); },
	});
	const finished = { role: "assistant", stopReason: "stop", content: "done" };
	f.inject({ type: "agent_start" });
	t.mock.timers.tick(60_000);
	f.inject({ type: "agent_end", messages: [finished], willRetry: false });
	f.inject({ type: "agent_settled" });
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[0]?.type, "get_state");
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);

	const prompt = f.worker.sendInstruction("next task", "prompt");
	await tick();
	assert.equal(f.requests[1]?.type, "prompt");
	f.reply(1, { disposition: "started" });
	const nextStartedAt = Date.now();
	f.inject({ type: "agent_start" });
	await prompt;
	f.reply(0, { isStreaming: false, isCompacting: false });
	await tick();
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.worker.getSnapshot().runStartedAt, nextStartedAt);

	t.mock.timers.tick(4_000);
	f.inject({ type: "agent_end", messages: [finished], willRetry: false });
	f.inject({ type: "agent_settled" });
	assert.deepEqual(elapsed, [60, 4]);
});

function requestedCompaction(f: ReturnType<typeof managed>, requestId = 1) {
	const sessionId = f.worker.getSnapshot().sessionId;
	let serial = 0;
	return (phase: string, id = requestId, session = sessionId) => f.inject({
		type: "extension_ui_request", method: "notify", id: `request-${requestId}-${++serial}`,
		message: TASK_BOUNDARY_PREFIX + JSON.stringify({ kind: "compaction", phase, requestId: id, sessionId: session }),
	});
}

test("C5: one completion includes the full requested compaction gap and ignores stale receipts", async t => {
	const start = 100_000;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
	const records: Array<Parameters<NonNullable<ChristinaWorkerHooks["onRunCompletion"]>>> = [];
	const wakes: string[] = [];
	const f = managed(t, {
		onStateChange() {}, onWakeup(event) { wakes.push(event.eventType); },
		onRunCompletion(...args) {
			records.push(args);
			return () => { wakes.push(args[0].eventType); };
		},
	});
	const signal = requestedCompaction(f, 2);
	f.inject({ type: "agent_start" });
	t.mock.timers.tick(227_000);
	signal("accepted");
	f.inject({ type: "agent_end", messages: [{ role: "assistant", stopReason: "toolUse", content: "draft" }] });
	f.inject({ type: "compaction_start", reason: "manual" });
	f.inject({ type: "agent_settled", aborted: false });
	signal("aborted", 1);
	signal("failed", 2, "other-session");
	t.mock.timers.tick(120_000);
	assert.equal(records.length, 0);
	assert.deepEqual(wakes, []);
	assert.equal(f.requests.length, 0);
	f.inject({ type: "compaction_end", reason: "manual", aborted: false });
	f.reply(0, { isStreaming: false, isCompacting: false });
	await tick();
	signal("resume");
	f.inject({ type: "agent_start" });
	signal("accepted");
	signal("aborted");
	assert.equal(f.worker.getSnapshot().runStartedAt, start);
	t.mock.timers.tick(505_000);
	f.inject({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "final" }] });
	f.inject({ type: "agent_settled", aborted: false });
	f.inject({ type: "agent_settled", aborted: false });
	assert.equal(records.length, 1);
	const [[event, output]] = records;
	assert.equal(event.eventType, "worker_finished");
	assert.equal(event.elapsedSeconds, 852);
	assert.equal(output?.text, "final");
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(1, { isStreaming: false, isCompacting: false });
	await tick();
	assert.deepEqual(wakes, ["worker_finished"]);
	assert.equal(f.worker.getSnapshot().status, "idle");
});

test("C5: cancellation on either side of settlement, failed dispatch and disconnect release the task", async t => {
	const f = managed(t);
	for (const [index, phase] of ["aborted", "aborted", "failed"].entries()) {
		const signal = requestedCompaction(f, index + 1);
		f.inject({ type: "agent_start" });
		signal("accepted");
		f.inject({ type: "agent_end", messages: [] });
		if (!index) signal(phase);
		f.inject({ type: "agent_settled", aborted: false });
		signal(phase);
		signal("resume");
		const confirmed = f.state.activity.confirmSettled(f.state.client, 0);
		f.reply(index, { isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
		await confirmed;
		assert.equal(f.worker.getSnapshot().runStartedAt, undefined);
		assert.equal(f.worker.getSnapshot().status, phase === "aborted" ? "idle" : "error");
	}
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_aborted", "worker_aborted", "worker_stopped_with_error"]);
	f.inject({ type: "agent_start" });
	requestedCompaction(f, 4)("accepted");
	f.inject({ type: "agent_settled" });
	f.disconnect();
	assert.equal(f.worker.getSnapshot().runStartedAt, undefined);
	assert.equal(f.worker.getSnapshot().status, "crashed");
});

/** Drive both existing C1 acknowledgements and the final quiescence proof. */
async function withdrawAfterCompaction(f: ReturnType<typeof managed>, during?: (nonce: string) => void, verified = true) {
	const sessionId = f.worker.getSnapshot().sessionId;
	const { abortQueue } = f.state.client;
	const prefix = "MPEP_CHRISTINA_WITHDRAW:";
	const token = abortQueue.binding?.token ?? randomUUID();
	if (!abortQueue.binding) abortQueue.receive(prefix + JSON.stringify({ kind: "bind", token, sessionId }));
	const start = f.requests.length;
	const items = verified ? ["B", "C"].map(text => ({ mode: "followUp", text })) : [];
	let cleared: boolean | undefined;
	const work = f.worker.control("abort", undefined, result => {
		cleared = result.queueCleared;
		assert.deepEqual(result.withdrawn, items);
	});
	assert.deepEqual(f.requests.slice(start).map(req => req.type), ["prompt", "abort"]);
	const nonce = String(f.requests[start].message).split(" ")[2];
	f.inject({ type: "queue_update", steering: [], followUp: [] });
	abortQueue.receive(prefix + JSON.stringify({ kind: "removed", token, nonce, items }));
	during?.(nonce);
	f.reply(start, { disposition: "handled" });
	f.reply(start + 1, {});
	await tick();
	assert.equal(f.requests[start + 2]?.type, "get_state");
	f.reply(start + 2, { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: verified ? 0 : 2 });
	await work;
	assert.equal(cleared, verified);
}

for (const phase of ["aborted", "failed"]) {
	test(`C12: ${phase} with a retained queue settles once and only verified withdrawal reopens dispatch`, async t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = managed(t);
		const signal = requestedCompaction(f);
		const { activity, client } = f.state;
		const heartbeat = activity as unknown as { checkHeartbeat(): Promise<void> };
		f.inject({ type: "agent_start" });
		f.inject({ type: "queue_update", steering: [], followUp: ["B", "C"] });
		signal("accepted");
		f.inject({ type: "agent_end", messages: [] });
		f.inject({ type: "agent_settled", aborted: false });
		signal(phase);
		await assert.rejects(f.worker.sendInstruction("too early", "prompt"), /queue/i);
		const late = heartbeat.checkHeartbeat();
		const stale = activity.confirmSettled(client, 0);
		const current = activity.confirmSettled(client, 0);
		assert.equal(f.requests.length, 3);
		const stopped = { isStreaming: false, isCompacting: false };
		f.reply(2, { ...stopped, pendingMessageCount: 2 });
		await current;
		assert.equal(f.worker.getSnapshot().runStartedAt, undefined);
		assert.equal(f.worker.getSnapshot().status, "stalled");
		assert.match(f.worker.getSnapshot().lastError!, /2 queued.*abort/i);
		const empty = { ...stopped, pendingMessageCount: 0 };
		f.reply(0, empty);
		f.reply(1, empty);
		await Promise.all([late, stale]);
		f.inject({ type: "queue_update", steering: [], followUp: [] });
		f.inject({ type: "agent_settled", aborted: false });
		signal("resume");
		t.mock.timers.tick(30_000);
		await heartbeat.checkHeartbeat();
		assert.equal(f.requests.length, 3);
		assert.equal(f.worker.getSnapshot().status, "stalled");
		await assert.rejects(f.worker.sendInstruction("blocked", "followUp"), /queued.*abort/i);
		await withdrawAfterCompaction(f, undefined, false);
		assert.equal(f.worker.getSnapshot().status, "stalled");
		await withdrawAfterCompaction(f);
		assert.equal(f.worker.getSnapshot().status, "idle");
		assert.doesNotMatch(f.worker.getSnapshot().lastError ?? "", /queued/);
		const next = f.worker.sendInstruction("new work", "prompt");
		await tick();
		assert.equal(f.requests.at(-1)?.message, "new work");
		f.reply(f.requests.length - 1, { disposition: "started" });
		await next;
		assert.deepEqual(f.notices.map(event => event.eventType), [phase === "aborted" ? "worker_aborted" : "worker_stopped_with_error"]);
	});
}

test("C12: an exhausted probe can finish from heartbeat without losing a retained queue", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const signal = requestedCompaction(f);
	const { activity, client } = f.state;
	f.inject({ type: "agent_start" });
	signal("accepted");
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled", aborted: false });
	signal("failed");
	const stopped = { isStreaming: false, isCompacting: false };
	const probe = activity.confirmSettled(client, MAX_SETTLE_RETRIES);
	f.reply(0, stopped); // Missing queue count is not evidence of an empty queue.
	await probe;
	assert.equal(f.notices.length, 0);
	const heartbeat = activity as unknown as { checkHeartbeat(): Promise<void> };
	const recovered = heartbeat.checkHeartbeat();
	f.reply(1, { ...stopped, pendingMessageCount: 2 });
	await recovered;
	assert.equal(f.worker.getSnapshot().status, "stalled");
	t.mock.timers.tick(60_000);
	await heartbeat.checkHeartbeat();
	assert.equal(f.requests.length, 2);
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_stopped_with_error"]);
});

test("C12: active abort clearing the reserved queue never reports a retained queue", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const signal = requestedCompaction(f);
	f.inject({ type: "agent_start" });
	f.inject({ type: "queue_update", steering: [], followUp: ["B", "C"] });
	signal("accepted");
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled", aborted: false });
	await withdrawAfterCompaction(f, () => {
		signal("aborted");
		assert.notEqual(f.worker.getSnapshot().status, "stalled");
	});
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(3, { isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
	await tick();
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_aborted"]);
});

test("C14: an acknowledged start followed by Pi abort settles the original task only once", async t => {
	const f = managed(t);
	const signal = requestedCompaction(f);
	f.inject({ type: "agent_start" });
	signal("accepted");
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled", aborted: false });
	const start = f.worker.getSnapshot().runStartedAt;
	await withdrawAfterCompaction(f, nonce => {
		signal("resume");
		f.inject({ type: "agent_start" });
		assert.equal(f.worker.getSnapshot().runStartedAt, start);
		f.inject({ type: "turn_start" });
		f.inject({ type: "message_start", message: { role: "user", content: "fixture" }, [RESUME_WITHDRAWAL]: nonce });
		f.inject({ type: "agent_end", messages: [] });
		f.inject({ type: "agent_settled", aborted: true });
	});
	assert.equal(f.worker.getSnapshot().interruption, undefined);
	const confirmed = f.state.activity.confirmSettled(f.state.client, 0);
	f.reply(3, { isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
	await confirmed;
	assert.equal(f.worker.getSnapshot().status, "idle");
	const next = f.worker.sendInstruction("next", "prompt");
	await tick();
	assert.equal(f.requests[4]?.message, "next");
	f.reply(4, { disposition: "started" });
	await next;
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_aborted"]);
});

test("C11: only a full abort confirmed by Pi supersedes the previous retry error", async t => {
	const f = managed(t);
	const attempt = { role: "assistant", stopReason: "error", errorMessage: "429 backoff", content: [] };
	for (const [index, mode] of ["abort", "abort_retry", "failed", "unconfirmed"].entries()) {
		f.inject({ type: "agent_start" });
		f.inject({ type: "agent_end", messages: [attempt] });
		f.inject({ type: "auto_retry_start", attempt: 1, errorMessage: attempt.errorMessage });
		f.state.activity.abortRequested = mode === "abort" || mode === "unconfirmed";
		f.inject({ type: "auto_retry_end", success: false, finalError: mode === "failed" ? "429 backoff" : "Retry cancelled" });
		f.inject({ type: "agent_settled", aborted: mode === "abort" });
		const confirmed = f.state.activity.confirmSettled(f.state.client, 0);
		f.reply(index, { isStreaming: false, isCompacting: false });
		await confirmed;
		assert.equal(f.worker.getSnapshot().status, mode === "abort" ? "idle" : "error");
		assert.deepEqual(f.state.activity.lastMessages, [attempt]);
	}
	assert.deepEqual(f.notices.map(event => event.eventType), [
		"worker_aborted", "worker_stopped_with_error", "worker_stopped_with_error", "worker_stopped_with_error",
	]);
});

test("follow-up boundaries persist separate results within one agent_settled, without giving steers or failed tasks IDs", async t => {
	const startedAt = 80_000;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startedAt });
	const recorded: Array<{ event: ChristinaWorkerEventPayload; text?: string; sessionId?: string }> = [];
	const f = managed(t, {
		onStateChange() {}, onWakeup() {},
		onRunCompletion(event, output) { recorded.push({ event, text: output?.text, sessionId: output?.sessionId }); },
	});
	const sessionId = f.worker.getSnapshot().sessionId;
	const boundary = (kind: "start" | "followUp", id: string) => f.inject({
		type: "extension_ui_request", id, method: "notify", message: TASK_BOUNDARY_PREFIX + JSON.stringify({ kind, sessionId }),
	});
	const assistant = (text: string, stopReason = "stop", errorMessage?: string) => ({
		role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage,
	});
	const first = assistant("First draft");
	const afterSteer = assistant("First final\n🔬");
	const empty = assistant("");
	const errored = assistant("Unfinished but nonempty", "error", "provider failed");
	f.inject({ type: "agent_start" });
	boundary("start", "initial");
	f.inject({ type: "turn_end", message: first });
	t.mock.timers.tick(5_000);
	f.inject({ type: "message_start", message: { role: "user", content: "steer" } });
	f.inject({ type: "turn_end", message: afterSteer });
	assert.equal(recorded.length, 0);
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt);
	t.mock.timers.tick(7_000);
	boundary("followUp", "empty");
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt + 12_000);
	assert.equal(recorded[0]?.text, "First final\n🔬");
	assert.equal(recorded[0]?.sessionId, sessionId);
	f.inject({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [
		{ type: "text", text: "intermediate narration must not be archived" }, { type: "toolCall", id: "fixture" },
	] } });
	f.inject({ type: "turn_end", message: empty });
	t.mock.timers.tick(3_000);
	boundary("followUp", "failed");
	assert.equal(f.worker.getSnapshot().runStartedAt, startedAt + 15_000);
	t.mock.timers.tick(4_000);
	f.inject({ type: "turn_end", message: errored });
	f.inject({ type: "agent_end", messages: [first, afterSteer, empty, errored] });
	f.inject({ type: "agent_settled" });
	f.inject({ type: "agent_settled" });
	assert.deepEqual(recorded.map(({ event, text }) => [event.eventType, text]), [
		["worker_finished", "First final\n🔬"], ["worker_finished", undefined], ["worker_stopped_with_error", undefined],
	]);
	assert.equal(recorded[1]?.event.eventType === "worker_finished" && recorded[1].event.hasTextOutput, false);

	f.inject({ type: "agent_start" });
	boundary("start", "abort");
	const partial = assistant("partial");
	f.inject({ type: "turn_end", message: partial });
	f.inject({ type: "agent_end", messages: [partial] });
	t.mock.timers.tick(6_000);
	f.inject({ type: "agent_settled", aborted: true });
	assert.equal(recorded.at(-1)?.event.eventType, "worker_aborted");
	assert.equal(recorded.at(-1)?.text, undefined);
	assert.deepEqual(recorded.map(({ event }) => "elapsedSeconds" in event ? event.elapsedSeconds : undefined),
		[12, 3, 4, 6]);
});

test("only a terminal length stop marks a partial report, independently for each follow-up", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const recorded: Array<Parameters<NonNullable<ChristinaWorkerHooks["onRunCompletion"]>>> = [];
	const f = managed(t, {
		onStateChange() {}, onWakeup() {},
		onRunCompletion(...args) { recorded.push(args); },
	});
	const partial = { role: "assistant", stopReason: "length", content: [{ type: "text", text: "Partial…" }] };
	const done = { role: "assistant", stopReason: "stop", content: "Complete" };
	const nextTask = () => f.inject({
		type: "extension_ui_request", method: "notify", id: "next",
		message: TASK_BOUNDARY_PREFIX + JSON.stringify({ kind: "followUp", sessionId: f.worker.getSnapshot().sessionId }),
	});

	f.inject({ type: "agent_start" });
	f.inject({ type: "turn_end", message: partial });
	f.inject({ type: "agent_end", messages: [partial] });
	assert.equal(recorded.length, 0, "a length stop can still be recovered before settlement");
	f.inject({ type: "agent_start" });
	f.inject({ type: "turn_end", message: done });
	f.inject({ type: "agent_end", messages: [done] });
	f.inject({ type: "agent_settled" });
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0]![1]?.text, "Complete");
	assert.ok(!Object.hasOwn(recorded[0]![0], "modelTruncated"));
	assert.ok(!Object.hasOwn(recorded[0]![1]!, "modelTruncated"));

	f.inject({ type: "agent_start" });
	f.inject({ type: "turn_end", message: partial });
	nextTask();
	assert.equal(recorded.length, 2);
	f.inject({ type: "turn_end", message: done });
	f.inject({ type: "agent_end", messages: [partial, done] });
	f.inject({ type: "agent_settled" });
	assert.ok(!Object.hasOwn(recorded[2]![0], "modelTruncated"));
	assert.equal(recorded[2]![1]?.text, "Complete");

	f.inject({ type: "agent_start" });
	const cutCall = { ...partial, content: [...partial.content, { type: "toolCall", id: "unfinished" }] };
	f.inject({ type: "agent_end", messages: [cutCall] });
	f.inject({ type: "agent_settled" });
	assert.equal(recorded.length, 4);
	for (const [event, output] of [recorded[1]!, recorded[3]!]) {
		assert.equal(event.eventType, "worker_finished");
		assert.equal(event.modelTruncated, true);
		assert.match(event.summary, /incomplete/i);
		assert.doesNotMatch(event.summary, /full report/i);
		assert.equal(output?.text, "Partial…");
		assert.equal(output?.modelTruncated, true);
	}

	f.inject({ type: "agent_start" });
	f.inject({ type: "agent_end", messages: [{ ...partial, content: [] }] });
	f.inject({ type: "agent_settled" });
	const [empty, output] = recorded[4]!;
	assert.equal(empty.eventType, "worker_finished");
	assert.equal(empty.modelTruncated, true);
	assert.equal(empty.hasTextOutput, false);
	assert.equal(output, undefined);
});

test("a navigation receipt re-arms settlement of a target hook run already ended", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const sessionId = f.worker.getSnapshot().sessionId;
	const targetId = "target-entry";
	const navigation = f.worker.navigate({ targetId, expectedSessionId: sessionId, expectedInstanceId: "fixture-writer" });
	await tick();
	f.reply(0, available(NAVIGATION_COMMAND));
	f.reply(1, { sessionId });
	await tick();
	assert.equal(f.requests[2]?.type, "prompt");
	const nonce = String(f.requests[2]?.message).split(" ")[1]!.split(":")[0];
	const result = { outcome: "navigated", targetId, sessionId, oldLeafId: "old-entry", newLeafId: targetId };
	const encoded = Buffer.from(JSON.stringify(result)).toString("base64url");

	f.inject({ type: "agent_start" });
	endRun(f, "target branch result");
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[3]?.type, "get_state");
	f.inject({ type: "extension_ui_request", id: "nav", method: "notify", message: `${NAVIGATION_PREFIX}${nonce}:${encoded}` });
	f.reply(2, { disposition: "handled" });
	f.reply(3, {});
	f.reply(4, {});
	const { receiptId, ...received } = await navigation;
	assert.ok(receiptId);
	assert.deepEqual(received, result);
	assert.equal(f.worker.getSnapshot().status, "running", "the pre-receipt sample is stale");

	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[5]?.type, "get_state", "the target run still owns a settlement");
	f.reply(5, {});
	await tick();
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(f.worker.getSnapshot().finalOutput, "target branch result");
	assert.equal(f.notices.filter(event => event.eventType === "worker_finished" && event.hasTextOutput).length, 1);
	assert.doesNotMatch(JSON.stringify(f.notices), /target branch result/);
});

test("a slash identity read crossed by new run activity re-reads on the same writer", { timeout: 5_000 }, async t => {
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const original = f.worker.getSnapshot().sessionId;
	const stateFor = (sessionId: string) => ({ sessionId, sessionFile: join(f.worker.dir, `${sessionId}.jsonl`) });
	const readStarted = Promise.withResolvers<void>();
	const getState = f.state.client.getState.bind(f.state.client);
	t.mock.method(f.state.client, "getState", () => {
		readStarted.resolve();
		return getState();
	});
	const slash = f.worker.sendInstruction("/switch", "prompt");
	await tick();
	assert.equal(f.requests[0]?.type, "prompt");
	f.reply(0, { disposition: "handled" });
	await readStarted.promise;
	assert.equal(f.requests[1]?.type, "get_state");
	f.inject({ type: "agent_start" });
	f.reply(1, stateFor("obsolete"));
	await tick();
	assert.equal(f.worker.getSnapshot().sessionId, original);
	assert.equal(f.requests[2]?.type, "get_state");
	f.reply(2, { ...stateFor("selected"), isStreaming: true });
	assert.match(await slash, /Handled/);
	assert.equal(f.worker.getSnapshot().sessionId, "selected");
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.state.activity.pendingStatsHydration, true);
});

test("a newer slash acknowledgement and its identity result are not blocked by a detached read", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const stateFor = (sessionId: string) => ({ sessionId, sessionFile: join(f.worker.dir, `${sessionId}.jsonl`) });
	const abort = new AbortController();
	const older = assert.rejects(f.worker.sendInstruction("/older", "prompt", abort.signal), /delivery is unknown/i);
	await tick();
	abort.abort();
	await older;
	f.reply(0, { disposition: "handled" });
	assert.equal(f.requests[1]?.type, "get_state");

	const newer = f.worker.sendInstruction("/newer", "prompt");
	await tick();
	f.reply(2, { disposition: "handled" });
	await tick();
	t.mock.timers.tick(25);
	await tick();
	assert.equal(f.requests[3]?.type, "get_state");
	f.reply(3, stateFor("newer"));
	await newer;
	f.reply(1, stateFor("older"));
	await tick();
	assert.equal(f.worker.getSnapshot().sessionId, "newer");
	assert.equal(f.requests.length, 4, "the obsolete ACK cannot repin or start a competing retry");
});

test("out-of-order session stats cannot replace a newer sample", async t => {
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, { isStreaming: false });
	await tick();
	assert.equal(f.requests[1]?.type, "get_session_stats");
	const second = activity.refreshStateFromRpc(client);
	f.reply(2, { isStreaming: false });
	await tick();
	assert.equal(f.requests[3]?.type, "get_session_stats");
	f.reply(3, { assistantMessages: 8, contextUsage: { tokens: 42 } });
	await second;
	f.reply(1, { assistantMessages: 1, contextUsage: { tokens: 2 } });
	await first;
	assert.equal(activity.turns, 8);
	assert.equal(activity.contextTokens, 42);
	assert.equal(activity.pendingStatsHydration, false);
});

test("an identity-only refresh leaves invalidated idle stats eligible for a coalesced retry", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, { isStreaming: false });
	await tick();
	const identity = activity.refreshStateFromRpc(client, { includeStats: false });
	f.reply(2, { isStreaming: false });
	await identity;
	f.reply(1, { assistantMessages: 1 });
	await first;
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_session_stats", "get_state"]);
	assert.equal(activity.turns, 0);
	assert.equal(activity.pendingStatsHydration, true);

	t.mock.timers.tick(250);
	f.reply(3, { isStreaming: false });
	await tick();
	f.reply(4, { assistantMessages: 5 });
	await tick();
	assert.deepEqual(f.requests.slice(3).map(request => request.type), ["get_state", "get_session_stats"]);
	assert.equal(activity.turns, 5);
	assert.equal(activity.pendingStatsHydration, false);
});

test("stats hydration limits background retries and can resume on a fresh observation", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, undefined, "stats state unavailable");
	await first;
	const retryDelays = [250, 500, 1_000, 2_000, 4_000, 5_000];
	for (const [index, delay] of retryDelays.entries()) {
		t.mock.timers.tick(delay);
		assert.equal(f.requests[index + 1]?.type, "get_state");
		f.reply(index + 1, { isStreaming: true });
		await tick();
	}
	t.mock.timers.tick(60_000);
	assert.equal(f.requests.length, 1 + retryDelays.length);
	assert.equal(activity.pendingStatsHydration, true);

	const index = f.requests.length;
	const recovered = activity.refreshStateFromRpc(client);
	f.reply(index, { isStreaming: false });
	await tick();
	assert.equal(f.requests[index + 1]?.type, "get_session_stats");
	f.reply(index + 1, { assistantMessages: 4 });
	await recovered;
	assert.equal(activity.pendingStatsHydration, false);
	assert.equal(activity.turns, 4);
});

test("compaction uses a single state sample and refuses to override newer activity", async t => {
	const f = managed(t);
	const { activity } = f.state;
	f.inject({ type: "compaction_start", reason: "manual" });
	f.inject({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
	f.reply(0, { isStreaming: false, isCompacting: false });
	await tick();
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_session_stats"]);
	assert.equal(f.state.status, "idle");
	f.reply(1, { assistantMessages: 3 });
	await tick();
	assert.equal(activity.turns, 3);

	f.inject({ type: "compaction_start", reason: "threshold" });
	f.inject({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
	f.inject({ type: "agent_start" });
	f.inject({ type: "auto_retry_start", attempt: 1 });
	f.reply(2, { isStreaming: true });
	await tick();
	assert.equal(f.requests.length, 3);
	assert.equal(f.state.status, "retrying");
	assert.equal(activity.pendingStatsHydration, true);
});

test("compaction status waits for Pi to clear its transient compacting flag", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	f.inject({ type: "compaction_start", reason: "overflow" });
	f.inject({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true });
	f.reply(0, { isCompacting: true });
	await tick();
	assert.equal(f.state.status, "compacting");
	assert.equal(f.requests.length, 1, "stats are not safe while Pi still reports compaction");
	t.mock.timers.tick(500);
	f.reply(1, { isCompacting: false });
	await tick();
	assert.equal(f.state.status, "idle");
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_state", "get_session_stats"]);
	f.reply(2, { assistantMessages: 0 });
	await tick();
});

test("a late rejected prompt emits one recovery notice without resending", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const prompt = f.worker.sendInstruction("do not replay", "prompt", cancellation.signal);
	await tick();
	cancellation.abort();
	await assert.rejects(prompt, /delivery is unknown/);
	f.reply(0, undefined, "synthetic rejection");
	f.reply(0, undefined, "duplicate rejection");
	assert.equal(f.requests.length, 1);
	assert.equal(f.notices.length, 1);
	assert.equal(f.notices[0]?.eventType, "worker_late_prompt_rejection");
	assert.equal(f.notices[0]?.workerError.text, "synthetic rejection");
});

test("restart cancellation before commit skips work; after commit it reports the actual result", async t => {
	const f = managed(t);
	let releasePrior!: () => void;
	f.state.startupPromise = new Promise(resolve => { releasePrior = resolve; });
	let finish!: (ready: boolean) => void;
	let starts = 0;
	f.state.spawnProcess = async () => {
		starts++;
		return new Promise(resolve => { finish = resolve; });
	};
	const before = new AbortController();
	const cancelled = f.worker.control("restart", before.signal);
	before.abort();
	await assert.rejects(cancelled, /abort/i);
	releasePrior();
	await tick();
	assert.equal(starts, 0);

	const after = new AbortController();
	const committed = f.worker.control("restart", after.signal);
	await tick();
	assert.equal(starts, 1);
	after.abort();
	finish(false);
	await assert.rejects(committed, /restart could be confirmed/);
});

test("overlapping run events cannot clear waiting while the approval broker holds the request", async t => {
	const f = managed(t);
	let complete!: (written: boolean) => void;
	assert.equal(f.state.handleUIRequest(f.state.client, {
		method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({
			toolCallId: "approval", toolName: "fixture", cwd: f.worker.dir,
			command: "fixture", reasons: ["fixture"], arguments: {},
		}),
	}, () => new Promise(resolve => { complete = resolve; })), true);
	const requestId = f.worker.listApprovals()[0]!.requestId;
	const deciding = f.worker.decideApproval(requestId, "deny", "fixture");
	f.inject({ type: "auto_retry_start", attempt: 1 });
	assert.equal(f.worker.getSnapshot().status, "waiting_approval");
	complete(true);
	await deciding;
});

test("loading a new MCP observer module does not wrap native spawn again", async () => {
	const jiti = createJiti(import.meta.url);
	const specifier = "../../mpep/christina-mode/worker/release/mcp.ts";
	type ObserverModule = typeof import("../../mpep/christina-mode/worker/release/mcp.ts");
	const first = await jiti.import<ObserverModule>(specifier);
	first.installMcpOwnership(process.cwd());
	const installed = ChildProcess.prototype as ChildProcess & { spawn: unknown };
	const wrapper = installed.spawn;

	// Reload just the observer while retaining the existing dependency graph.
	// jiti drops URL queries, and a new wrapper object alone proves nothing.
	const filename = jiti.resolve(specifier);
	const previousModule = jiti.cache[filename];
	assert.ok(previousModule);
	delete jiti.cache[filename];
	try {
		const second = await jiti.import<ObserverModule>(specifier);
		assert.notEqual(first, second);
		assert.notEqual(first.installMcpOwnership, second.installMcpOwnership);
		assert.equal(second.installMcpOwnership(process.cwd())(process.pid), false);
		assert.equal(installed.spawn, wrapper);
	} finally {
		jiti.cache[filename] = previousModule;
	}
});
