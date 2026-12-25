import assert from "node:assert/strict";
import { queryRunRef } from "./helpers/run-ref.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DefaultPackageManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RpcSessionMismatchError, RpcSubprocess, RpcTransportError } from "../../mpep/subagent/rpc/client.ts";
import { UnconfirmedPreflightStop } from "../../mpep/subagent/preflight/run.ts";
import extension from "../../mpep/subagent/index.ts";
import { stampStartupDirectory } from "../../mpep/subagent/startup/directory.ts";
import { agentsDir, mainSessionKey } from "../../mpep/subagent/storage/paths.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import {
	enqueueRetiredPool, hasProjectedRecoveryReminder, markRecoveryReminderProjected,
	onRetiredLeaseRelease, reportRetiredLeaseRelease, type ReleasedRetiredLease,
} from "../../mpep/subagent/lifecycle/retired-pools.ts";
import { sandbox as reloadSandbox } from "./helpers/lifecycle-runner.ts";

function sandbox(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-subagent-lifecycle-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const shutdowns: (() => Promise<void>)[] = [];
	t.after(async () => {
		try { for (const shutdown of shutdowns.reverse()) await shutdown(); }
		finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	function runner(sessionId = randomUUID()) {
		type Handler = (event: object, context: ExtensionContext) => unknown;
		const handlers = new Map<string, Handler[]>();
		const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
		const context = {
			cwd: root, hasUI: false, isIdle: () => false, isProjectTrusted: () => false,
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => sessionId },
		} as unknown as ExtensionContext;
		extension({
			on(name: string, hook: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), hook]); },
			registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) { tools.set(tool.name, tool); },
			registerCommand() {},
			getActiveTools: () => [...tools.keys()],
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const emit = async (type: string) => { for (const hook of handlers.get(type) ?? []) await hook({ type }, context); };
		shutdowns.push(() => emit("session_shutdown"));
		return {
			start: () => emit("session_start"),
			switchSession: () => { sessionId = randomUUID(); return emit("session_start"); },
			call: (name: string, args: object) => tools.get(name)!.execute("call", args, undefined, undefined, context),
		};
	}
	const open = (id?: ReturnType<typeof randomUUID>) => {
		const result = runner(id);
		fs.writeFileSync(path.join(agentsDir(), "plain.md"), "---\nname: plain\ndescription: local test\n---\nTest.");
		return result;
	};
	return { root, open };
}

/** Inject only the resolver failure: the pool, lease, startup and drop are real. */
function installerFault(t: TestContext, retryStop: () => Promise<void>) {
	const entered = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<void>();
	const failure = new UnconfirmedPreflightStop([], "installer stop unconfirmed", retryStop);
	const resolveSources = DefaultPackageManager.prototype.resolveExtensionSources;
	const resolve = t.mock.method(DefaultPackageManager.prototype, "resolveExtensionSources", async function (
		this: DefaultPackageManager, ...args: Parameters<typeof resolveSources>
	) {
		if (resolve.mock.callCount() === 1) {
			entered.resolve();
			await fail.promise;
			throw failure;
		}
		return resolveSources.apply(this, args);
	});
	return { entered: entered.promise, fail: fail.resolve, resolve };
}

const dispatch = { agent: "plain", name: "test", task: "task" };
const drop = { instance: "plain-test", decision: "drop" };

