import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { after, before, mock, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ForegroundOwner } from "../../mpep/christina-mode/foreground/lifecycle.ts";
import type { ChristinaUnreadEvent } from "../../mpep/christina-mode/storage/unread-events.ts";

const environment = process.env;
const root = join(process.cwd(), "vb-test", "round2-christina", randomUUID());
before(() => {
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TMP: root, TEMP: root, SystemRoot: environment.SystemRoot,
	};
	const forbidden = () => assert.fail("Unexpected external I/O");
	mock.method(globalThis, "fetch", forbidden);
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		mock.method(childProcess, method, forbidden);
	}
	syncBuiltinESMExports();
});
after(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	process.env = environment;
});

type Command = { id: string; type: string; message?: string; streamingBehavior?: "steer" | "followUp" };

/** Keep real RPC correlation, worker activity, fleet hooks and retirement. Only
 * the child pipes, ownership probes and storage endpoints are in memory. */
async function fixture(t: TestContext) {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { FleetSession } = await import("../../mpep/christina-mode/foreground/fleet-session.ts");
	const { getSharedLifecycle, retireFleet, releaseForeground } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { WorkerGuardChannel, GUARD_NOTICE } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { ABORT_QUEUE_COMMAND } = await import("../../mpep/christina-mode/worker/task-queue/withdrawal.ts");
	const sessionManager = SessionManager.inMemory(root);
	const sessionId = sessionManager.getSessionId();
	const key = randomUUID();
	const workerId = "w2";
	const owner: ForegroundOwner = { sessionManager, sessionId, storageKey: key, runtime: Symbol() };
	const shared = getSharedLifecycle();
	assert.equal(shared.fleet, undefined);
	const worker = new ChristinaWorkerManager(sessionId, key, root, root, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 90, christinaPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", undefined, true, { onStateChange() {}, onWakeup() {} },
	undefined, undefined, [], undefined, undefined, undefined, workerId);
	const ownership = { slot: true, directory: true };
	const journal = new Map<string, ChristinaUnreadEvent>();
	const attempts: string[] = [];
	const wakes: string[] = [];
	const reports: string[] = [];
	let failPublication = false;
	const fleet: typeof FleetSession.prototype = Object.assign(Object.create(FleetSession.prototype), {
		key, ephemeral: false, retired: false, notices: [], bindingCommitted: true,
		store: { close: () => true },
		roster: {
			managers: () => [worker],
			owns: (id: string, candidate: unknown) => ownership.slot && id === workerId && candidate === worker,
			nameOf: () => "Offline", retire() {},
		},
		binding: { wake: (event: { eventType: string }) => wakes.push(event.eventType), reportUnreadError() {} },
		outputStorage: () => ({
			persist(_id: string, output: { text: string }) {
				reports.push(output.text);
				return { outputId: randomUUID(), totalLength: output.text.length };
			},
		}),
		unreadEvents: {
			preserveUnjournaled: () => false, unreadIdsForRecovery: () => new Map(),
			persist(events: ChristinaUnreadEvent[], committed: () => void) {
				for (const event of events) {
					attempts.push(event.id);
					journal.set(event.id, event);
				}
				if (failPublication) {
					failPublication = false;
					throw new Error("synthetic publication failure");
				}
				committed();
			},
		},
	});
	shared.owner = owner;
	shared.fleet = fleet;
	worker["hooks"].onRunCompletion = fleet["runCompletionHook"](workerId, () => worker);
	worker["hooks"].onWakeup = event => {
		if (fleet["recordUnread"](workerId, worker, event)) fleet["deliverWorkerWake"](workerId, worker, event);
	};
	worker["meta"].sessionId = sessionId;
	worker["writeMeta"] = () => true;
	Object.assign(worker["dirLock"], {
		verifyCurrentOwnership: () => ({ ok: ownership.directory }),
		updateLockWorkerPid: () => true, releaseOwnership: () => true,
	});
	const rpc = new ChristinaRpcClient(root, []);
	const guard = new WorkerGuardChannel(() => true);
	const writes: Command[] = [];
	const inject = (event: object) => rpc["handleData"](JSON.stringify(event) + "\n");
	const notify = (message: string) => inject({ type: "extension_ui_request", method: "notify", id: randomUUID(), message });
	const queue = (steering: string[], followUp: string[]) => inject({ type: "queue_update", steering, followUp });
	const withdrawal = (fields: object) => notify("MPEP_CHRISTINA_WITHDRAW:" + JSON.stringify(fields));
	const bind = (id = sessionId) => withdrawal({ kind: "bind", token: randomUUID(), sessionId: id });
	const reply = (cmd: Command, disposition: string) => inject({
		type: "response", command: cmd.type, id: cmd.id, success: true, data: { disposition },
	});
	let dead = false;
	let withdrawn: string[] = [];
	let deliver: ((command: Command) => void) | undefined;
	const proc = Object.assign(new EventEmitter(), {
		exitCode: null as number | null, signalCode: null,
		stdin: {
			writable: true,
			write(line: string) {
				const cmd = JSON.parse(line) as Command;
				writes.push(cmd);
				if (cmd.type === "prompt" && cmd.streamingBehavior) return deliver?.(cmd);
				if (cmd.type === "prompt") {
					const [helper, token, nonce] = cmd.message!.split(" ");
					assert.equal(helper, `/${ABORT_QUEUE_COMMAND}`);
					queue([], []);
					withdrawal({ kind: "removed", token, nonce, items: withdrawn.map(text => ({ mode: "followUp", text })) });
					return reply(cmd, "handled");
				}
				assert.ok(["abort", "get_state", "get_session_stats"].includes(cmd.type));
				inject({ type: "response", command: cmd.type, id: cmd.id, success: true,
					data: { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 } });
			},
			end() { proc.exitCode = 0; dead = true; proc.emit("exit", 0); },
		},
	});
	Object.assign(rpc, {
		proc, alive: true, writerReleased: true, guardChannel: guard,
		containment: { confirmed: () => dead, stop: async () => { dead = true; } },
	});
	worker["client"] = rpc;
	worker.setApprovalRequired(true);
	worker["activity"].status = "idle";
	worker["detachListeners"].push(
		rpc.onEvent(event => worker["handleRpcEvent"](rpc, event)),
		rpc.onUIRequest((message, respond) => worker["handleUIRequest"](rpc, message, respond)),
		rpc.onExit(code => worker["handleRpcExit"](rpc, code)),
	);
	notify(GUARD_NOTICE + guard.token + ":" + JSON.stringify({ generation: 1, phase: "loading" }));
	bind();
	notify(GUARD_NOTICE + guard.token + ":" + JSON.stringify({ generation: 1, phase: "ready", guard: "registered" }));
	assert.equal(worker.guardAdmission, "registered");
	let retirement: ReturnType<typeof retireFleet> | undefined;
	const quit = async (park = false) => {
		retirement ??= retireFleet(fleet, false, park, owner);
		await retirement.disposal;
		await retirement.stopped;
	};
	t.after(async () => {
		try { await quit(); }
		finally { releaseForeground(owner); }
	});
	const instructions = () => writes.filter(cmd => cmd.type === "prompt" && cmd.streamingBehavior);
	const events = () => [...journal.values()].map(event => JSON.parse(event.message));
	return {
		worker, fleet, rpc, proc, sessionManager, workerId, sessionId, inject, notify, bind, reply, queue, quit,
		instructions, events, journal, attempts, wakes, reports, ownership,
		onPrompt(handler: typeof deliver) { deliver = handler; },
		withdraw(text: string) { withdrawn = [text]; },
		failNextPublication() { failPublication = true; },
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const conflict = "worker_shutdown_conflict";
const secret = "private instruction that must not be journaled";

function oneConflict(f: Fixture) {
	const notices = f.events().filter(event => event.eventType === conflict);
	assert.equal(notices.length, 1);
	const [notice] = notices;
	assert.equal(notice.workerId, f.workerId);
	assert.equal(notice.name, "Offline");
	assert.doesNotMatch(JSON.stringify(notice), /private instruction|failed|succeeded|submitted text hint|nextActions/i);
	assert.ok(!f.wakes.includes(conflict));
	return notice.summary as string;
}

for (const pending of [true, false]) {
	test(`real Pi queue: ${pending ? "remaining follow-up is recorded once" : "delivered reports need no second unread before wake"}`, async t => {
		const f = await fixture(t);
		const ai = await import("@earendil-works/pi-ai");
		const sdk = await import("@earendil-works/pi-coding-agent");
		const { registerWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
		const faux = ai.fauxProvider();
		const modelRuntime = await sdk.ModelRuntime.create({
			credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
			modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false } });
		const resourceLoader = new sdk.DefaultResourceLoader({
			cwd: root, agentDir: root, settingsManager, extensionFactories: [registerWorkerTaskBoundaries],
		});
		const extensions = resourceLoader.getExtensions();
		const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
		assert.deepEqual(inline.errors, []);
		extensions.extensions.push(...inline.extensions);
		const { session } = await sdk.createAgentSession({
			cwd: root, agentDir: root, settingsManager, resourceLoader, modelRuntime,
			sessionManager: f.sessionManager, model: faux.getModel(), noTools: "builtin",
		});
		const pause = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const errors: string[] = [];
		const runs: Promise<void>[] = [];
		try {
			await session.bindExtensions({
				mode: "rpc", uiContext: { notify: f.notify } as ExtensionUIContext,
				onError: error => errors.push(error.error),
			});
			session.subscribe(f.inject);
			let requests = 0;
			session.agent.streamFunction = async (model, _context, options) => {
				requests++;
				entered.resolve();
				await pause.promise;
				const message = ai.fauxAssistantMessage(`report-${requests}`);
				Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
				const stream = ai.createAssistantMessageEventStream();
				if (options?.signal?.aborted) stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } });
				else stream.push({ type: "done", reason: "stop", message });
				stream.end();
				return stream;
			};
			f.onPrompt(cmd => {
				runs.push(session.prompt(cmd.message!, {
					source: "rpc", streamingBehavior: cmd.streamingBehavior,
					preflightResult: disposition => f.reply(cmd, disposition),
				}));
			});
			await f.worker.sendInstruction("first", "prompt");
			await entered.promise;
			await f.worker.sendInstruction(secret, "followUp");
			assert.equal(session.pendingMessageCount, 1);
			if (!pending) {
				pause.resolve();
				await Promise.all(runs);
				assert.equal(session.pendingMessageCount, 0);
				assert.deepEqual(f.reports, ["report-1", "report-2"]);
			}
			const before = [...f.journal.keys()];
			await f.quit();
			if (pending) {
				assert.match(oneConflict(f), /followUp=1/);
				assert.equal(session.pendingMessageCount, 1);
				assert.equal(requests, 1);
			} else {
				assert.deepEqual([...f.journal.keys()], before);
				assert.deepEqual(f.events().map(e => e.eventType), ["worker_finished", "worker_finished"]);
			}
			assert.equal(f.instructions().length, 2);
		} finally {
			const abort = session.abort();
			pause.resolve();
			await Promise.all([abort, ...runs]);
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			await modelRuntime.dispose();
		}
		assert.deepEqual(errors, []);
	});
}

