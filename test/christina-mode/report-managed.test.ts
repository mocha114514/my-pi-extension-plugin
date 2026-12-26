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
import type { ChristinaNoticeEvent, ChristinaWorkerNoticeEvent } from "../../mpep/christina-mode/protocol.ts";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";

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
	const replies: Array<{ text: string; reason?: "length" | "error" | "aborted" }> = [];
	session.agent.streamFunction = async (model, context) => {
		models.push(JSON.stringify(context));
		const reply = replies.shift();
		const reason = reply?.reason ?? "stop";
		const message = ai.fauxAssistantMessage(reply?.text ?? "answer-" + models.length);
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: reason });
		message.usage = { ...message.usage, totalTokens: 37 };
		const stream = ai.createAssistantMessageEventStream();
		if (reason === "error" || reason === "aborted") {
			message.errorMessage = "synthetic diagnostic";
			stream.push({ type: "error", reason, error: message });
		} else stream.push({ type: "done", reason, message });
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
	// Only transform the serialized copy after Pi and its extensions have
	// finished producing it. Never change a message in the original session.
	const pipe = { forward: (line: string) => line };
	const imports = {
		theme: {}, process: { stdin: input, on() {}, exit: exited.resolve }, crypto, crypto3: crypto, path, path11: path,
		attachJsonlLineReader, serializeJsonLine, toJsonEvent,
		takeOverStdout() {}, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
		killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
		writeRawStdout(line: string) {
			outputs.push(line);
			if (client.alive) client["handleData"](pipe.forward(line));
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
	return { session, models, replies, writes, outputs, guard, file, slot, input, proc, client, pipe };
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
	const wakes: ChristinaWorkerNoticeEvent[] = [];
	const binding = {
		approvalRequired: true, changed() {},
		wake(notice: ChristinaNoticeEvent) {
			if (notice.eventType !== "roster_ready") wakes.push(notice);
		},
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
	return { ...peer, owner, ctx, fleet, binding, worker, inbox, key, send, start, shared, register, proof, wakes };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function firstClaim(f: Fixture) {
	const { mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { wakeupReview } = await import("../../mpep/christina-mode/foreground/wakeup-validity.ts");
	const { identity } = f.register.mock.calls[0].result!;
	const events = f.fleet.listUnread("w1");
	assert.equal(events.length, 1);
	const [event] = events;
	assert.match(event.id, /^handoff-[a-f0-9]{64}$/);
	const notice = JSON.parse(event.message);
	assert.equal(notice.eventType, "worker_finished");
	assert.equal(notice.workerId, "w1");
	assert.equal(notice.name, "Synthetic");
	assert.ok(notice.outputId.endsWith(identity.reportId));
	assert.deepEqual(notice.nextActions.map((action: { args: object }) => action.args), [
		{ workerId: "w1", view: "output", outputId: notice.outputId },
		{ workerId: "w1", view: "tree" },
		{ workerId: "w1" },
	]);
	assert.equal(f.fleet.getLatestOutput("w1")?.outputId, notice.outputId);
	assert.deepEqual(f.fleet.getOutput("w1", notice.outputId), {
		outputId: notice.outputId, sessionId: identity.sessionId, text: "answer-1", completedAt: event.createdAt,
	});
	assert.equal(notice.totalLength, "answer-1".length);
	assert.deepEqual(fs.readdirSync(join(f.slot, "outputs")), [notice.outputId + ".jsonl"]);
	assert.ok(fs.existsSync(mailboxFile(f.slot, identity)), "an unread publication is not delivery");
	const settled = f.outputs.find(line => JSON.parse(line).type === "agent_settled")!;
	f.client["handleData"](settled);
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(f.worker.getSnapshot().finalOutput, "answer-1");
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.deepEqual(f.wakes, [notice]);
	assert.equal(f.fleet.noticeEventId(f.wakes[0]), event.id);
	assert.ok(wakeupReview(f.fleet).live(f.wakes[0]));
	assert.deepEqual(f.inbox.identity(identity.reportId), identity, "queueing is not a delivery ACK");
	f.client["handleData"](settled);
	assert.deepEqual(f.fleet.listUnread("w1"), events);
	assert.equal(f.wakes.length, 1);
	f.fleet.consumeUnread("w1", [event.id]);
	assert.equal(fs.existsSync(mailboxFile(f.slot, identity)), false);
	assert.equal(f.inbox.identity(identity.reportId), undefined);
	assert.equal(f.fleet.getOutput("w1", notice.outputId)?.text, "answer-1");
	f.client["handleData"](settled);
	assert.equal(wakeupReview(f.fleet).live(f.wakes[0]), false);
	assert.deepEqual(f.fleet.listUnread("w1"), []);
	assert.equal(f.wakes.length, 1);
}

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
	assert.equal(f.inbox.registeredIds().length, 0);
	assert.equal(claimForeground({ ...f.ctx }, Symbol(), true), f.owner);
	assert.equal(adoptRetainedFleet(f.fleet), f.fleet);
	f.fleet.bind({ ...f.binding });
	f.fleet.commitBinding();
	assert.equal(prepareFleetReports(), f.inbox);
	await f.send("after rebind");
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(f.wakes.length, 2);
	assert.equal(f.fleet.noticeEventId(f.wakes[1]), f.fleet.listUnread("w1")[0].id);
	assert.equal(f.fleet.roster.getWorker("w1"), f.worker);
	assert.equal(f.inbox.registeredIds().length, 1);
	assert.equal(f.start.mock.callCount(), 1);
}

async function detachedClaim(f: Fixture) {
	const { claimForeground, suspendForeground, prepareFleetReports, adoptRetainedFleet } =
		await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const before = f.fleet.listUnread("w1").length;
	const wakes = f.wakes.length;
	f.pipe.forward = line => {
		if (JSON.parse(line).type === "agent_end") {
			f.fleet.detach();
			suspendForeground(f.owner);
		}
		return line;
	};
	try { await f.send("detach after agent_end"); }
	finally { f.pipe.forward = line => line; }
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(f.wakes.length, wakes);
	assert.equal(claimForeground({ ...f.ctx }, Symbol(), true), f.owner);
	assert.equal(adoptRetainedFleet(f.fleet), f.fleet);
	f.fleet.bind({ ...f.binding });
	f.fleet.commitBinding();
	assert.equal(prepareFleetReports(), f.inbox);
	const events = f.fleet.listUnread("w1").slice(before);
	assert.equal(events.length, 1);
	// commitBinding drains the detached queue into the replacement UI.
	const buffered = f.wakes.slice(wakes);
	assert.deepEqual(buffered, [JSON.parse(events[0].message)]);
	assert.deepEqual(f.fleet.takeNotices(), []);
	assert.ok(buffered[0].eventType === "worker_finished");
	assert.equal(f.fleet.noticeEventId(buffered[0]), events[0].id);
	assert.ok(buffered[0].outputId?.endsWith(f.register.mock.calls.at(-1)!.result!.identity.reportId));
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

async function handoff(f: Fixture, drop: boolean) {
	const { TASK_BOUNDARY_PREFIX } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const stream = f.session.agent.streamFunction!;
	const before = f.fleet.listUnread("w1").length;
	const files = () => fs.readdirSync(join(f.slot, "outputs")).length;
	const stored = files();
	const wakes = f.wakes.length;
	const count = f.register.mock.callCount();
	const text = "identical 🧪\nsecond line";
	f.replies.push({ text }, { text });
	let calls = 0;
	let observed: unknown;
	let boundary = "";
	f.pipe.forward = line => {
		const frame = JSON.parse(line);
		if (frame.type === "extension_ui_request" && frame.message?.startsWith(TASK_BOUNDARY_PREFIX) &&
			JSON.parse(frame.message.slice(TASK_BOUNDARY_PREFIX.length)).kind === "followUp") {
			boundary = line;
			if (drop) return "";
		}
		if (frame.type === "agent_settled") {
			delete frame.report;
			return JSON.stringify(frame) + "\n";
		}
		return line;
	};
	f.session.agent.streamFunction = async (...args) => {
		if (++calls === 1) {
			entered.resolve();
			await release.promise;
		} else {
			observed = [f.client.reportTask, f.wakes.length, f.worker.getSnapshot().finalOutput];
			// A replay from an unrelated previous task during B cannot close B.
			if (!drop) f.client["handleData"](f.outputs.find(line => JSON.parse(line).type === "agent_settled")!);
		}
		return stream(...args);
	};
	try {
		const run = f.send("same instruction");
		await entered.promise;
		try {
			assert.match(await f.worker.sendInstruction("same instruction", "followUp"), /queued/);
			assert.equal(f.fleet.listUnread("w1").length, before);
		} finally { release.resolve(); }
		await run;
		await f.worker["confirmSettled"](f.client, 0);
	} finally {
		f.session.agent.streamFunction = stream;
		f.pipe.forward = line => line;
	}
	assert.ok(boundary);
	assert.equal(calls, 2);
	assert.equal(f.register.mock.callCount(), count + 2);
	const ids = f.register.mock.calls.slice(count).map(call => call.result!.identity.reportId);
	assert.deepEqual(observed, [ids[1], drop ? wakes : wakes + 1, ""]);
	const events = f.fleet.listUnread("w1").slice(before);
	assert.equal(events.length, 2);
	assert.notEqual(events[0].id, events[1].id);
	for (const [index, event] of events.entries()) {
		const notice = JSON.parse(event.message);
		assert.ok(notice.outputId.endsWith(ids[index]));
		assert.equal(f.fleet.getOutput("w1", notice.outputId)?.text, text);
		assert.equal(f.fleet.noticeEventId(f.wakes[wakes + index]), event.id);
	}
	f.client["handleData"](boundary);
	assert.equal(f.fleet.listUnread("w1").length, before + 2);
	assert.equal(f.wakes.length, wakes + 2);
	assert.equal(files(), stored + 2);
	assert.ok(f.fleet.getLatestOutput("w1")?.outputId.endsWith(ids[1]));
	assert.equal(f.worker.getSnapshot().finalOutput, text);
}

async function interruptedClaim(t: TestContext, f: Fixture) {
	const { ChristinaOutputStore } = await import("../../mpep/christina-mode/storage/output-store.ts");
	const before = f.fleet.listUnread("w1").length;
	const wakes = f.wakes.length;
	const files = fs.readdirSync(join(f.slot, "outputs")).length;
	const calls = f.models.length;
	const failure = t.mock.method(ChristinaOutputStore.prototype, "persistReport", () => {
		throw new Error("synthetic interruption after reserving the output");
	});
	try { await f.send("interrupted claim"); }
	finally { failure.mock.restore(); }
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(failure.mock.callCount(), 1);
	const reserved = failure.mock.calls[0].arguments[2];
	assert.equal(f.fleet.listUnread("w1").length, before);
	assert.equal(f.wakes.length, wakes);
	assert.equal(f.worker.getSnapshot().finalOutput, "");
	const line = f.outputs.findLast(line => JSON.parse(line).type === "agent_settled")!;
	f.client["handleData"](line + line);
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(f.fleet.listUnread("w1").length, before + 1);
	assert.equal(f.fleet.getLatestOutput("w1")?.outputId, reserved);
	assert.equal(fs.readdirSync(join(f.slot, "outputs")).length, files + 1);
	assert.equal(f.wakes.length, wakes + 1);
	assert.equal(f.models.length, calls + 1);
}

async function unconfirmed(f: Fixture) {
	const prior = f.fleet.getLatestOutput("w1");
	const events = f.fleet.listUnread("w1");
	const wakes = f.wakes.length;
	const calls = f.models.length;
	const restore = wrapMethod<object, [], Promise<boolean>>(f.session, "_handlePostAgentRun", async () => {
		throw new Error("synthetic post-run failure");
	});
	f.pipe.forward = line => {
		const frame = JSON.parse(line);
		if (frame.type !== "agent_settled") return line;
		frame.report = { state: "published", reportId: f.client.reportTask };
		return (JSON.stringify(frame) + "\n").repeat(2);
	};
	try { await f.send("candidate only"); }
	finally { restore(); f.pipe.forward = line => line; }
	await f.worker["confirmSettled"](f.client, 0);
	const { identity } = f.register.mock.calls.at(-1)!.result!;
	assert.equal(f.models.length, calls + 1);
	assert.equal(f.inbox.candidate(identity)?.text, "answer-" + f.models.length);
	assert.deepEqual(f.fleet.listUnread("w1"), events);
	assert.deepEqual(f.fleet.getLatestOutput("w1"), prior);
	assert.equal(f.worker.getSnapshot().finalOutput, "");
	assert.equal(f.wakes.length, wakes);
}

async function lateSettle(f: Fixture) {
	const { REPORT_NOTICE } = await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	const { collectReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const before = f.fleet.listUnread("w1").length;
	const calls = f.models.length;
	let delayed = "";
	let skipped = 0;
	f.replies.push({ text: "earlier result" }, { text: "later result" });
	f.pipe.forward = line => {
		const event = JSON.parse(line);
		if (!delayed && event.type === "agent_settled") {
			delayed = line;
			return "";
		}
		// Lose B's take. A is still the last authenticated take, but cannot
		// be treated as the current run when its settlement arrives late.
		if (delayed && event.type === "extension_ui_request" && event.message?.startsWith(REPORT_NOTICE)) {
			skipped++;
			return "";
		}
		if (delayed && event.type === "turn_start") return delayed + line;
		return line;
	};
	try {
		await f.send("earlier");
		assert.ok(delayed);
		await f.send("later");
	} finally { f.pipe.forward = line => line; }
	await f.worker["confirmSettled"](f.client, 0);
	assert.equal(skipped, 1);
	assert.equal(f.models.length, calls + 2);
	assert.notEqual(f.worker.getSnapshot().finalOutput, "earlier result");
	const [a, b] = f.register.mock.calls.slice(-2).map(call => call.result!);
	const events = f.fleet.listUnread("w1").slice(before);
	assert.equal(events.length, 1);
	assert.ok(JSON.parse(events[0].message).outputId.endsWith(a.identity.reportId));
	assert.equal(collectReport(f.slot, b)?.terminal.kind, "finished", "unwitnessed task remains recoverable");
}

async function verdicts(f: Fixture) {
	const { collectReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const original = f.models.length;
	const wrong = f.register.mock.calls[0].result!.identity;
	const files = () => fs.readdirSync(join(f.slot, "outputs")).length;
	const count = files();
	let terminal: ReturnType<typeof collectReport>;
	f.pipe.forward = line => {
		const event = JSON.parse(line);
		if (event.type === "agent_settled") {
			terminal = collectReport(f.slot, f.register.mock.calls.at(-1)!.result!);
			event.report = { state: "published", reportId: wrong.reportId };
			event.aborted = true;
		} else if (event.type === "turn_end" || event.type === "agent_end") {
			const msg = event.message ?? event.messages.at(-1);
			Object.assign(msg, { content: "not the report", stopReason: "error", errorMessage: "wrong error" });
		} else return line;
		return JSON.stringify(event) + "\n";
	};
	try {
		for (const reason of ["length", "error", "aborted", undefined] as const) {
			const before = f.fleet.listUnread("w1").length;
			const prior = f.fleet.getLatestOutput("w1");
			const wakes = f.wakes.length;
			f.replies.push({ text: reason ? "partial" : "", reason });
			await f.send("same instruction");
			await f.worker["confirmSettled"](f.client, 0);
			const snapshot = f.worker.getSnapshot();
			const events = f.fleet.listUnread("w1").slice(before);
			assert.equal(events.length, 1);
			const notice = JSON.parse(events[0].message);
			assert.equal(terminal?.terminal.kind, reason === "error" ? "failed" : reason ?? "finished");
			assert.equal(notice.elapsedSeconds, terminal?.terminal.elapsedSeconds);
			assert.equal(events[0].createdAt, terminal?.terminal.completedAt);
			assert.deepEqual(f.wakes.slice(wakes), [notice]);
			assert.equal(snapshot.status, reason === "error" ? "error" : "idle");
			assert.equal(snapshot.finalOutput, reason === "length" ? "partial" : "");
			assert.equal(snapshot.lastError, reason === "error" ? "synthetic diagnostic" : undefined);
			assert.equal(snapshot.contextTokens, 37);
			if (reason === "length") {
				assert.ok(notice.modelTruncated);
				assert.equal(f.fleet.getOutput("w1", notice.outputId)?.text, "partial");
				assert.equal(f.fleet.getLatestOutput("w1")?.modelTruncated, true);
			} else {
				assert.equal(notice.outputId, undefined);
				assert.deepEqual(f.fleet.getLatestOutput("w1"), prior);
			}
			if (reason === "error") {
				assert.equal(notice.eventType, "worker_stopped_with_error");
				assert.equal(notice.workerError.text, "synthetic diagnostic");
				f.worker["activity"].invalidateBranch(f.client, true);
				assert.equal(f.worker.getSnapshot().lastError, undefined);
			} else if (reason === "aborted") assert.equal(notice.eventType, "worker_aborted");
			else {
				assert.equal(notice.eventType, "worker_finished");
				assert.equal(notice.hasTextOutput, reason === "length");
			}
		}
	} finally { f.pipe.forward = line => line; }
	assert.equal(f.models.length, original + 4);
	assert.equal(files(), count + 1);
}

async function changeBranch(f: Fixture) {
	const models = f.models.length;
	const tickets = f.inbox.registeredIds().length;
	const move = () => f.session.extensionRunner.emit({
		type: "session_tree", oldLeafId: null, newLeafId: f.session.sessionManager.getLeafId(),
	});
	await move();
	assert.equal(f.client.reportTask, null);
	const { collectReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const events = f.fleet.listUnread("w1");
	let final = "";
	f.pipe.forward = line => {
		if (JSON.parse(line).type !== "agent_settled") return line;
		final = line;
		return "";
	};
	try { await f.send("new branch"); }
	finally { f.pipe.forward = line => line; }
	assert.ok(final);
	const original = f.register.mock.calls.at(-1)!.result!;
	assert.equal(f.models.length, models + 1);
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
	f.client["handleData"](final);
	assert.deepEqual(f.fleet.listUnread("w1"), events);
	assert.equal(f.worker.getSnapshot().finalOutput, "");
	assert.equal(collectReport(f.slot, original)?.terminal.kind, "finished");
	f.input.write(held);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(f.models.length, models + 1);
	assert.equal(f.inbox.registeredIds().length, tickets + 2);
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), true);
	f.worker["advanceGeneration"]();
	assert.equal(f.proof.current(), false);
	await assert.rejects(f.client.prompt("old manager", "followUp"), /report binding changed/);
	assert.equal(f.inbox.registeredIds().length, tickets + 2);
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
	const client = old["client"]!;
	const message = { role: "assistant", stopReason: "stop", content: "legacy answer" };
	for (const event of [
		{ type: "agent_start" }, { type: "turn_end", message },
		{ type: "agent_end", messages: [message] }, { type: "agent_settled", aborted: false },
	]) client["handleData"](JSON.stringify(event) + "\n");
	await old["confirmSettled"](client, 0);
	const events = f.fleet.listUnread("w2");
	assert.equal(events.length, 1);
	assert.ok(!events[0].id.startsWith("handoff-"));
	assert.equal(f.fleet.getOutput("w2", JSON.parse(events[0].message).outputId)?.text, "legacy answer");
	assert.equal(old.getSnapshot().finalOutput, "legacy answer");
	assert.equal(f.inbox.registeredIds().length, count);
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
	const before = f.register.mock.callCount();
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
		assert.equal(f.register.mock.callCount(), before + 1);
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
		await t.test("one sealed output, receipt and deferred wake across repeated settlements", () => firstClaim(f));
		await t.test("physical archive, original owner and actual client", () => checkPins(f));
		await t.test("real management commands and cancellation never dispatch a task", () => checkCommands(f));
		await t.test("ordinary UI reload keeps the original managed connection", () => rebind(f));
		if (bundle) {
			await t.test("same-segment A wakes before B; identical tasks keep separate outputs", () => handoff(f, false));
			await t.test("lost follow-up boundary and missing final hint still use both seals", () => handoff(f, true));
			await t.test("a claim interrupted before output publication reuses its reserved ID", t => interruptedClaim(t, f));
			await t.test("a forged publication cannot settle Pi's unconfirmed candidate", () => unconfirmed(f));
			await t.test("a late settlement and lost next take cannot transfer A's text to B", () => lateSettle(f));
			await t.test("branch rekey, delayed write and manager generation", () => changeBranch(f));
		} else {
			await t.test("the sealed outcome overrides RPC text, failure, abort and a wrong hint", () => verdicts(f));
			await t.test("a detached UI buffers the committed ID without revoking collection", () => detachedClaim(f));
			await t.test("lease rollover and cold recovery after losing the foreground", () => loseLease(f));
		}
		assert.equal(f.start.mock.callCount(), 1);
		if (bundle) await t.test("a guarded older worker stays on its ordinary path without restart", () => legacy(f));
	});
}