test("failed concurrent drop clears the startup flag and retains the exact installer for retry and drop", async t => {
	const { root, open } = sandbox(t);
	const runner = open();
	await runner.start();
	const scratch = path.join(root, "installer-scratch");
	fs.writeFileSync(scratch, "cleanup belongs to the original installer");
	const draining = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	let attempts = 0;
	const installer = installerFault(t, async () => {
		if (++attempts === 1) throw new Error("original installer still busy");
		draining.resolve();
		await drained.promise;
		fs.unlinkSync(scratch);
	});
	const add = t.mock.method(InstancePool.prototype, "add");
	const starting = runner.call("subagent", dispatch);
	const rejected = assert.rejects(starting, /installer stop unconfirmed/);
	const [instance] = add.mock.calls[0]!.arguments;
	try {
		await Promise.race([installer.entered, starting]);
		const deleting = runner.call("subagent_decide", { ...drop, runRef: await queryRunRef(runner, drop.instance) });
		const notDeleted = assert.rejects(deleting, /installer stop unconfirmed/);
		installer.fail();
		await Promise.all([rejected, notDeleted]);
		assert.equal(instance.starting, false);
		assert.ok(fs.existsSync(instance.dir));

		const resolvedBeforeRetry = installer.resolve.mock.callCount();
		const runRef = await queryRunRef(runner, drop.instance);
		await assert.rejects(runner.call("subagent", { ...dispatch, runRef }), /original installer still busy/);
		assert.equal(installer.resolve.mock.callCount(), resolvedBeforeRetry, "retry must not authorize another installer");
		assert.equal(add.mock.callCount(), 1);
		const retryDrop = runner.call("subagent_decide", { ...drop, runRef: await queryRunRef(runner, drop.instance) });
		await Promise.race([draining.promise, retryDrop]);
		assert.ok(fs.existsSync(instance.dir));
		assert.ok(fs.existsSync(scratch));
		drained.resolve();
		await retryDrop;
		assert.equal(attempts, 2);
		assert.ok(!fs.existsSync(scratch));
		assert.ok(!fs.existsSync(instance.dir));
	} finally { installer.fail(); drained.resolve(); }
});

test("a same-name retry waits for cleanup before proving its reservation is fresh", async t => {
	const { open } = sandbox(t);
	const runner = open();
	await runner.start();
	let checkout: string;
	const entered = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	const installer = installerFault(t, async () => {
		entered.resolve();
		await drain.promise;
		fs.rmdirSync(checkout);
	});
	const add = t.mock.method(InstancePool.prototype, "add");
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) {
		assert.ok(!fs.existsSync(checkout));
		this.alive = true;
	});
	t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "handled" }));
	const starting = runner.call("subagent", dispatch);
	const rejected = assert.rejects(starting, /installer stop unconfirmed/);
	try {
		await Promise.race([installer.entered, starting]);
		checkout = path.join(add.mock.calls[0]!.arguments[0].dir, `.preflight-${randomUUID()}`);
		fs.mkdirSync(checkout);
		installer.fail();
		await rejected;
		const retry = runner.call("subagent", { ...dispatch, runRef: await queryRunRef(runner, drop.instance) });
		await Promise.race([entered.promise, retry]);
		assert.equal(start.mock.callCount(), 0);
		drain.resolve();
		await retry;
		assert.equal(add.mock.callCount(), 1);
		assert.equal(start.mock.callCount(), 1);
		await runner.call("subagent_decide", { ...drop, runRef: await queryRunRef(runner, drop.instance) });
		await add.mock.calls[0]!.arguments[0].runPromise;
	} finally { installer.fail(); drain.resolve(); }
});

test("a session switch fences startup until its installer is handed to the retired pool", async t => {
	const { root, open } = sandbox(t);
	const id = randomUUID();
	const original = open(id);
	await original.start();
	const add = t.mock.method(InstancePool.prototype, "add");
	const reap = t.mock.method(InstancePool.prototype, "reapInBackground");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const scratch = path.join(root, "unconfirmed-scratch");
	fs.writeFileSync(scratch, "pending");
	let attempts = 0;
	const installer = installerFault(t, async () => {
		if (++attempts === 1) throw new Error("cleanup must retry after reload");
		fs.unlinkSync(scratch);
	});
	const dispatching = original.call("subagent", dispatch);
	const rejected = assert.rejects(dispatching, /installer stop unconfirmed/);
	try {
		await Promise.race([installer.entered, dispatching]);
		await original.switchSession();
		const next = open(id);
		await next.start();
		const [instance] = add.mock.calls[0]!.arguments;
		const tick = async (ms: number) => {
			t.mock.timers.tick(ms);
			return await reap.mock.calls.at(-1)!.result;
		};
		assert.equal(await tick(0), false);
		assert.equal(attempts, 0);
		await assert.rejects(next.call("subagent_decide", drop), /read-only: the lease belongs to/);

		installer.fail();
		await rejected;
		assert.equal(await tick(5_000), false);
		assert.equal(attempts, 1);
		assert.ok(fs.existsSync(scratch));
		assert.ok(fs.existsSync(instance.dir));
		await assert.rejects(next.call("subagent_decide", drop), /read-only: the lease belongs to/);

		assert.equal(await tick(5_000), true);
		assert.equal(attempts, 2);
		assert.ok(!fs.existsSync(scratch));
		await next.call("subagent_decide", { ...drop, runRef: await queryRunRef(next, drop.instance) });
		assert.ok(!fs.existsSync(instance.dir));
	} finally { installer.fail(); }
});

