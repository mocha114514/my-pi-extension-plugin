import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionContext, type ExtensionFactory, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { decodeWorkerTaskBoundary, registerWorkerTaskBoundaries } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";
import forewarn, { PENDING_SLOT } from "../../mpep/compact-forewarn/index.ts";
import {
	COMPACTION_REQUEST, compactionIdentity, hasPendingCompaction, publishCompaction, type CompactionSignal,
} from "../../mpep/shared/compaction-request.ts";
import { installSubagentNotices } from "../../mpep/subagent/delivery/notices.ts";
import { assistant } from "../shared/compaction-fixture.ts";

// Both runners can be inside the same tool simultaneously. Use real Pi dispatch,
// including the interval between tool_execution_start and the actual execution.
async function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "forewarn-owner-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	await runtime.setRuntimeApiKey("openai", "offline-only");
	const bus = createEventBus();
	const signals: CompactionSignal[] = [];
	bus.on(COMPACTION_REQUEST, event => { signals.push(event as CompactionSignal); });
	const errors: string[] = [];
	const cleanup: Array<() => void> = [];
	t.after(async () => {
		for (const dispose of cleanup) dispose();
		await runtime.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
		assert.deepEqual(errors, []);
	});
	const make = async (
		worker: boolean, manager = SessionManager.inMemory(cwd, { id: "same" }), foreground?: ExtensionFactory,
	) => {
		if (foreground) manager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
		if (!manager.getLeafId()) manager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
		const before = Promise.withResolvers<void>();
		const execute = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		const phases: string[] = [];
		let context: ExtensionContext;
		let notices: ReturnType<typeof installSubagentNotices>;
		let cuts = 0, turns = 0;
		const loader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager, eventBus: bus, noExtensions: true, noContextFiles: true,
			noSkills: true, noPromptTemplates: true, noThemes: true,
			extensionFactories: [...(foreground ? [foreground] : []), pi => {
				pi.on("session_start", (_, ctx) => { context = ctx; });
				notices = installSubagentNotices(pi, () => context);
				pi.on("tool_call", async () => { before.resolve(); await execute.promise; });
				pi.on("tool_execution_end", async () => { accepted.resolve(); await settle.promise; });
				pi.on("session_before_compact", ({ preparation }) => {
					cuts++;
					const { firstKeptEntryId, tokensBefore } = preparation;
					return { compaction: { summary: "offline", firstKeptEntryId, tokensBefore } };
				});
			}, ...(worker ? [registerWorkerTaskBoundaries] : []), forewarn],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
			modelRuntime: runtime, model: getModel("openai", "gpt-4o"), noTools: "builtin",
		});
		cleanup.push(() => { notices.clear(); session.dispose(); });
		const bind = () => session.bindExtensions({
			mode: foreground ? "tui" : "rpc", onError: error => errors.push(error.error),
			uiContext: { setWidget() {}, notify(message: string) {
				const event = decodeWorkerTaskBoundary(message);
				if (event?.kind === "compaction") phases.push(event.phase);
			} } as unknown as ExtensionUIContext,
		});
		await bind();
		session.agent.streamFunction = model => {
			const stream = createAssistantMessageEventStream();
			const first = ++turns === 1;
			const reason = first ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message: {
				...assistant(reason), api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: first ? [{ type: "toolCall", id: "same-call", name: "request_compaction", arguments: {} }]
					: [{ type: "text", text: "done" }],
			} });
			stream.end();
			return stream;
		};
		return {
			session, manager, bind, phases, before, execute, accepted, settle,
			notice: () => notices.queue("synthetic"), counts: () => [turns, cuts],
			pending: () => hasPendingCompaction(context),
		};
	};
	return { make, signals, cwd };
}

