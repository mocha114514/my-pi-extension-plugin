import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path, { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import test, { after, before, mock, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";

const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const original = { env: process.env, argv: process.argv, stdin: Object.getOwnPropertyDescriptor(process, "stdin")! };
let root: string;

before(() => {
	root = fs.mkdtempSync(join(tmpdir(), "synthetic-managed-"));
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TMP: root, TEMP: root, JITI_FS_CACHE: "false",
	};
	const forbidden = () => assert.fail("Unexpected external I/O");
	mock.method(globalThis, "fetch", forbidden);
	for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		mock.method(childProcess, name, forbidden);
	}
	mock.method(net, "createConnection", forbidden);
	// The real tree extension still generates and proves its own instance.
	// Only the socket is replaced; no connection, port or listener is opened.
	mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
		unref() {}, close() {}, address: () => ({ port: 12345 }),
		listen(this: EventEmitter) { queueMicrotask(() => this.emit("listening")); },
	}));
	mock.method(process, "exit", (code: number) => assert.fail("Unexpected host exit: " + code));
	syncBuiltinESMExports();
});
after(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	process.env = original.env;
	process.argv = original.argv;
	Object.defineProperty(process, "stdin", original.stdin);
	fs.rmSync(root, { recursive: true, force: true });
});

// Use the actual compiled JSONL callbacks. The bundle exports runRpcMode
// but keeps these helpers local in the same chunk as the RPC implementation.
async function jsonl(bundle: boolean) {
	if (!bundle) return load("modes/rpc/jsonl.js");
	const entry = fs.readFileSync(join(dist, "bundle/index.js"), "utf8");
	const name = /import\{[^}]*\brunRpcMode\b[^}]*\}from"\.\/(chunks\/[^"/]+\.js)"/.exec(entry)?.[1];
	assert.ok(name);
	const chunk = fs.readFileSync(join(dist, "bundle", name), "utf8");
	const start = chunk.indexOf("function serializeJsonLine(");
	const end = chunk.indexOf("var RpcClient=class", start);
	assert.ok(start >= 0 && end > start && end - start < 2000);
	return compileFunction(chunk.slice(start, end) + ";return {serializeJsonLine,attachJsonlLineReader}", ["StringDecoder3"])(StringDecoder);
}