/** Exercise the real tool and lease with a resident whose only I/O is mocked. */
async function residentFixture(t: TestContext) {
	const { root, open } = sandbox(t);
	const runner = open();
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	await runner.start();
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const sessionId = randomUUID();
	const instance: Instance = {
		meta: { id: drop.instance, agent: "plain", task: "original", cwd: root, sessionId,
			dispatchId: randomUUID(), status: "running", runStartedAt: 2, createdAt: 1, updatedAt: 2 },
		dir: pool.directoryFor(drop.instance), displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	pool.add(instance);
	const history = path.join(instance.dir, `2026-11-24T00-00-00_${sessionId}.jsonl`);
	fs.writeFileSync(history, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root,
		timestamp: "2026-11-24T00:00:00.000Z" }) + "\n");
	const client = new RpcSubprocess(root, [], undefined, undefined, { id: sessionId });
	pool.attachClient(instance, client);
	client.alive = true;
	return { runner, pool, instance, client, history };
}

test("a warm probe cannot authorize a replacement cwd or consume the keep receipt", async t => {
	const { root, open } = sandbox(t);
	const runner = open();
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk", () => []);
	await runner.start();
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const cwd = path.join(root, "project");
	const original = cwd + "-original";
	fs.mkdirSync(cwd);
	const startupDirectory = stampStartupDirectory(fs.statSync(cwd, { bigint: true }));
	assert.ok(startupDirectory);
	const sessionId = randomUUID();
	const instance: Instance = {
		meta: { id: drop.instance, agent: "plain", cwd, startupDirectory, sessionId, dispatchId: randomUUID(),
			task: "previous", status: "kept", unread: false, createdAt: 1, updatedAt: 2 },
		dir: pool.directoryFor(drop.instance), displayItems: [], usage: emptyUsage(), finalOutput: "previous result",
	};
	fs.mkdirSync(instance.dir, { recursive: true });
	const body = path.join(instance.dir, "result.md");
	fs.writeFileSync(body, instance.finalOutput);
	const before = instance.meta;
	const meta = path.join(instance.dir, "meta.json");
	const saved = JSON.stringify(before);
	fs.writeFileSync(meta, saved);
	// A locally handled command can have an assigned path and a confirmed empty
	// keep. Simulate election and the receipt without starting native helpers.
	const history = path.join(instance.dir, `fixture_${sessionId}.jsonl`);
	const receipt = { meta: before, freezeEmpty: true, historyPin: { startupCwd: cwd, startupDirectory } };
	const lease = { assertDirectory() {}, recordWriterStopped() {}, release() {} };
	Object.assign(pool, {
		instances: new Map([[drop.instance, instance]]),
		leases: new Map([[instance, lease]]),
		completedKeeps: new WeakMap([[instance, receipt]]),
	});
	const client = new RpcSubprocess(cwd, []);
	pool.attachClient(instance, client);
	client.alive = true;
	// Even a regression must stop before commitDispatch can invoke native storage helpers.
	const checkSource = pool.assertWarmResumeSource.bind(pool);
	const guard = t.mock.method(pool, "assertWarmResumeSource", (...args: Parameters<typeof checkSource>) => {
		checkSource(...args);
		throw new Error("Unexpected authorization of a replacement cwd.");
	});
	t.mock.method(client, "verifySession", async () => {
		fs.renameSync(cwd, original);
		fs.mkdirSync(cwd);
		return history;
	});
	await assert.rejects(runner.call("subagent", { instance: drop.instance, runRef: await queryRunRef(runner, drop.instance), task: "next" }), /working directory was replaced/);
	assert.equal(guard.mock.callCount(), 1);
	guard.mock.restore();
	assert.equal(instance.meta, before);
	assert.equal(client.alive, true);
	assert.equal(fs.readFileSync(meta, "utf8"), saved);
	assert.equal(fs.readFileSync(body, "utf8"), "previous result");
	fs.rmdirSync(cwd);
	fs.renameSync(original, cwd);
	pool.assertWarmResumeSource(instance, history, client);
	pool.retire();
	assert.equal(await pool.reapInBackground(), true);
});

