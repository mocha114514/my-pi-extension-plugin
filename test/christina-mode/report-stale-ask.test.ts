import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto, { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path, { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ReportInbox } from "../../mpep/christina-mode/storage/report-handoff.ts";
import type { ReportGrant, ReportIdentity } from "../../mpep/christina-mode/storage/report-mailbox.ts";
import { assertReportSdk } from "./helpers/report-sdk.ts";

const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);

/** Only the synthetic session header and the worker's preallocated mailboxes
 * exist. The real report code still checks descriptor identity and reads back
 * every publication. Nothing is created on disk, even on assertion failure. */
function memorySlot(t: TestContext, slot: string) {
	const directories = [dirname(dirname(slot)), dirname(slot), slot];
	const files = new Map<string, number>();
	const bytes = new Map<number, Buffer>();
	const add = (name: string, data = Buffer.alloc(0)) => {
		const fd = 100_000 + files.size;
		files.set(name, fd);
		bytes.set(fd, data);
	};
	const stat = (id: number, directory = false) => ({
		dev: 1n, ino: BigInt(id), birthtimeNs: 1n, nlink: 1n, size: bytes.get(id)?.length ?? 0,
		isDirectory: () => directory, isFile: () => !directory,
	});
	const { lstatSync, openSync, closeSync, fstatSync, readSync, writeSync, fsyncSync } = fs;
	t.mock.method(fs, "lstatSync", (name: string, options?: object) => {
		const index = directories.indexOf(name);
		if (index >= 0) return stat(index + 1, true);
		return files.has(name) ? stat(files.get(name)!) : lstatSync(name, options);
	});
	t.mock.method(fs, "openSync", (name: string, flags: string | number, mode?: number) =>
		files.get(name) ?? openSync(name, flags, mode));
	t.mock.method(fs, "closeSync", (fd: number) => { if (!bytes.has(fd)) closeSync(fd); });
	t.mock.method(fs, "fsyncSync", (fd: number) => { if (!bytes.has(fd)) fsyncSync(fd); });
	t.mock.method(fs, "fstatSync", (fd: number, options?: object) => bytes.has(fd) ? stat(fd) : fstatSync(fd, options));
	t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, count: number, pos: number | null) => {
		const source = bytes.get(fd);
		if (!source) return readSync(fd, buffer, offset, count, pos);
		return source.copy(buffer, offset, pos ?? 0, (pos ?? 0) + count);
	});
	t.mock.method(fs, "writeSync", (fd: number, buffer: Buffer, offset: number, count: number, pos: number) => {
		const prior = bytes.get(fd);
		if (!prior) return writeSync(fd, buffer, offset, count, pos);
		const next = Buffer.alloc(Math.max(prior.length, pos + count));
		prior.copy(next);
		bytes.set(fd, next);
		return buffer.copy(next, pos, offset, offset + count);
	});
	return add;
}

/** Pi's own RPC loop and preflight callbacks, with only the process and pipes replaced. */
async function serve(session: AgentSession, input: PassThrough, output: (line: string) => void) {
	const { AgentSessionRuntime, runRpcMode } = await load("index.js");
	const { serializeJsonLine, attachJsonlLineReader } = await load("modes/rpc/jsonl.js");
	const { toJsonEvent } = await load("modes/json-event.js");
	const ready = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<number>();
	const before = input.listenerCount("end");
	input.on("newListener", name => {
		if (name === "end" && input.listenerCount("end") === before + 1) queueMicrotask(ready.resolve);
	});
	const imports = {
		theme: {}, crypto, path, process: { stdin: input, on() {}, exit: exited.resolve },
		serializeJsonLine, attachJsonlLineReader, toJsonEvent, writeRawStdout: output,
		takeOverStdout() {}, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
		killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
	};
	const run = compileFunction("return (" + runRpcMode.toString() + ")", Object.keys(imports))(...Object.values(imports));
	const host = Object.create(AgentSessionRuntime.prototype, {
		session: { value: session }, takeUnreportedDiagnostics: { value: () => [] },
		dispose: { value: async () => {
			await session.extensionRunner!.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		} },
	});
	await Promise.race([ready.promise, run(host)]);
	return async () => {
		input.end();
		assert.equal(await exited.promise, 0);
	};
}