for (const shared of [false, true]) {
	test(`C12: a busy peer cannot claim a namesake's request (shared manager=${shared})`, { timeout: 10_000 }, async t => {
		const { make, signals } = await fixture(t);
		const b = await make(true);
		const a = await make(false, shared ? b.manager : undefined);
		const peer = b.session.prompt("B");
		await b.before.promise;
		const run = a.session.prompt("A");
		a.execute.resolve();
		await a.accepted.promise;
		const claims = b.phases.slice();
		await b.bind();
		const stillPending = [a.pending(), b.pending(), Reflect.get(globalThis, PENDING_SLOT)];
		a.settle.resolve();
		await run;
		await tick();
		await a.session.waitForIdle();
		b.execute.resolve();
		b.settle.resolve();
		await peer;
		await tick();
		await b.session.waitForIdle();
		assert.deepEqual(claims, []);
		assert.deepEqual(stillPending, [true, false, true]);
		assert.deepEqual(a.counts(), [2, 1]);
		assert.deepEqual(b.phases, ["accepted", "resume"]);
		assert.deepEqual(b.counts(), [2, 1]);
		assert.deepEqual(signals.map(s => s.kind), ["accepted", "resume", "accepted", "resume"]);
		assert.equal(signals[0].request, signals[1].request);
		assert.notEqual(signals[0].request, signals[2].request);
		assert.equal(Reflect.get(globalThis, PENDING_SLOT), false);
	});
}

test("C12: a peer abort cannot unmute our queued request on a shared manager and bus", { timeout: 10_000 }, async t => {
	const { make, signals } = await fixture(t);
	const a = await make(false);
	const b = await make(false, a.manager);
	const run = a.session.prompt("A");
	await a.before.promise;
	const peer = b.session.prompt("B");
	b.execute.resolve();
	await b.accepted.promise;
	a.execute.resolve();
	await a.accepted.promise;
	const abort = b.session.abort();
	b.settle.resolve();
	await Promise.all([peer, abort]);
	a.notice();
	const steered = a.session.agent.hasQueuedMessages();
	a.settle.resolve();
	await run;
	await tick();
	await a.session.waitForIdle();
	assert.deepEqual(signals.map(s => s.kind), ["accepted", "accepted", "cancelled", "resume"]);
	assert.equal(signals[0].request, signals[2].request);
	assert.equal(signals[1].request, signals[3].request);
	assert.equal(steered, false);
	assert.deepEqual(a.counts(), [2, 1]);
	assert.deepEqual(b.counts(), [1, 0]);
});