test("busy warm probes cannot commit over the previous mailbox", async t => {
	const { runner, pool, instance, client, history } = await residentFixture(t);
	pool.saveMeta(instance, { ...instance.meta, status: "awaiting_decision" });
	instance.finalOutput = "previous result";
	const body = path.join(instance.dir, "result.md");
	fs.writeFileSync(body, instance.finalOutput);
	pool.keep(instance);
	const before = fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8");
	const wire = client as unknown as { sendWithTimeout(): Promise<unknown> };
	const probe = t.mock.method(wire, "sendWithTimeout");
	const prompt = t.mock.method(client, "prompt");
	for (const busy of [{ isStreaming: true }, { isCompacting: true }, { pendingMessageCount: 1 }]) {
		probe.mock.mockImplementationOnce(async () => ({ sessionId: instance.meta.sessionId, sessionFile: history,
			isStreaming: false, isCompacting: false, pendingMessageCount: 0, ...busy }));
		await assert.rejects(runner.call("subagent", { instance: drop.instance, runRef: await queryRunRef(runner, drop.instance), task: "next" }), /still busy/);
		assert.equal(fs.readFileSync(body, "utf8"), "previous result");
		assert.equal(fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8"), before);
	}
	assert.equal(probe.mock.callCount(), 3);
	assert.equal(prompt.mock.callCount(), 0);
	assert.equal(client.alive, true);
});

for (const mode of ["custom", "followUp", "invalid receipt", "timeout"] as const) {
	test(`abort clears the original queues before joining the poller: ${mode}`, async t => {
		const { runner, instance, client, history } = await residentFixture(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const stopped = Promise.withResolvers<void>();
		instance.runPromise = stopped.promise;
		client.onExit(() => stopped.resolve());
		const previous = fs.readFileSync(history, "utf8");
		const calls: string[] = [];
		const queue = [mode];
		const entered = Promise.withResolvers<void>();
		const abortReply = Promise.withResolvers<void>();
		t.mock.method(client, "send", async (command: Record<string, unknown>) => {
			calls.push(String(command.type));
			if (command.type === "abort") return abortReply.promise;
			entered.resolve();
			if (mode === "timeout") return stopped.promise;
			if (mode === "invalid receipt") return {};
			queue.length = 0;
			stopped.resolve();
			// Custom steers are cleared too, despite not appearing in the receipt.
			return { steering: [], followUp: mode === "followUp" ? ["old"] : [] };
		});
		const runRef = await queryRunRef(runner, drop.instance);
		const abort = runner.call("subagent_abort", { instance: drop.instance, runRef });
		// Spend ten seconds on abort itself; clear_queue must not restart the deadline.
		if (mode === "timeout") t.mock.timers.tick(10_000);
		abortReply.resolve();
		await entered.promise;
		assert.deepEqual(calls, ["abort", "clear_queue"]);
		if (mode === "timeout") t.mock.timers.tick(5_000);
		const result = await abort;
		const reusable = mode === "custom" || mode === "followUp";
		assert.equal(client.alive, reusable);
		assert.equal(instance.client, reusable ? client : undefined);
		assert.equal(result.details.killed === true, !reusable);
		if (reusable) assert.deepEqual(queue, []);
		assert.equal(instance.meta.resultSuppressed, true);
		assert.equal(fs.readFileSync(history, "utf8"), previous);
	});
}

test("transient warm probe keeps the writer; a proven mismatch forces a confirmed stop before cold continue", async t => {
	const { root, open } = sandbox(t);
	const runner = open();
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	await runner.start();
	const pool = recover.mock.calls[0]!.this as InstancePool;
	const instance: Instance = {
		meta: { id: drop.instance, agent: "plain", task: "prior task", cwd: root, sessionId: randomUUID(),
			status: "recovered", createdAt: 1, updatedAt: 1 },
		dir: pool.directoryFor(drop.instance), displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	pool.add(instance);
	const resident = new RpcSubprocess(root, []);
	pool.attachClient(instance, resident);
	resident.alive = true;
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) { this.alive = true; });
	const prompt = t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "handled" }));
	const history = path.join(instance.dir, `2026-11-24T00-00-00_${instance.meta.sessionId}.jsonl`);
	fs.writeFileSync(history, JSON.stringify({ type: "session", version: 3, id: instance.meta.sessionId, cwd: root,
		timestamp: "2026-11-24T00:00:00.000Z" }) + "\n");
	const runRef = await queryRunRef(runner, drop.instance);
	await runner.call("subagent_check", { instance: drop.instance, runRef });
	await runner.call("subagent_decide", { instance: drop.instance, runRef, decision: "keep" });

	const previous = fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8");
	const continuation = { instance: drop.instance, runRef, task: "follow-up" };
	let mismatch = false;
	const verify = t.mock.method(RpcSubprocess.prototype, "verifySession", async () => {
		if (mismatch) throw new RpcSessionMismatchError("sessionId", instance.meta.sessionId, "different");
		throw new RpcTransportError("transient state timeout");
	});
	const stopAndConfirm = RpcSubprocess.prototype.stopAndConfirm;
	let failStop = true;
	const stop = t.mock.method(RpcSubprocess.prototype, "stopAndConfirm", async function (this: RpcSubprocess) {
		if (this === resident && failStop) {
			failStop = false;
			throw new Error("stop unconfirmed");
		}
		return stopAndConfirm.call(this);
	});
	await assert.rejects(runner.call("subagent", continuation), /transient state timeout/);
	assert.equal(stop.mock.callCount(), 0);
	assert.equal(instance.client, resident);
	assert.equal(resident.alive, true);

	mismatch = true;
	continuation.runRef = await queryRunRef(runner, drop.instance);
	await assert.rejects(runner.call("subagent", continuation), (error: AggregateError) => {
		assert.ok(error.errors[0] instanceof RpcSessionMismatchError);
		return /stop unconfirmed/.test(error.message);
	});
	assert.equal(start.mock.callCount(), 0);
	assert.equal(prompt.mock.callCount(), 0);
	assert.equal(fs.readFileSync(path.join(instance.dir, "meta.json"), "utf8"), previous);

	continuation.runRef = await queryRunRef(runner, drop.instance);
	await runner.call("subagent", continuation);
	assert.equal(stop.mock.callCount(), 2);
	assert.equal(resident.alive, false);
	assert.equal(verify.mock.callCount(), 2, "the suspect writer must not be probed again");
	assert.equal(start.mock.callCount(), 1);
	assert.equal(prompt.mock.callCount(), 1);
	assert.notEqual(instance.client, resident);
	await runner.call("subagent_decide", { ...drop, runRef: await queryRunRef(runner, drop.instance) });
	await instance.runPromise;
});

