import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { attachWorkerId } from "../../mpep/christina-mode/protocol.ts";
import { workerDir } from "../../mpep/christina-mode/paths.ts";
import { WORKER_SLOT_FILE } from "../../mpep/christina-mode/roster/worker-name.ts";
import { setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { runForegroundFixture, type WaitForRetirement } from "./helpers/foreground-fixture.ts";

const sdkTimeout = 30_000;

function fixtureUI(notices: string[], widgetOps: string[] = [], failMount = false): ExtensionUIContext {
	return {
		setWidget(_key: string, factory?: unknown) {
			widgetOps.push(factory ? "mount" : "clear");
			if (factory && failMount) throw new Error("fixture UI rejected registry mount");
		},
		notify(message: string) { notices.push(message); },
	} as unknown as ExtensionUIContext;
}

async function withForegroundSdk(t: TestContext, run: (fixture: {
	dir: string;
	sdk: typeof import("@earendil-works/pi-coding-agent");
	shared: ReturnType<typeof import("../../mpep/christina-mode/foreground/lifecycle.ts").getSharedLifecycle>;
	waitForRetirement: WaitForRetirement;
	create: (manager: import("@earendil-works/pi-coding-agent").SessionManager, getFactory: () => ExtensionFactory) =>
		Promise<import("@earendil-works/pi-coding-agent").AgentSession>;
}) => Promise<void>): Promise<void> {
	const deadline = performance.now() + sdkTimeout;
	const sdk = await import("@earendil-works/pi-coding-agent");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	t.signal.throwIfAborted();
	const shared = getSharedLifecycle();
	const dir = mkdtempSync(join(tmpdir(), "christina-foreground-sdk-"));
	const priorDir = process.env.PI_CODING_AGENT_DIR;
	const savedArgv = process.argv;
	const savedOffline = process.env.PI_OFFLINE;
	const savedWorkerRole = process.env.MPEP_CHRISTINA_WORKER;
	const restoreEntry = setChristinaPiEntryForTest(fileURLToPath(new URL("./fixtures/rpc-worker.mjs", import.meta.url)));
	const sessions: import("@earendil-works/pi-coding-agent").AgentSession[] = [];
	await runForegroundFixture(t, deadline, async waitForRetirement => {
		process.env.PI_CODING_AGENT_DIR = dir;
		process.env.PI_OFFLINE = "1";
		delete process.env.MPEP_CHRISTINA_WORKER;
		await run({ dir, sdk, shared, waitForRetirement, async create(sessionManager, getFactory) {
			const loader = new sdk.DefaultResourceLoader({
				cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noPromptTemplates: true,
				noThemes: true, noContextFiles: true, extensionFactories: [pi => getFactory()(pi)],
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const { session } = await sdk.createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager });
			sessions.push(session);
			return session;
		} });
	}, {
		async shutdown() {
			for (const session of sessions) {
				try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
				finally { session.dispose(); }
			}
			return shared;
		},
		restore() {
			restoreEntry();
			process.argv = savedArgv;
			for (const [key, value] of [["PI_CODING_AGENT_DIR", priorDir], ["PI_OFFLINE", savedOffline], ["MPEP_CHRISTINA_WORKER", savedWorkerRole]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		},
		remove() {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		},
	});
}

async function until(check: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await delay(25);
	}
	assert.fail(message);
}

const christinaStateType = "mpep-christina-mode-state";

async function manageWorker(
	session: import("@earendil-works/pi-coding-agent").AgentSession,
	args: { action: "create"; name: string } | { action: "wake"; workerId: string },
): Promise<void> {
	const runner = session.extensionRunner;
	const tool = runner.getToolDefinition("christina_worker");
	assert.ok(tool && session.getActiveToolNames().includes("christina_worker"));
	await tool.execute("foreground-worker", args, undefined, undefined, runner.createToolContext("foreground-worker", undefined));
}

test("the first SDK create after reload persists its name with a legacy-shaped store", { timeout: sdkTimeout }, t =>
	withForegroundSdk(t, async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const manager = sdk.SessionManager.create(dir, dir);
		manager.appendCustomEntry(christinaStateType, { enabled: true });
		const session = await create(manager, () => install);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI([]) });
		const fleet = shared.fleet!;
		const oldRunner = session.extensionRunner;
		const allocateUnnamed = fleet.store.allocate.bind(fleet.store);
		const oldAllocate = t.mock.method(fleet.store, "allocate", () => allocateUnnamed());
		Object.defineProperty(fleet.store, "nameOf", { configurable: true, value: undefined });
		// The predecessor's allocator ignored extra arguments and its roster had no name cache.
		Reflect.set(fleet.roster, "store", { ids: () => fleet.store.ids(), allocate: () => fleet.store.allocate() });
		Reflect.deleteProperty(fleet.roster, "names");
		try {
			await session.reload();
			assert.notEqual(session.extensionRunner, oldRunner);
			assert.equal(shared.fleet, fleet, "the old store and its lease are retained");
			const name = "First after reload";
			await manageWorker(session, { action: "create", name });
			assert.deepEqual(fleet.roster.liveIds(), ["w1"]);
			assert.equal(fleet.roster.row("w1").name, name);
			const slotFile = join(workerDir(fleet.key, "w1", dir), WORKER_SLOT_FILE);
			assert.deepEqual(JSON.parse(readFileSync(slotFile, "utf8")), { name });
			assert.equal(oldAllocate.mock.callCount(), 0);
		} finally {
			Reflect.deleteProperty(fleet.store, "nameOf");
			oldAllocate.mock.restore();
		}
	}));