function gate() {
	const seen = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		entered: seen.promise, open: release.resolve,
		pause() { seen.resolve(); return release.promise; },
	};
}

test("managed v2: reject only the authenticated late Ask before admission and keep other remote fences", {
	timeout: 25_000,
}, async t => {
	const root = resolve(`synthetic-${randomUUID()}`);
	const owner = { mainSessionId: "main", storageKey: "offline-12345678", workerId: "w1" };
	const slot = join(root, owner.storageKey, "workers", owner.workerId);
	const file = join(slot, "memory.jsonl");
	const input = new PassThrough();
	const { env, argv } = process;
	const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
	const a = gate(), b = gate(), c = gate();
	let stop: (() => Promise<void>) | undefined;
	t.after(async () => {
		a.open();
		b.open();
		c.open();
		try { await stop?.(); }
		finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			process.env = env;
			process.argv = argv;
			Object.defineProperty(process, "stdin", stdin);
		}
	});
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TMP: root, TEMP: root, JITI_FS_CACHE: "false",
	};
	const forbidden = () => assert.fail("Unexpected external I/O");
	t.mock.method(globalThis, "fetch", forbidden);
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		t.mock.method(childProcess, method, forbidden);
	}
	t.mock.method(net, "createConnection", forbidden);
	t.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
		unref() {}, close() {}, address: () => ({ port: 12345 }),
		listen(this: EventEmitter) { queueMicrotask(() => this.emit("listening")); },
	}));
	const add = memorySlot(t, slot);
	syncBuiltinESMExports();

	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { setup } = await import("../ask/fixture.ts");
	const { getAskBridge } = await import("../../mpep/shared/ask.ts");
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { GUARD_TOKEN_ENV, WorkerGuardChannel } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { REPORT_ENV, REPORT_PROMPT } = await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	const { reportArchive } = await import("../../mpep/christina-mode/worker/reports/archive.ts");
	const { reportPin, statReportPath } = await import("../../mpep/christina-mode/storage/report-files.ts");
	const { collectReport, mailboxFile, reportSlotPin } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	assertReportSdk(sdk);
	const parent = setup(t);
	const askBridge = () => getAskBridge(parent.pi, parent.ctx);
	const bridge = askBridge();
	assert.ok(bridge);
	const manager = sdk.SessionManager.inMemory(root);
	const sessionId = manager.getSessionId();
	Object.assign(manager, { getSessionFile: () => file, getSessionDir: () => slot });
	add(file, Buffer.from(JSON.stringify({ type: "session", id: sessionId, version: 3, cwd: root }) + "\n"));
	const pin = reportArchive(slot, sessionId, file)!;
	const config = { remindIntervalPercent: 0, stallTimeoutSeconds: 30, christinaPrompt: "", remindPrompt: "", filePath: "" };
	const { planWorkerLaunch } = await import("../../mpep/christina-mode/worker/launch/plan.ts");
	const plan = await planWorkerLaunch({
		cwd: root, dir: slot, launchCwd: root, config, creationDefaults: {},
		meta: { sessionId, cwd: root, createdAt: 0, updatedAt: 0 },
		existingFile: file, sessionMatchesCwd: true, availableModels: [],
		workerStartupEnv: {}, askBridge: bridge, checkCurrent() {},
	});
	const guard = new WorkerGuardChannel();
	Object.assign(process.env, plan.env, { [GUARD_TOKEN_ENV]: guard.token, [REPORT_ENV]: "1" });
	process.argv = [process.execPath, join(dist, "cli.js"), ...plan.args];
	Object.defineProperty(process, "stdin", { configurable: true, value: input });
	const entries = plan.args.flatMap((arg, i) => arg === "-e" || arg === "--extension" ? [plan.args[i + 1]] : []);
	const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new sdk.DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager });
	const extensions = await sdk.discoverAndLoadExtensions(entries, root, root);
	assert.deepEqual(extensions.errors, []);
	Object.assign(resourceLoader.getExtensions(), extensions);
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	t.after(() => modelRuntime.dispose());
	const faux = ai.fauxProvider();
	modelRuntime.registerNativeProvider(faux.provider);
	const { session } = await sdk.createAgentSession({
		cwd: root, agentDir: root, settingsManager, resourceLoader, sessionManager: manager,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	let turn = 0;
	session.agent.streamFunction = async model => {
		const n = ++turn;
		if (n === 2) await a.pause();
		if (n === 3) await b.pause();
		if (n === 5) await c.pause();
		const message = ai.fauxAssistantMessage(["asking", "waiting", "B done", "asking again", "waiting", "C done"][n - 1]);
		const asking = n === 1 || n === 4;
		if (asking) message.content.push(ai.fauxToolCall("ask", { question: "Same question?" }, { id: "q-" + n }));
		const reason = asking ? "toolUse" : "stop";
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: reason });
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason, message });
		stream.end();
		return stream;
	};

	const worker = new ChristinaWorkerManager(owner.mainSessionId, owner.storageKey, root, root, config,
		undefined, "off", false, true, { askBridge, onStateChange() {}, onWakeup() {} });
	worker["meta"].sessionId = sessionId;
	const client = new ChristinaRpcClient(root, plan.args, plan.env);
	const written: string[] = [];
	const responses: Array<{ type: "response"; id: string; command: string; success: boolean; error?: string }> = [];
	let holdAnswer = false;
	let heldResponse = "";
	let holdCommand = "";
	const proc = { exitCode: null, signalCode: null, stdin: {
		writable: true,
		write(line: string, done: () => void) {
			const prompt = JSON.parse(line).type === REPORT_PROMPT;
			if (prompt) written.push(line);
			if (!prompt || !holdAnswer) input.write(line);
			done();
			return true;
		},
	} };
	Object.assign(client, { proc, alive: true, guardChannel: guard });
	worker["client"] = client;
	worker.setApprovalRequired(true);
	client.onEvent(event => worker["handleRpcEvent"](client, event));
	client.onUIRequest((request, respond) => worker["handleUIRequest"](client, request, respond));
	t.after(() => { worker["activity"].clearTimers(); client["handleClose"](null); });
	stop = await serve(session, input, line => {
		const frame = JSON.parse(line);
		if (frame.type === "response") {
			responses.push(frame);
			if (frame.command === holdCommand) { heldResponse = line; return; }
		}
		client["handleData"](line);
	});
	assert.equal(client.guardAdmission, "registered");
	assert.ok(guard.offersReports);
	const grants: ReportGrant[] = [];
	const inbox = {
		register(binding: Pick<ReportIdentity, "workerId" | "sessionId" | "instanceId">) {
			const identity = { ...owner, ...binding, reportId: randomUUID() };
			const name = mailboxFile(slot, identity);
			add(name);
			const grant: ReportGrant = {
				version: 1, identity, key: randomBytes(32).toString("hex"),
				slotPin: reportSlotPin(slot, identity), filePin: reportPin(statReportPath(name)),
			};
			grants.push(grant);
			return grant;
		},
	} as unknown as ReportInbox;
	assert.ok(await client.negotiateReports({ ...owner, sessionId, inbox, sessionFile: file, archive: pin.proof, current: pin.current }));

	const inputs = t.mock.method(session.extensionRunner!, "emitInput");
	await worker.sendInstruction("A", "prompt");
	await a.entered;
	const question = parent.notices[0]?.details as { questionId: string };
	assert.ok(question?.questionId);
	await worker.sendInstruction("B", "followUp");
	assert.equal(client.reportTask, grants[0].identity.reportId);
	holdAnswer = true;
	const answer = parent.reply(question.questionId, "private A answer").catch((err: Error) => err);
	await tick();
	assert.equal(written.length, 3);
	const line = written[2];
	const frame = JSON.parse(line);
	holdAnswer = false;
	a.open();
	await b.entered;
	assert.equal(client.reportTask, grants[1].identity.reportId);

	// Keep a different, already accepted mutation outstanding. The stale
	// answer must neither release that fence nor acquire an extra grant.
	holdCommand = "set_steering_mode";
	const other = client.sendWithTimeout({ type: holdCommand, mode: "one-at-a-time" }, 5_000).catch((err: Error) => err);
	await tick();
	assert.ok(heldResponse);
	const inputCount = inputs.mock.callCount();
	assert.ok(inputCount >= 2);
	const count = responses.length;
	input.write(JSON.stringify({ ...frame, id: "req-9999" }) + "\n");
	input.write(JSON.stringify({ ...frame, frame: frame.frame.slice(1) }) + "\n");
	await tick();
	assert.equal(responses.length, count, "unverifiable frames are silent");
	assert.ok(client.hasUnconfirmedPrompt());
	input.write(line);
	input.write(line);
	await tick(); // The RPC preflight has settled; never wait out the production timeout.
	assert.deepEqual(responses.slice(count), [{
		type: "response", command: "prompt", id: frame.id, success: false,
		error: "The original Christina worker question is no longer active.",
	}]);
	assert.equal(inputs.mock.callCount(), inputCount, "not even an empty prompt can reach the input hooks");
	const failure = await answer;
	assert.ok(failure instanceof Error);
	assert.match(failure.message, /no longer active/);
	assert.equal(client.hasUnconfirmedPrompt(), false);
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	assert.deepEqual(session.getSteeringMessages(), []);
	b.open();
	await session.waitForIdle();
	assert.equal(collectReport(slot, grants[0]), undefined);
	const resultB = collectReport(slot, grants[1])?.terminal;
	assert.ok(resultB?.kind === "finished");
	assert.equal(resultB.text, "B done");
	assert.doesNotMatch(JSON.stringify(manager.getBranch()), /private A answer/);
	await assert.rejects(worker.sendInstruction("C", "prompt"), /confirmed terminal response/);
	client["handleData"](heldResponse);
	assert.equal(await other, undefined);
	assert.equal(client.hasOutstandingRemoteCommands(), false);

	// C can now run and ask the same question. Its live answer has already
	// entered Pi's queue when we withhold the ACK. Replaying this request
	// must not generate a second response or release its remote fence.
	holdCommand = "";
	await worker.sendInstruction("C", "prompt");
	await c.entered;
	assert.equal(written.length, 4);
	const next = parent.notices.at(-1)?.details as { questionId: string };
	assert.ok(next.questionId && next.questionId !== question.questionId);
	holdCommand = "prompt";
	heldResponse = "";
	const live = parent.reply(next.questionId, "private C answer").catch((err: Error) => err);
	await tick();
	assert.ok(heldResponse);
	const accepted = JSON.parse(heldResponse);
	assert.equal(accepted.id, JSON.parse(written[4]).id);
	assert.equal(accepted.data.disposition, "queued");
	input.write(written[4]);
	input.write(line);
	await tick();
	assert.equal(responses.filter(r => r.id === accepted.id).length, 1);
	assert.equal(responses.filter(r => r.id === frame.id).length, 1);
	assert.ok(client.hasUnconfirmedPrompt());
	client["handleData"](heldResponse);
	const reply = await live;
	assert.ok(!(reply instanceof Error));
	assert.partialDeepStrictEqual(reply.details, { receipt: "queued", questionId: next.questionId });
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	c.open();
	await session.waitForIdle();
	const resultC = collectReport(slot, grants[2])?.terminal;
	assert.ok(resultC?.kind === "finished");
	assert.equal(resultC.text, "C done");
	assert.equal(grants.length, 3);
	assert.equal(turn, 6);
});