type SDK = typeof import("@earendil-works/pi-coding-agent");
async function managedHost(t: TestContext, client: ChristinaRpcClient, bundle: boolean) {
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	const ai = await import("@earendil-works/pi-ai");
	const { WorkerGuardChannel, GUARD_TOKEN_ENV } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { REPORT_ENV } = await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	assert.equal(sdk.VERSION, "1.11.0");
	const guard = new WorkerGuardChannel();
	const input = new PassThrough();
	const writes: string[] = [];
	const outputs: string[] = [];
	const args = client["args"];
	const file = args[args.indexOf("--session") + 1];
	const slot = args[args.indexOf("--session-dir") + 1];
	const helper = resolve("mpep/christina-mode/index.ts");
	const entry = resolve("mpep/christina-mode/worker/managed-guard.ts");
	assert.ok(args.includes(helper));
	assert.equal(args[args.lastIndexOf("--extension") + 1], entry);
	const parent = process.env;
	const child: NodeJS.ProcessEnv = { ...parent, ...client["env"], [GUARD_TOKEN_ENV]: guard.token };
	delete child.NODE_OPTIONS;
	delete child.MPEP_CHRISTINA_START_GATE;
	assert.equal(child[REPORT_ENV], "1");
	process.env = child;
	process.argv = [process.execPath, join(dist, bundle ? "bundle/cli.js" : "cli.js"), ...args];
	Object.defineProperty(process, "stdin", { configurable: true, value: input });
	const cwd = client["cwd"];
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	t.after(() => modelRuntime.dispose());
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});
	const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir: root, settingsManager });
	// Use Pi's own jiti aliases / embedded virtual modules for both entries.
	const extensions = await sdk.discoverAndLoadExtensions([helper, entry], cwd, root);
	assert.deepEqual(extensions.errors, []);
	assert.equal(process.env[GUARD_TOKEN_ENV], undefined);
	assert.equal(process.env[REPORT_ENV], undefined);
	Object.assign(resourceLoader.getExtensions(), extensions);
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const header = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
	Object.assign(sessionManager, { getSessionId: () => header.id, getSessionFile: () => file, getSessionDir: () => slot });
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: root, resourceLoader, settingsManager, modelRuntime, sessionManager,
		model: faux.getModel(), noTools: "builtin",
	});
	assert.ok(session instanceof sdk.AgentSession);
	const models: string[] = [];
	session.agent.streamFunction = async (model, context) => {
		models.push(JSON.stringify(context));
		const message = ai.fauxAssistantMessage("answer-" + models.length);
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};
	const bound = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<number>();
	input.on("newListener", name => {
		if (name === "end" && input.listenerCount("end") === 1) queueMicrotask(bound.resolve);
	});
	const { toJsonEvent } = await load("modes/json-event.js");
	const { attachJsonlLineReader, serializeJsonLine } = await jsonl(bundle);
	const imports = {
		theme: {}, process: { stdin: input, on() {}, exit: exited.resolve }, crypto, crypto3: crypto, path, path11: path,
		attachJsonlLineReader, serializeJsonLine, toJsonEvent,
		takeOverStdout() {}, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
		killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
		writeRawStdout(line: string) {
			outputs.push(line);
			if (client.alive) client["handleData"](line);
		},
	};
	const run = compileFunction("return (" + sdk.runRpcMode.toString() + ")", Object.keys(imports))(...Object.values(imports));
	const host = Object.create(sdk.AgentSessionRuntime.prototype, {
		session: { value: session }, takeUnreportedDiagnostics: { value: () => [] },
		dispose: { value: async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		} },
	});
	const proc = { exitCode: null, signalCode: null, stdin: {
		writable: true,
		write(line: string, done: () => void) { writes.push(line); input.write(line); done(); return true; },
	} };
	Object.assign(client, { proc, alive: true, containment: { confirmed: () => false }, guardChannel: guard });
	guard.setApprovalRequired(true);
	await Promise.race([bound.promise, run(host)]);
	process.env = parent;
	assert.equal(client.guardAdmission, "registered");
	assert.ok(guard.offersReports);
	assert.ok(client.abortQueue.binding);
	assert.ok(client["treeChannel"]?.pages);
	t.after(async () => {
		input.end();
		assert.equal(await exited.promise, 0);
	});
	await client.getState();
	return { session, models, writes, outputs, guard, file, slot, input, proc, client };
}

