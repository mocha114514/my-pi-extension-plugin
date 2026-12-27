import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename, dirname, join, resolve, sep } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaWakeupBatchEnvelope } from "../../mpep/christina-mode/protocol.ts";
import type { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import { assertReportSdk } from "./helpers/report-sdk.ts";

// Only the storage medium and the roster lease are synthetic. Use the real
// grant, sealed publication, output, unread journal, pointer and Pi appends.
function memoryArchive(t: TestContext, root: string) {
	type Node = { ino: bigint; directory: boolean; bytes: Buffer };
	const paths = new Map<string, Node>();
	const descriptors = new Map<number, Node>();
	let sequence = 0;
	const fault = {
		id: "", proofOnly: false, remaining: 0, failures: 0,
		matches: (_entryId: string) => true,
	};
	const inside = (path: unknown): path is string => typeof path === "string" &&
		(path === root || path.startsWith(root + sep));
	const missing = () => Object.assign(new Error("Missing virtual file"), { code: "ENOENT" });
	function create(path: string, directory = false) {
		assert.ok(inside(path), path);
		const node = { ino: BigInt(++sequence), directory, bytes: Buffer.alloc(0) };
		paths.set(path, node);
		return node;
	}
	function lookup(key: string | number) {
		const node = typeof key === "string" ? paths.get(key) : descriptors.get(key);
		if (!node) throw missing();
		return node;
	}
	function stat(node: Node, options?: { bigint?: boolean }) {
		return {
			dev: 1n, ino: node.ino, birthtimeNs: node.ino, nlink: options?.bigint ? 1n : 1,
			size: options?.bigint ? BigInt(node.bytes.length) : node.bytes.length,
			isDirectory: () => node.directory, isFile: () => !node.directory,
		};
	}
	function append(key: string | number, data: string | Buffer) {
		const node = lookup(key);
		node.bytes = Buffer.concat([node.bytes, Buffer.from(data)]);
	}
	const cache = join(root, "mpep-cache");
	create(root, true);
	create(cache, true);
	create(join(cache, "christina-mode", "christina-mode.md")).bytes = Buffer.from("---\nmax_live_workers: 6\n---\n");
	const read = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (key: string | number | URL, encoding?: BufferEncoding) => {
		if (typeof key !== "number" && !inside(key)) return encoding ? read(key, encoding) : read(key);
		const { bytes } = lookup(key);
		return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
	});
	t.mock.method(fs, "mkdirSync", (path: string) => { if (!paths.has(path)) create(path, true); });
	t.mock.method(fs, "readdirSync", (path: string) => [...paths.keys()].filter(key => dirname(key) === path).map(key => basename(key)));
	t.mock.method(fs, "lstatSync", (path: string, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) => {
		if (!paths.has(path) && options?.throwIfNoEntry === false) return;
		return stat(lookup(path), options);
	});
	t.mock.method(fs, "openSync", (path: string, flags: string | number) => {
		if (flags === "wx") {
			assert.ok(!paths.has(path));
			create(path);
		}
		const fd = ++sequence;
		descriptors.set(fd, lookup(path));
		return fd;
	});
	t.mock.method(fs, "fstatSync", (fd: number, options?: { bigint?: boolean }) => stat(lookup(fd), options));
	t.mock.method(fs, "closeSync", (fd: number) => { assert.ok(descriptors.delete(fd)); });
	t.mock.method(fs, "fsyncSync", (fd: number) => { lookup(fd); });
	t.mock.method(fs, "readSync", (fd: number, target: Buffer, offset: number, length: number, position: number) =>
		lookup(fd).bytes.copy(target, offset, position, position + length));
	t.mock.method(fs, "writeSync", (fd: number, source: Buffer, offset: number, length: number, position: number) => {
		assert.equal(position, lookup(fd).bytes.length);
		append(fd, source.subarray(offset, offset + length));
		return length;
	});
	t.mock.method(fs, "writeFileSync", append);
	t.mock.method(fs, "appendFileSync", append);
	t.mock.method(fs, "unlinkSync", (path: string) => { assert.ok(paths.delete(path)); });
	t.mock.method(fs, "renameSync", (from: string, to: string) => {
		assert.ok(inside(to));
		const next = lookup(from);
		// Fail only replacement of this already-received registration. Even
		// the failing stage remains available to normal atomic-write recovery.
		if (basename(to) === `.report-${fault.id}.json` &&
			paths.get(to)?.bytes.includes('"state":"received"') && next.bytes.includes('"state":"received"') &&
			(!fault.proofOnly || (next.bytes.includes('"delivery":') &&
				fault.matches(JSON.parse(next.bytes.toString("utf8", 65)).delivery.entryId))) && fault.remaining) {
			fault.remaining--;
			fault.failures++;
			throw Object.assign(new Error("Virtual receipt busy"), { code: "EBUSY" });
		}
		paths.set(to, next);
		paths.delete(from);
	});
	syncBuiltinESMExports();
	return {
		fault,
		open(key: string) {
			const archiveDirectory = join(cache, "christina-mode", "sessions", key);
			const workers = join(archiveDirectory, "workers");
			for (const dir of [archiveDirectory, workers, join(workers, "w1")]) create(dir, true);
			return {
				key, archiveDirectory, assertOpen() {}, close: () => true,
				ids: () => ["w1"], nameOf: () => undefined,
			} as unknown as ChristinaRosterStore;
		},
	};
}