test("overlapping queue and outstanding dispatch yield one private event, not another local reservation", async t => {
	const f = await fixture(t);
	const first = assert.rejects(f.worker.sendInstruction(secret, "steer"), /delivery is unknown/i);
	await tick();
	const waiting = assert.rejects(f.worker.sendInstruction("never submitted", "followUp"), /aborted|restarted|disposed/i);
	await tick();
	assert.equal(f.instructions().length, 1);
	f.queue([secret], [secret]);
	f.failNextPublication();
	await Promise.all([f.quit(), first, waiting]);
	f.fleet.retire(true);
	const summary = oneConflict(f);
	assert.match(summary, /steer=1, followUp=1/);
	assert.match(summary, /acknowledgement is missing/);
	assert.doesNotMatch(summary, /never submitted|[a-f0-9]{10}/);
	assert.equal(f.instructions().length, 1);
	assert.equal(f.attempts.length, 2);
	assert.equal(new Set(f.attempts).size, 1, "retry must reuse the original unread ID");
});

for (const result of ["outstanding", "started", "queued then taken", "rejected", "rebound"] as const) {
	test(`a detached send at shutdown: ${result}`, async t => {
		const f = await fixture(t);
		const cancel = new AbortController();
		const sending = assert.rejects(f.worker.sendInstruction(secret, "followUp", cancel.signal), /delivery is unknown/i);
		await tick();
		const [cmd] = f.instructions();
		assert.ok(cmd);
		cancel.abort();
		await sending;
		assert.ok(f.rpc.hasUnconfirmedPrompt("instruction"));
		if (result === "rebound") f.bind();
		if (result === "started") f.reply(cmd, "started");
		if (result === "rejected") f.inject({ type: "response", id: cmd.id, command: "prompt", success: false, error: "refused" });
		if (result === "queued then taken") {
			f.queue([], [secret]);
			f.reply(cmd, "queued");
			f.queue([], []);
			f.inject({ type: "message_start", message: { role: "user", content: secret } });
		}
		await f.quit();
		if (result === "outstanding") assert.match(oneConflict(f), /execution is unknown/);
		else assert.deepEqual(f.events().map(event => event.eventType), result === "rejected" ? ["worker_late_prompt_rejection"] : []);
		assert.equal(f.instructions().length, 1);
	});
}