async function fixture(t: TestContext, bundle: boolean) {
	const { claimForeground, releaseForeground, getSharedLifecycle, prepareFleetReports } =
		await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const { FleetSession } = await import("../../mpep/christina-mode/foreground/fleet-session.ts");
	const { TREE_INSTANCE_PROTOCOL } = await import("../../mpep/christina-mode/roster/slots.ts");
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const { ChristinaRpcClient, getPiInvocation } = await import("../../mpep/christina-mode/rpc-client.ts");
	const cwd = fs.mkdtempSync(join(root, "owner-"));
	const main = "synthetic-main";
	const mainFile = bundle ? join(cwd, "main.jsonl") : undefined;
	if (mainFile) fs.writeFileSync(mainFile, JSON.stringify({ type: "session", version: 3, id: main }) + "\n");
	const ctx = {
		hasUI: true, mode: "tui", cwd,
		sessionManager: { getSessionId: () => main, getSessionFile: () => mainFile },
	} as unknown as ExtensionContext;
	process.argv = [process.execPath, join(dist, bundle ? "bundle/cli.js" : "cli.js")];
	assert.equal(getPiInvocation([]).args[0], process.argv[1]);
	const shared = getSharedLifecycle();
	const owner = claimForeground(ctx, Symbol(), false)!;
	const key = owner.storageKey!;
	const config = { remindIntervalPercent: 0, stallTimeoutSeconds: 30, christinaPrompt: "", remindPrompt: "", filePath: "" };
	const binding = {
		approvalRequired: true, changed() {}, wake() {},
		make(id: string, hooks: import("../../mpep/christina-mode/worker/types.ts").ChristinaWorkerHooks) {
			return Object.assign(new ChristinaWorkerManager(main, key, cwd, root, config, undefined, "off", undefined,
				!mainFile, hooks, undefined, undefined, [], undefined, undefined, mainFile, id), { [TREE_INSTANCE_PROTOCOL]: true });
		},
	};
	const fleet = shared.fleet = FleetSession.open(key, !mainFile, root, { cwd, mainSessionFile: mainFile }, binding);
	fleet.bind(binding);
	fleet.commitBinding();
	const inbox = prepareFleetReports();
	const register = t.mock.method(inbox, "register");
	const handshake = t.mock.method(ChristinaRpcClient.prototype, "negotiateReports");
	let peer!: Awaited<ReturnType<typeof managedHost>>;
	t.mock.method(ChristinaRpcClient.prototype, "killSync", () => assert.fail("Unexpected kill"));
	t.mock.method(ChristinaRpcClient.prototype, "gracefulStop", async () => assert.fail("Unexpected stop"));
	const start = t.mock.method(ChristinaRpcClient.prototype, "start", async function (
		this: ChristinaRpcClient, publish?: (pid: number) => void,
	) {
		publish?.(process.pid);
		peer = await managedHost(t, this, bundle);
	});
	t.after(() => {
		for (const worker of fleet.roster.managers()) {
			worker["activity"].clearTimers();
			worker["dirLock"].releaseOwnership();
		}
		fleet.detach();
		fleet.store.close();
		shared.fleet = undefined;
		releaseForeground(owner);
		process.argv = original.argv;
		Object.defineProperty(process, "stdin", original.stdin);
	});
	await fleet.roster.manage("create", undefined, undefined, undefined, "Synthetic");
	const worker = fleet.roster.getWorker("w1");
	assert.equal(start.mock.callCount(), 1);
	assert.equal(peer.client.reportTask, null);
	const send = async (text: string) => {
		const done = Promise.withResolvers<void>();
		const off = peer.session.subscribe(event => { if (event.type === "agent_settled") done.resolve(); });
		try {
			await worker.sendInstruction(text, "prompt");
			await done.promise;
			await peer.session.waitForIdle();
		} finally { off(); }
	};
	const proof = handshake.mock.calls[0].arguments[0];
	assert.ok(proof.current());
	return { ...peer, owner, ctx, fleet, binding, worker, inbox, key, send, start, shared, register, proof };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function checkCommands(f: Fixture) {
	const { RELEASE_COMMAND } = await import("../../mpep/christina-mode/worker/release/guard.ts");
	const { client, worker, inbox } = f;
	const before = inbox.registeredIds();
	const { commands } = await client.getCommands();
	assert.ok(commands?.some(c => c.name === RELEASE_COMMAND));
	const withdrawal = client.abortQueue.prepare(client.abortQueue.binding!);
	assert.deepEqual(await client.prompt(withdrawal.command), { disposition: "handled" });
	assert.deepEqual(withdrawal.items, []);
	// An unsigned request only exercises the original guard's refusal path.
	assert.deepEqual(await client.prompt("/" + RELEASE_COMMAND + " invalid"), { disposition: "handled" });
	await assert.rejects(worker.sendInstruction("/" + RELEASE_COMMAND, "prompt"), /Reserved/);
	await assert.rejects(worker.sendInstruction("cancelled", "prompt", AbortSignal.abort()));
	assert.deepEqual(inbox.registeredIds(), before);
	assert.equal(f.models.length, 1);
}

async function rebind(f: Fixture) {
	const { claimForeground, suspendForeground, prepareFleetReports, adoptRetainedFleet } =
		await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	f.fleet.detach();
	suspendForeground(f.owner);
	await assert.rejects(f.worker.sendInstruction("detached", "prompt"), /detached/);
	assert.equal(f.inbox.registeredIds().length, 1);
	assert.equal(claimForeground({ ...f.ctx }, Symbol(), true), f.owner);
	assert.equal(adoptRetainedFleet(f.fleet), f.fleet);
	f.fleet.bind({ ...f.binding });
	f.fleet.commitBinding();
	assert.equal(prepareFleetReports(), f.inbox);
	await f.send("after rebind");
	assert.equal(f.fleet.roster.getWorker("w1"), f.worker);
	assert.equal(f.inbox.registeredIds().length, 2);
	assert.equal(f.start.mock.callCount(), 1);
}

async function checkPins(f: Fixture) {
	// Inspect the snapshot actually supplied by spawnProcess. No owner,
	// session ID, archive proof or inbox is provided by the test to the client.
	const { worker, proof, shared, owner } = f;
	shared.owner = { ...owner, sessionManager: { ...owner.sessionManager } };
	try { assert.equal(proof.current(), false); }
	finally { shared.owner = owner; }
	const client = worker["client"];
	worker["client"] = undefined;
	try { assert.equal(proof.current(), false); }
	finally { worker["client"] = client; }
	const saved = f.file + ".prior";
	fs.renameSync(f.file, saved);
	fs.copyFileSync(saved, f.file);
	try { assert.equal(proof.current(), false); }
	finally { fs.rmSync(f.file); fs.renameSync(saved, f.file); }
	assert.ok(proof.current());
}

async function changeBranch(f: Fixture) {
	const move = () => f.session.extensionRunner.emit({
		type: "session_tree", oldLeafId: null, newLeafId: f.session.sessionManager.getLeafId(),
	});
	await move();
	assert.equal(f.client.reportTask, null);
	await f.send("new branch");
	assert.equal(f.models.length, 3);
	// Hold a sealed but not yet delivered line. A real tree boundary must
	// withdraw neither the unknown ticket nor give it access to the new branch.
	const stdin = f.proc.stdin;
	const write = stdin.write;
	let held = "";
	const cancel = new AbortController();
	stdin.write = (line, done) => { held = line; done(); cancel.abort(); return true; };
	try { await assert.rejects(f.client.prompt("delayed", "followUp", cancel.signal)); }
	finally { stdin.write = write; }
	assert.ok(held);
	const old = f.client.reportTask;
	assert.ok(old);
	await move();
	assert.equal(f.client.reportTask, null);
	f.input.write(held);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(f.models.length, 3);
	assert.equal(f.inbox.registeredIds().length, 4);
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), true);
	f.worker["advanceGeneration"]();
	assert.equal(f.proof.current(), false);
	await assert.rejects(f.client.prompt("old manager", "followUp"), /report binding changed/);
	assert.equal(f.inbox.registeredIds().length, 4);
}