async function foreground(t: TestContext) {
	const root = resolve("vb-test", `memory-only-${randomUUID()}`);
	const { env, argv } = process;
	process.env = { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", JITI_FS_CACHE: "false" };
	process.argv = [process.execPath, resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js")];
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		process.env = env;
		process.argv = argv;
	});
	const forbidden = () => assert.fail("Unexpected external I/O");
	t.mock.method(globalThis, "fetch", forbidden);
	t.mock.method(net, "createConnection", forbidden);
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		t.mock.method(childProcess, method, forbidden);
	}
	syncBuiltinESMExports();
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { default: christina } = await import("../../mpep/christina-mode/index.ts");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const { ChristinaRosterStore } = await import("../../mpep/christina-mode/roster/store.ts");
	const { publishReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { compactionIdentity, publishCompaction } = await import("../../mpep/shared/compaction-request.ts");
	assertReportSdk(sdk);
	const memory = memoryArchive(t, root);
	t.mock.method(ChristinaRosterStore, "open", memory.open);
	// Pi's persistent manager flushes and appends only to the map above.
	const manager = sdk.SessionManager.create(root, root);
	manager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});
	const gates: { settle?: () => Promise<void>; model?: () => Promise<void> } = {};
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Offline",
		extensionFactories: [christina, pi => {
			pi.on("agent_settled", async () => { await gates.settle?.(); });
		}],
	});
	resourceLoader.reload = async () => {
		const extensions = await resourceLoader["loadFinalExtensionSet"]([], undefined);
		assert.deepEqual(extensions.errors, []);
		resourceLoader["extensionsResult"] = extensions;
	};
	await resourceLoader.reload();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	const faux = ai.fauxProvider();
	modelRuntime.registerNativeProvider(faux.provider);
	const { session } = await sdk.createAgentSession({
		cwd: root, agentDir: root, resourceLoader, sessionManager: manager, settingsManager,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	const requests: ChristinaWakeupBatchEnvelope[][] = [];
	session.agent.streamFunction = async (model, context, options) => {
		// Count the new input to each real request, not earlier transcript copies.
		const start = context.messages.findLastIndex(message => message.role === "assistant") + 1;
		const batch: ChristinaWakeupBatchEnvelope[] = [];
		for (const message of context.messages.slice(start)) {
			if (message.role !== "user" || typeof message.content === "string") continue;
			for (const part of message.content) {
				if (part.type === "text" && part.text.startsWith("{") && part.text.includes('"wakeup_batch"')) {
					batch.push(JSON.parse(part.text));
				}
			}
		}
		requests.push(batch);
		await gates.model?.();
		const message = ai.fauxAssistantMessage("offline");
		Object.assign(message, { api: model.api, model: model.id, provider: model.provider });
		const stream = ai.createAssistantMessageEventStream();
		if (options?.signal?.aborted) {
			stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted", content: [] } });
		} else stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};
	const errors: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: { setWidget() {}, notify(message: string, level: string) {
			if (level === "error") errors.push(message);
		} } as unknown as ExtensionUIContext,
		onError: error => errors.push(error.error),
	});
	const shared = getSharedLifecycle();
	const fleet = shared.fleet;
	const inbox = fleet?.["reportScope"]?.inbox;
	assert.ok(fleet?.reportDelivery && inbox, errors.join("\n"));
	await session.prompt("initialize");
	assert.equal(manager["flushed"], true);
	assert.equal(requests.length, 1);
	requests.length = 0;
	const reads = t.mock.method(inbox, "recoveryTarget");
	const slot = join(fleet.store.archiveDirectory, "workers", "w1");
	function publish() {
		const grant = inbox!.register({ workerId: "w1", sessionId: "synthetic", instanceId: "original" });
		publishReport(slot, grant, grant.identity, {
			kind: "finished", text: "report", boundary: "settled", elapsedSeconds: 1, completedAt: Date.now(),
		});
		// There is deliberately no terminal frame or foreground receive call.
		return grant.identity.reportId;
	}
	const wait = (ready: () => boolean) => t.waitFor(() => assert.ok(ready(), errors.join("\n")), { timeout: 8000 });
	const drained = () => wait(() => session.isIdle && !inbox.registeredIds().length);
	function failFresh(id: string, remaining: number) {
		const attempts: number[] = [];
		const rechecks: string[] = [];
		Object.assign(memory.fault, { id, proofOnly: true, remaining, failures: 0 });
		memory.fault.matches = entryId => {
			// The same plan can be saved once Pi has indexed the reduced
			// batch. Only an as-yet unindexed entry hits this fault.
			if (manager.getEntry(entryId)) {
				rechecks.push(entryId);
				return false;
			}
			attempts.push(performance.now());
			return true;
		};
		return { attempts, rechecks };
	}
	const reports = () => manager.getEntries().flatMap(entry => entry.type === "custom_message" &&
		entry.customType === "mpep-christina-notice" ? (JSON.parse(String(entry.content)) as ChristinaWakeupBatchEnvelope).events : [])
		.filter(event => event.eventType === "worker_finished");
	function counts() {
		const calls = requests.splice(0);
		const batches = calls.flat();
		return {
			calls: calls.length,
			batches: batches.map(batch => batch.events.length),
			reports: batches.flatMap(batch => batch.events).filter(event => event.eventType === "worker_finished" && event.outputId).length,
		};
	}
	return {
		manager, session, fleet, inbox, gates, requests, publish, reads, wait, drained, reports, counts,
		fault: memory.fault, failFresh, passive: () => publishCompaction(compactionIdentity(shared.owner!.context!)),
		async close() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			await Promise.all(shared.retiringFleets.values());
			await modelRuntime.dispose();
			assert.deepEqual(errors, []);
		},
	};
}