test("a previous task's stored completion cannot settle a concurrent unacknowledged dispatch", async t => {
	const f = await fixture(t);
	const sending = assert.rejects(f.worker.sendInstruction(secret, "prompt"), /delivery is unknown/i);
	await tick();
	const wake = f.worker["hooks"].onRunCompletion!({
		eventType: "worker_finished", summary: "earlier", hasTextOutput: false, elapsedSeconds: 2, nextActions: [],
	});
	assert.ok(wake);
	assert.equal(f.journal.size, 1);
	await Promise.all([f.quit(), sending]);
	wake();
	wake();
	assert.deepEqual(f.events().map(event => event.eventType), ["worker_finished", conflict]);
	oneConflict(f);
	assert.deepEqual(f.wakes, []);
});

test("a correlated withdrawal and later empty observation supersede a queued ACK", async t => {
	const f = await fixture(t);
	f.onPrompt(cmd => { f.queue([], [secret]); f.reply(cmd, "queued"); });
	await f.worker.sendInstruction(secret, "followUp");
	f.withdraw(secret);
	let cleared = false;
	await f.worker.control("abort", undefined, result => {
		assert.deepEqual(result.withdrawn, [{ mode: "followUp", text: secret }]);
		cleared = result.queueCleared;
	});
	assert.ok(cleared);
	await f.quit();
	assert.deepEqual(f.events(), []);
});