test("C12: the foreground stays passive for its own request and wakes during a peer request", { timeout: 15_000 }, async t => {
	const { make, cwd } = await fixture(t);
	const previous = process.cwd();
	const previousWorker = process.env.MPEP_CHRISTINA_WORKER;
	delete process.env.MPEP_CHRISTINA_WORKER;
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		t.mock.method(childProcess, method, () => { throw new Error(`Unexpected ${method}`); });
	}
	syncBuiltinESMExports();
	process.chdir(cwd);
	try {
		const { default: foreground } = await import("../../mpep/christina-mode/index.ts");
		const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
		const { buildRosterReadyEvent } = await import("../../mpep/christina-mode/protocol.ts");
		const a = await make(false, undefined, foreground);
		const b = await make(false, a.manager);
		const shared = getSharedLifecycle();
		const fleet = shared.fleet;
		assert.ok(fleet);
		// No worker is created: feed the foreground a synthetic roster event.
		const sent = t.mock.method(a.session, "sendCustomMessage");
		const ring = async () => {
			const index = sent.mock.callCount();
			fleet.hold([buildRosterReadyEvent(["offline"])]);
			fleet.commitBinding();
			await t.waitFor(() => assert.ok(sent.mock.callCount() > index));
			return sent.mock.calls[index].arguments[1]?.triggerTurn;
		};
		try {
			const main = a.session.prompt("A");
			a.execute.resolve();
			await a.accepted.promise;
			await b.bind();
			assert.equal(await ring(), false);
			a.settle.resolve();
			await main;
			await tick();
			await a.session.waitForIdle();
			assert.deepEqual(a.counts(), [2, 1]);

			const peer = b.session.prompt("B");
			b.execute.resolve();
			await b.accepted.promise;
			assert.equal(await ring(), true);
			await a.session.waitForIdle();
			assert.deepEqual(a.counts(), [3, 1]);
			b.settle.resolve();
			await peer;
			await tick();
			await b.session.waitForIdle();
		} finally {
			a.settle.resolve();
			b.settle.resolve();
			await a.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			await Promise.all(shared.retiringFleets.values());
		}
	} finally {
		process.chdir(previous);
		if (previousWorker !== undefined) process.env.MPEP_CHRISTINA_WORKER = previousWorker;
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

for (const change of ["reload", "dispose", "same-id replacement"] as const) {
	test(`J05: late compaction callback after ${change} cannot resume`, { timeout: 10_000 }, async t => {
		const { make, signals } = await fixture(t);
		const a = await make(true);
		// Pause only the result. Pi still owns ctx.compact and both callbacks.
		const late = Promise.withResolvers<Awaited<ReturnType<typeof a.session.compact>>>();
		const compact = t.mock.method(a.session, "compact", () => late.promise);
		a.execute.resolve();
		a.settle.resolve();
		await a.session.prompt("A");
		assert.equal(compact.mock.callCount(), 1);
		assert.equal(a.pending(), true);
		const original = a.session.extensionRunner;
		if (change === "reload") {
			await a.session.reload();
			assert.notEqual(a.session.extensionRunner, original);
		} else if (change === "dispose") {
			a.session.dispose();
		} else {
			a.manager.newSession({ id: a.manager.getSessionId() });
		}
		if (change === "dispose") late.reject(new Error("offline cancellation"));
		else late.resolve({ summary: "late", firstKeptEntryId: "old", tokensBefore: 10 });
		await tick();
		assert.deepEqual(a.counts(), [1, 0]);
		assert.equal(Reflect.get(globalThis, PENDING_SLOT), false);
		// Direct SDK disposal invalidates the bus without a shutdown event.
		assert.deepEqual(a.phases, change === "dispose" ? ["accepted"] : ["accepted", "aborted"]);
		assert.deepEqual(signals.map(s => s.kind), change === "dispose" ? ["accepted"] : ["accepted", "cancelled"]);
	});
}

test("C12: repeated cleanup from a retired request cannot unpublish its successor", async t => {
	const { make } = await fixture(t);
	const a = await make(false);
	const ctx = a.session.extensionRunner.createContext();
	const retire = publishCompaction(compactionIdentity(ctx));
	const release = publishCompaction(compactionIdentity(ctx));
	try {
		retire();
		retire();
		assert.equal(a.pending(), true);
	} finally {
		release();
	}
	assert.equal(a.pending(), false);
	assert.equal(Reflect.get(globalThis, PENDING_SLOT), false);
});

for (const change of ["abort", "same-id replacement", "tree"] as const) {
	test(`J05: ${change} revokes the original authorization`, { timeout: 10_000 }, async t => {
		const { make, signals } = await fixture(t);
		const a = await make(true);
		const run = a.session.prompt("A");
		a.execute.resolve();
		await a.accepted.promise;
		if (change === "abort") a.session.agent.abort(); // Unlike session.abort(), this need not mark agent_settled.
		if (change === "same-id replacement") a.manager.newSession({ id: a.manager.getSessionId() });
		if (change === "tree") await a.session.extensionRunner.emit({
			type: "session_tree", oldLeafId: a.manager.getLeafId(), newLeafId: a.manager.getLeafId(),
		});
		if (change !== "abort") await a.bind();
		a.settle.resolve();
		await run;
		await tick();
		await a.session.waitForIdle();
		assert.deepEqual(a.counts(), [1, 0]);
		assert.deepEqual(a.phases, ["accepted", "aborted"]);
		assert.deepEqual(signals.map(s => s.kind), ["accepted", "cancelled"]);
	});
}