test("foreground report notices / real Pi, memory archive", { timeout: 40000 }, async t => {
	const f = await foreground(t);
	const { session, fleet, inbox, requests, fault } = f;
	const once = { calls: 1, batches: [1], reports: 1 };
	const result = f.counts;
	try {
		await t.test("an idle receipt starts one useful request", async () => {
			const id = f.publish();
			await f.drained();
			assert.deepEqual(result(), once);
			assert.ok(f.reports().at(-1)?.outputId?.endsWith(id));
			assert.equal(fleet.listUnread("w1").length, 1);
		});

		await t.test("an async settled listener spans multiple recovery scans", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			f.gates.settle = async () => { entered.resolve(); await release.promise; };
			const run = session.prompt("hold settlement");
			try {
				await entered.promise;
				assert.ok(session.isIdle && !session.pendingMessageCount);
				assert.equal(requests.splice(0).length, 1);
				const before = f.reads.mock.callCount();
				f.publish();
				await f.wait(() => f.reads.mock.callCount() >= before + 3);
				assert.equal(inbox.registeredIds().length, 1);
				assert.equal(requests.length, 0);
			} finally {
				f.gates.settle = undefined;
				release.resolve();
				await run;
			}
			await f.drained();
			assert.deepEqual(result(), once);
		});

		for (const proofOnly of [false, true]) {
			await t.test(proofOnly ? "pointer-only failure after admission" : "busy receipt replacement before admission", async () => {
				const unread = fleet.listUnread("w1").length;
				const id = f.publish();
				Object.assign(fault, { id, proofOnly, remaining: 3, failures: 0 });
				await f.wait(() => fault.failures === 3 && session.isIdle);
				const target = inbox.recoveryTarget(id);
				assert.ok(target && target.state === "received" && !target.delivery);
				assert.equal(fleet.listUnread("w1").length, unread + 1);
				assert.equal(fleet.getLatestOutput("w1")?.outputId.slice(17), id);
				const during = requests.length;
				await f.drained();
				assert.equal(f.reports().filter(event => event.outputId?.endsWith(id)).length, 1);
				assert.deepEqual({ during, ...result() }, proofOnly
					? { during: 1, calls: 2, batches: [0, 1], reports: 1 }
					: { during: 0, ...once });
			});
		}

		for (const consume of [false, true]) {
			await t.test(consume ? "consumed steer stays retired" : "a genuinely cleared steer recovers", async () => {
				const release = Promise.withResolvers<void>();
				f.gates.model = () => release.promise;
				const run = session.prompt("hold model");
				try {
					await f.wait(() => requests.length === 1);
					requests.length = 0;
					const id = f.publish();
					await f.wait(() => session.agent.hasQueuedMessages());
					const target = inbox.recoveryTarget(id);
					assert.ok(target && !target.delivery);
					if (!consume) {
						// Abort without clearing. The actual custom FIFO is nonempty
						// even though Pi now reports idle and zero pending texts.
						const stopped = session.abort();
						release.resolve();
						await stopped;
						const before = f.reads.mock.callCount();
						await f.wait(() => f.reads.mock.callCount() >= before + 2);
						assert.ok(session.isIdle && !session.pendingMessageCount && session.agent.hasQueuedMessages());
						assert.equal(requests.length, 0);
					}
					session.clearQueue();
					assert.ok(!session.agent.hasQueuedMessages());
					if (consume) fleet.consumeUnread("w1", [target.id]);
				} finally {
					f.gates.model = undefined;
					release.resolve();
					await run;
				}
				await f.drained();
				assert.deepEqual(result(), consume ? { calls: 0, batches: [], reports: 0 } : once);
			});
		}

		await t.test("one busy receipt cannot block a sibling or a legacy notice", async () => {
			const blocked = f.publish();
			const healthy = f.publish();
			Object.assign(fault, { id: blocked, proofOnly: true, remaining: 1, failures: 0 });
			// Join the same normal-notice window without racing the recovery timer.
			const binding = fleet["binding"]!;
			const wake = binding.wake;
			t.mock.method(binding, "wake", (notice: Parameters<typeof wake>[0]) => {
				wake(notice);
				wake({
					eventType: "worker_finished", workerId: "w1", summary: "legacy", elapsedSeconds: 1,
					hasTextOutput: false, nextActions: [],
				});
			}, { times: 1 });
			await f.drained();
			const events = requests[0].flatMap(batch => batch.events);
			assert.deepEqual(result(), { calls: 2, batches: [2, 1], reports: 2 });
			assert.ok(events.some(event => event.eventType === "worker_finished" && event.outputId?.endsWith(healthy)));
			assert.ok(events.some(event => event.summary === "legacy"));
		});

		await t.test("a committed pointer on another branch retries cleanup only", async t => {
			const leaf = f.manager.getLeafId()!;
			const ack = t.mock.method(inbox, "acknowledgeEvent", () => { throw new Error("ACK interrupted"); });
			const id = f.publish();
			await f.wait(() => ack.mock.callCount() > 0 && session.isIdle);
			const target = inbox.recoveryTarget(id);
			assert.ok(target && target.delivery && f.manager.getEntry(target.delivery.entryId));
			f.manager.branch(leaf);
			assert.ok(!f.manager.getBranch().some(entry => entry.id === target.delivery!.entryId));
			ack.mock.restore();
			await f.drained();
			assert.deepEqual(result(), once);
		});

		await t.test("fresh pointer failures back off despite successful old-plan checks", async t => {
			const unread = fleet.listUnread("w1").length;
			const id = f.publish();
			const { attempts, rechecks } = f.failFresh(id, 3);
			await f.drained();
			const gaps = attempts.slice(1).map((time, i) => Math.round(time - attempts[i]));
			t.diagnostic(`Fresh pointer gaps (ms): ${gaps.join(", ")}`);
			assert.deepEqual(result(), { calls: 4, batches: [0, 0, 0, 1], reports: 1 });
			assert.equal(fleet.listUnread("w1").length, unread + 1);
			assert.equal(f.reports().filter(event => event.outputId?.endsWith(id)).length, 1);
			assert.equal(new Set(rechecks).size, 3);
			assert.ok(gaps[1] >= 1000 && gaps[2] >= 2000, `Unexpected gaps: ${gaps}`);
		});

		await t.test("a cooling receipt does not delay a healthy peer or survive consumption", async () => {
			const blocked = f.publish();
			const { attempts } = f.failFresh(blocked, Infinity);
			await f.wait(() => fault.failures === 2 && session.isIdle);
			const target = inbox.recoveryTarget(blocked);
			assert.ok(target && target.state === "received");
			const healthy = f.publish();
			try {
				await f.wait(() => !inbox.identity(healthy) && session.isIdle);
				assert.ok(f.reports().some(event => event.outputId?.endsWith(healthy)));
			} finally {
				fleet.consumeUnread("w1", [target.id]);
				fault.matches = () => true;
			}
			await f.drained();
			assert.deepEqual(result(), { calls: 3, batches: [0, 0, 1], reports: 1 });
			assert.equal(attempts.length, 2);
			assert.ok(!fleet.listUnread("w1").some(event => event.id === target.id));
		});

		await t.test("passive retries check the failed plan across compaction and hot reload", async () => {
			const start = f.manager.getEntries().length;
			const release = f.passive();
			const id = f.publish();
			Object.assign(fault, { id, proofOnly: true, remaining: 3, failures: 0 });
			try { await f.wait(() => fault.failures === 1); }
			finally { release(); }
			await session.reload();
			await f.drained();
			const sizes = f.manager.getEntries().slice(start).flatMap(entry => entry.type === "custom_message" &&
				entry.customType === "mpep-christina-notice" ? [JSON.parse(String(entry.content)).events.length] : []);
			assert.equal(fault.failures, 3);
			assert.equal(f.reports().filter(event => event.outputId?.endsWith(id)).length, 1);
			assert.deepEqual(result(), { calls: 0, batches: [], reports: 0 });
			assert.deepEqual(sizes, [0, 1]);
		});
	} finally { await f.close(); }
});