async function legacy(f: Fixture) {
	const { WorkerGuardChannel, GUARD_NOTICE } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const lines: string[] = [];
	const count = f.inbox.registeredIds().length;
	f.start.mock.mockImplementationOnce(async function (this: ChristinaRpcClient, publish?: (pid: number) => void) {
		publish?.(process.pid);
		const args = this["args"];
		const sessionFile = args[args.indexOf("--session") + 1];
		const sessionId = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n")[0]).id;
		const guard = new WorkerGuardChannel(() => true);
		const receive = (frame: object) => this["handleData"](JSON.stringify(frame) + "\n");
		const stdin = {
			writable: true,
			write(line: string, done: () => void) {
				lines.push(line);
				const { type, id } = JSON.parse(line);
				const data = type === "prompt" ? { disposition: "started" } : { sessionId, sessionFile, isStreaming: false };
				queueMicrotask(() => { done(); receive({ type: "response", command: type, id, success: true, data }); });
				return true;
			},
		};
		Object.assign(this, {
			proc: { exitCode: null, signalCode: null, stdin }, alive: true,
			guardChannel: guard, containment: { confirmed: () => false },
		});
		for (const phase of ["loading", "ready"]) receive({
			type: "extension_ui_request", method: "notify", id: crypto.randomUUID(),
			message: GUARD_NOTICE + guard.token + ":" + JSON.stringify({ generation: 1, phase, guard: "registered" }),
		});
	});
	f.fleet.roster.setLiveWorkerLimit(2);
	await f.fleet.roster.manage("create", undefined, undefined, undefined, "Legacy");
	const old = f.fleet.roster.getWorker("w2");
	assert.equal(old.guardAdmission, "registered");
	await old.sendInstruction("legacy task", "prompt");
	const commands = lines.map(line => JSON.parse(line));
	assert.equal(commands.filter(cmd => cmd.type === "prompt" && cmd.message === "legacy task").length, 1);
	assert.ok(commands.every(cmd => !cmd.mpepReportV2));
	assert.equal(f.inbox.registeredIds().length, count);
	assert.equal(f.start.mock.callCount(), 2, "exactly one start per explicit creation");
}