test("recovery reminders survive omitted length attempts and recheck each mailbox before retry", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { root, runner } = reloadSandbox(t);
	const mailbox = (id: string): Instance => ({
		meta: {
			id, agent: "plain", sessionId: randomUUID(), dispatchId: randomUUID(), task: "fixture",
			status: "recovered", unread: true, createdAt: 1, updatedAt: 2,
		},
		dir: root, displayItems: [], finalOutput: "", usage: emptyUsage(),
	});
	const retained = mailbox("still-unread");
	const checked = mailbox("checked-during-compaction");
	t.mock.method(InstancePool.prototype, "recoverFromDisk", () => [retained, checked]);
	t.mock.method(InstancePool.prototype, "retryDiscoveryForContext", () => {});
	t.mock.method(InstancePool.prototype, "ownershipState", () => "owned");

	for (const mode of ["retry", "failed", "no preparation", "unrelated edit"]) {
		checked.meta.unread = true;
		const run = runner();
		const session = mainSessionKey(undefined, root, run.id);
		const projected = (item: Instance) => hasProjectedRecoveryReminder(session, item.meta.sessionId, item.meta.dispatchId!);
		const context = async () => (await run.emit("context", { messages: [] }))?.messages?.at(-1)?.content ?? "";
		// The manager exposes only synthetic entries for this run. The final
		// edit omits a tool result; the preceding one identifies the assistant.
		let omitted = false;
		Object.assign(run.context.sessionManager, {
			getLeafId: () => "cut",
			getLeafEntry: () => omitted ? {
				type: "context_edit", id: "tail", targetId: "tool", replacement: null, parentId: "edit",
			} : { id: "cut" },
			getEntry: (id: string) => id === "edit" ? {
				type: "context_edit", id, targetId: mode === "unrelated edit" ? "other" : "cut",
				replacement: null, parentId: "cut",
			} : { id },
		});
		await run.emit("session_start");
		const first = await context();
		assert.match(first, /still-unread/);
		assert.match(first, /checked-during-compaction/);
		await run.emit("message_end", { message: { role: "assistant", stopReason: "length" } });
		await run.emit("turn_end", { messageEntryId: "cut", context: { pendingMessages: [] } });
		await run.emit("agent_end");
		assert.equal(projected(retained), false);
		omitted = true;
		checked.meta.unread = false;
		if (mode === "retry" || mode === "failed") {
			await run.emit("session_before_compact", { reason: "overflow", willRetry: true });
			await run.emit(mode === "retry" ? "session_compact" : "session_compact_failed", {
				reason: "overflow", willRetry: mode === "retry", aborted: false,
			});
		}
		if (mode !== "retry") {
			await run.emit("agent_before_settle", { context: { pendingMessages: [] } });
			await run.emit("agent_settled", { aborted: false });
		}
		await run.emit("agent_start");
		const next = await context();
		if (mode === "unrelated edit") {
			assert.equal(next, "");
		} else {
			assert.equal(projected(retained), false);
			assert.match(next, /still-unread/);
			assert.doesNotMatch(next, /checked-during-compaction/);
			await run.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
		}
		assert.equal(projected(retained), true);
		assert.equal(await context(), "");
		assert.deepEqual(run.notices, []);
		await run.shutdown();
	}
});