// One manager and one transcript ID are deliberately reused; the physical file is the only difference.
test("SDK rebinding uses the exact file identity and returns the claim on UI initialization failure", { timeout: sdkTimeout }, t =>
	withForegroundSdk(t, async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const { saveChristinaPreferences } = await import("../../mpep/christina-mode/preferences.ts");
		saveChristinaPreferences({ defaultEnabled: true });
		const fileA = join(dir, "foreground-A.jsonl");
		const fileB = join(dir, "foreground-B.jsonl");
		const id = "same-transcript-id";
		const header = JSON.stringify({ type: "session", version: 3, id, cwd: dir, timestamp: new Date().toISOString() });
		writeFileSync(fileA, `${header}\n`);
		writeFileSync(fileB, `${header}\n${JSON.stringify({ type: "custom", customType: christinaStateType, id: "replacement-state", parentId: null, data: { enabled: false } })}\n`);
		const manager = sdk.SessionManager.open(fileA, dir);
		const sent: string[] = [];
		const session = await create(manager, () => pi => install({
			...pi,
			sendMessage: message => { sent.push(String(message.content)); },
		}));
		const readOwner = () => shared.owner;
		const errors: string[] = [];
		const notices: string[] = [];
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices, [], true), onError: error => errors.push(error.error) });
		assert.match(errors.join("\n"), /fixture UI rejected registry mount/);
		assert.equal(shared.owner, undefined, "a failed SDK hook leaves the foreground claim retryable");
		assert.equal(shared.fleet, undefined);

		// The SDK still has its open SessionManager. A directory at the original
		// file path forces an append failure in the SDK and triggers rollback.
		const originalLeaf = manager.getLeafId();
		rmSync(fileA);
		mkdirSync(fileA);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices) });
		const first = shared.fleet!;
		assert.ok(first);
		assert.ok(session.getActiveToolNames().includes("christina_worker"));
		assert.deepEqual(first.roster.rows(), [], "enabling Christina does not allocate or start a default worker");
		const fallback = shared.sessionStateFallback.get(first.key);
		assert.ok(typeof fallback === "object" && fallback.enabled);
		assert.equal(manager.getLeafId(), originalLeaf, "Pi rolls back the failed append");
		// Queue a completion without constructing a worker. Both files share
		// the same session ID and live manager before the next SDK bind.
		const queue = (summary: string) => {
			first.hold([attachWorkerId("w1", {
				eventType: "worker_finished", elapsedSeconds: 0, hasTextOutput: false, summary, nextActions: [],
			})]);
			first.commitBinding();
		};
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
		try {
			queue("delivered-to-A");
			t.mock.timers.tick(100);
			assert.match(sent.join(""), /delivered-to-A/);
			queue("only-for-A");
			manager.setSessionFile(fileB);
			assert.equal(manager.getSessionId(), id);
			t.mock.timers.tick(100);
			assert.doesNotMatch(sent.join(""), /only-for-A/);
		} finally { t.mock.timers.reset(); }
		const runner = session.extensionRunner;
		assert.deepEqual(await runner.emitContext([]), []);
		const start = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "fixture" }, {
			cwd: dir, appendSystemPrompt: "keep this", selectedTools: [], hiddenTools: [],
			toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [], sections: {}, contextFiles: [], skills: [],
		});
		assert.equal(start.systemPromptOptions.appendSystemPrompt, "keep this");
		assert.deepEqual(start.messages, []);
		await session.bindExtensions({ mode: "tui", uiContext: fixtureUI(notices) });
		assert.equal(readOwner()?.sessionManager, manager);
		assert.notEqual(readOwner()?.storageKey, first.key);
		assert.equal(shared.fleet, undefined, "the other file's explicitly disabled state wins over the old fallback");
		assert.ok(!session.getActiveToolNames().includes("christina_status"));
		assert.equal(shared.sessionStateFallback.has(first.key), false);
	}));