async function loseLease(f: Fixture) {
	const { collectReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { ReportInbox } = await import("../../mpep/christina-mode/storage/report-handoff.ts");
	const { ChristinaRosterStore } = await import("../../mpep/christina-mode/roster/store.ts");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const stream = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = async (...args) => {
		entered.resolve();
		await release.promise;
		return stream(...args);
	};
	const active = f.send("already taken");
	await entered.promise;
	const grant = f.register.mock.calls.at(-1)!.result!;
	assert.equal(f.client.reportTask, grant.identity.reportId);
	const lock = f.worker["dirLock"];
	try {
		assert.ok(lock.releaseOwnership());
		assert.equal(f.proof.current(), false);
		assert.ok(lock.acquireOwnership().ok);
		assert.ok(lock.verifyCurrentOwnership().ok);
		assert.equal(f.proof.current(), false, "the new lease cannot revive the original dispatch authority");
		await assert.rejects(f.worker.sendInstruction("not admitted", "followUp"), /report binding changed/);
		assert.equal(f.register.mock.callCount(), 3);
		assert.ok(lock.releaseOwnership());
		f.fleet.detach();
		f.client.alive = false;
		assert.ok(f.fleet.store.close());
		assert.throws(() => f.inbox.registeredIds(), /ownership|closed/);
	} finally { release.resolve(); }
	await active;
	assert.equal(collectReport(f.slot, grant)?.terminal.kind, "finished");
	const store = ChristinaRosterStore.open(f.key, root, { cwd: f.ctx.cwd });
	try {
		const cold = new ReportInbox(store, { mainSessionId: f.owner.sessionId, storageKey: f.key });
		assert.deepEqual(cold.identity(grant.identity.reportId), grant.identity);
		assert.throws(() => cold.candidate({ ...grant.identity, instanceId: crypto.randomUUID() }));
		const next = cold.register({ ...grant.identity, instanceId: crypto.randomUUID() });
		assert.notEqual(next.identity.reportId, grant.identity.reportId);
		assert.equal(collectReport(f.slot, next), undefined);
		cold.cancelUndispatched(next.identity);
	} finally { store.close(); }
}

for (const bundle of [true, false]) {
	test(bundle ? "Node bundle / persistent fleet" : "Node dist / ephemeral fleet", { timeout: 20000 }, async t => {
		const f = await fixture(t, bundle);
		await f.send("synthetic task");
		const [id] = f.inbox.registeredIds();
		const identity = f.inbox.identity(id)!;
		assert.equal(identity.storageKey, f.key);
		assert.equal(identity.mainSessionId, f.owner.sessionId);
		assert.equal(identity.instanceId, f.client["treeChannel"]?.pages?.instanceId);
		assert.equal(identity.sessionId, f.session.sessionId);
		assert.ok(f.outputs.some(line => JSON.parse(line).report?.state === "published"));
		assert.equal(f.models.length, 1);
		const raw = JSON.stringify([f.models, f.session.sessionManager.getEntries(), f.writes]);
		const grant = f.register.mock.calls[0].result!;
		for (const secret of [f.guard.token, id, grant.key, grant.slotPin, grant.filePin, f.client.abortQueue.binding!.token]) {
			assert.ok(!raw.includes(secret));
		}
		await t.test("physical archive, original owner and actual client", () => checkPins(f));
		await t.test("real management commands and cancellation never dispatch a task", () => checkCommands(f));
		await t.test("ordinary UI reload keeps the original managed connection", () => rebind(f));
		if (bundle) await t.test("branch rekey, delayed write and manager generation", () => changeBranch(f));
		else await t.test("lease rollover and cold recovery after losing the foreground", () => loseLease(f));
		assert.equal(f.start.mock.callCount(), 1);
		if (bundle) await t.test("a guarded older worker stays on its ordinary path without restart", () => legacy(f));
	});
}