test("reload keeps the same queue, in-flight reaper and projection until the release reaches the new runner", async t => {
	const { root, runner } = reloadSandbox(t);
	const original = runner();
	await original.emit("session_start");
	const session = mainSessionKey(undefined, root, original.id);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const meta = { id: "instance", agent: "plain", task: "", sessionId: randomUUID(),
		status: "recovered" as const, createdAt: 1, updatedAt: 1 };
	const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
	const host = globalThis as typeof globalThis & { [slot]?: object };
	const running = Promise.withResolvers<void>();
	const stopped = Promise.withResolvers<void>();
	const reaped = Promise.withResolvers<void>();
	let attempts = 0;
	assert.equal(markRecoveryReminderProjected(session, meta.sessionId, "legacy:1"), true);
	enqueueRetiredPool({
		async reapInBackground() {
			attempts++;
			running.resolve();
			await stopped.promise;
			// A repeated report before delivery must not queue a second notification.
			reportRetiredLeaseRelease(session, meta);
			reportRetiredLeaseRelease(session, meta);
			reaped.resolve();
			return true;
		},
		reapBeforeExit() {},
	});
	t.mock.timers.tick(0);
	await running.promise;
	const queue = host[slot];
	assert.ok(queue);
	try {
		await original.shutdown();
		const reloaded = runner(original.id);
		await reloaded.emit("session_start");
		assert.equal(host[slot], queue);
		assert.equal(hasProjectedRecoveryReminder(session, meta.sessionId, "legacy:1"), true);
		assert.equal(markRecoveryReminderProjected(session, meta.sessionId, "legacy:1"), false);

		const delivered: ReleasedRetiredLease[] = [];
		t.after(onRetiredLeaseRelease(session, release => {
			delivered.push(release);
			return "done";
		}));
		stopped.resolve();
		await reaped.promise;
		assert.deepEqual(delivered, [{
			sessionKey: session, instanceId: meta.id, childSessionId: meta.sessionId, mailbox: "legacy:1",
		}]);
		assert.equal(host[slot], queue);
		assert.equal(attempts, 1);
	} finally {
		stopped.resolve();
	}
});