test("SDK rebinding A drains a notice held during a temporary switch to B exactly once", { timeout: sdkTimeout }, t =>
	withForegroundSdk(t, async ({ dir, sdk, shared, create }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const fileA = join(dir, "A.jsonl");
		const fileB = join(dir, "B.jsonl");
		const header = { type: "session", version: 3, id: "shared-id", cwd: dir, timestamp: new Date().toISOString() };
		const state = { type: "custom", customType: christinaStateType, id: "enabled", parentId: null, data: { enabled: true } };
		const transcript = JSON.stringify(header) + "\n" + JSON.stringify(state) + "\n";
		writeFileSync(fileA, transcript);
		writeFileSync(fileB, transcript);
		const manager = sdk.SessionManager.open(fileA, dir);
		const deliveries: (string | undefined)[] = [];
		const session = await create(manager, () => pi => install({
			...pi,
			sendMessage(message) {
				if (String(message.content).includes("held-for-A")) deliveries.push(manager.getSessionFile());
			},
		}));
		const bind = () => session.bindExtensions({ mode: "tui", uiContext: fixtureUI([]) });
		await bind();
		const fleet = shared.fleet;
		assert.ok(fleet);
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
		try {
			fleet.hold([attachWorkerId("w1", {
				eventType: "worker_finished", elapsedSeconds: 0, hasTextOutput: false, summary: "held-for-A", nextActions: [],
			})]);
			fleet.commitBinding();
			manager.setSessionFile(fileB);
			t.mock.timers.tick(100);
			assert.deepEqual(deliveries, []);

			// No new wakeup or lifecycle event should be needed to resume delivery.
			manager.setSessionFile(fileA);
			await bind();
			assert.equal(shared.fleet, fleet);
			t.mock.timers.tick(1);
			assert.deepEqual(deliveries, [fileA]);
			await bind();
			t.mock.timers.tick(100);
			assert.deepEqual(deliveries, [fileA]);
		} finally { t.mock.timers.reset(); }
	}));

test("SDK print rebind preserves the ephemeral archive and retries a rolled-back append", { timeout: sdkTimeout }, t =>
	withForegroundSdk(t, async ({ dir, sdk, shared, create, waitForRetirement }) => {
		const { default: install } = await import("../../mpep/christina-mode/index.ts");
		const { saveChristinaPreferences } = await import("../../mpep/christina-mode/preferences.ts");
		const { mainSessionDir } = await import("../../mpep/christina-mode/paths.ts");
		saveChristinaPreferences({ defaultEnabled: true });
		const manager = sdk.SessionManager.inMemory(dir);
		const session = await create(manager, () => install);
		type SessionEntry = ReturnType<typeof manager.getEntries>[number];
		const failedWrites: SessionEntry[] = [];
		const persist = t.mock.method(manager as unknown as { _persist(entry: SessionEntry): void }, "_persist", (entry: SessionEntry) => {
			if (entry.type !== "custom" || entry.customType !== christinaStateType) return;
			failedWrites.push(entry);
			throw new Error("fixture failed session write");
		});
		const notices: string[] = [];
		const ui = fixtureUI(notices);
		await session.bindExtensions({ mode: "tui", uiContext: ui });
		const first = shared.fleet!;
		const archive = mainSessionDir(first.key);
		assert.deepEqual(first.roster.rows(), []);
		await manageWorker(session, { action: "create", name: "Ephemeral archive" });
		assert.deepEqual(first.roster.liveIds(), ["w1"]);
		const originalId = first.roster.getWorker("w1").getSnapshot().sessionId;
		assert.ok(originalId);
		assert.match(notices.join("\n"), /fixture failed session write/);
		assert.equal(failedWrites.length, 1);
		assert.notEqual(manager.getLeafId(), failedWrites[0].id, "Pi does not retain the unsaved leaf");
		assert.ok(!manager.getEntries().some(entry => entry.id === failedWrites[0].id), "Pi removes the failed entry");
		await session.bindExtensions({ mode: "print" });
		await waitForRetirement(Promise.all(shared.retiringFleets.values()));
		assert.equal(shared.owner, undefined);
		assert.equal(shared.fleet, undefined);
		assert.equal(existsSync(archive), true);
		const fallback = shared.sessionStateFallback.get(first.key);
		assert.ok(typeof fallback === "object" && fallback.enabled);
		persist.mock.restore();
		await session.bindExtensions({ mode: "tui", uiContext: ui });
		const reopened = shared.fleet!;
		assert.equal(reopened?.key, first.key);
		assert.equal(reopened.roster.row("w1").state, "released");
		assert.deepEqual(reopened.roster.liveIds(), [], "returning from print leaves the worker archived");
		await manageWorker(session, { action: "wake", workerId: "w1" });
		assert.equal(reopened.roster.getWorker("w1").getSnapshot().sessionId, originalId);
		const states = manager.getEntries().filter((entry): entry is Extract<SessionEntry, { type: "custom" }> =>
			entry.type === "custom" && entry.customType === christinaStateType,
		);
		assert.deepEqual(states.map(entry => entry.data), [{ enabled: true }]);
		assert.notEqual(states[0].parentId, failedWrites[0].id, "the retry cannot descend from the failed write");
		assert.equal(shared.sessionStateFallback.has(first.key), false, "the successful retry clears the fallback");
		await session.bindExtensions({ mode: "print" });
		await session.reload();
		assert.equal(existsSync(archive), true);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		await waitForRetirement(Promise.all(shared.retiringFleets.values()));
		await until(() => !existsSync(archive), "headless quit must remove the matching ephemeral archive");
	}));