test("a correlated rejection or pre-write failure is not a missing ACK, even before promise cleanup", async t => {
	const f = await fixture(t);
	f.proc.stdin.writable = false;
	await assert.rejects(f.worker.sendInstruction(secret, "prompt"), /not running/);
	assert.equal(f.instructions().length, 0);
	assert.equal(f.worker.shutdownConflict(), undefined);
	f.proc.stdin.writable = true;
	const sending = assert.rejects(f.worker.sendInstruction(secret, "prompt"), /refused/);
	await tick();
	f.inject({ type: "response", command: "prompt", success: false, id: f.instructions()[0].id, error: "refused" });
	await Promise.all([f.quit(), sending]);
	assert.deepEqual(f.events(), []);
});

for (const change of ["slot", "directory", "same-session binding", "generation", "park", "pipe", "exit"] as const) {
	test(`shutdown evidence never crosses a changed scope: ${change}`, async t => {
		const f = await fixture(t);
		f.queue([secret], []);
		if (change === "slot") f.ownership.slot = false;
		if (change === "directory") f.ownership.directory = false;
		if (change === "same-session binding") f.bind();
		if (change === "generation") f.worker["advanceGeneration"]();
		if (change === "exit") f.proc.exitCode = 0;
		if (change === "exit" || change === "pipe") {
			f.rpc["handleClose"](f.proc.exitCode);
			assert.equal(f.events()[0].processExited, change === "exit");
			assert.equal(f.worker.hasLiveProcess(), true, "a disconnected pipe is not scope drain proof");
		}
		await f.quit(change === "park");
		assert.deepEqual(f.events().map(e => e.eventType), change === "pipe" || change === "exit" ? ["worker_crashed"] : []);
	});
}
