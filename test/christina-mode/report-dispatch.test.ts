import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before, mock, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observeRpcInput, rpcPreflight } from "../../mpep/christina-mode/worker/reports/rpc-input.ts";
import type { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import type { ReportGrant } from "../../mpep/christina-mode/storage/report-mailbox.ts";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";
import { assertReportSdk } from "./helpers/report-sdk.ts";

const environment = process.env;
let root: string;
before(() => {
	root = fs.mkdtempSync(join(tmpdir(), "christina-dispatch-"));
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
	fs.rmSync(root, { recursive: true, force: true });
});

/** Run the installed function verbatim. Replace only its module imports and
 * process binding, never the command switch, reader, callbacks or scheduler. */
async function runRpc(t: TestContext, session: AgentSession, stdin: PassThrough, output: (line: string) => void) {
	const modes = join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/modes");
	const load = (file: string) => import(pathToFileURL(join(modes, file)).href);
	const { runRpcMode } = await load("rpc/rpc-mode.js");
	const { serializeJsonLine, attachJsonlLineReader } = await load("rpc/jsonl.js");
	const { toJsonEvent } = await load("json-event.js");
	const bound = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<number>();
	const before = stdin.listenerCount("end");
	stdin.on("newListener", name => {
		if (name === "end" && stdin.listenerCount("end") === before + 1) queueMicrotask(bound.resolve);
	});
	const imports = {
		theme: {},
		process: { stdin, on() {}, exit: exited.resolve }, crypto, serializeJsonLine, attachJsonlLineReader, toJsonEvent,
		takeOverStdout() {}, writeRawStdout: output, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
		killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
	};
	const run = compileFunction("return (" + runRpcMode.toString() + ")", Object.keys(imports))(...Object.values(imports));
	const host = {
		session, setRebindSession() {}, takeUnreportedDiagnostics() { return []; },
		async dispose() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
	await Promise.race([bound.promise, run(host)]);
	t.after(async () => {
		stdin.end();
		assert.equal(await exited.promise, 0);
		assert.equal(stdin.listenerCount("end"), before);
	});
}

async function memory(t: TestContext, install: (pi: ExtensionAPI) => void) {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	assertReportSdk(sdk);
	const cwd = fs.mkdtempSync(join(root, "session-"));
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
	});
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, extensionFactories: [install],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, modelRuntime, sessionManager,
		model: faux.getModel(), noTools: "builtin",
	});
	let calls = 0;
	session.agent.streamFunction = async model => {
		const message = ai.fauxAssistantMessage("answer-" + ++calls);
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};
	t.after(() => modelRuntime.dispose());
	return { cwd, session, ai, calls: () => calls };
}

test("only the reviewed Pi releases may probe for managed reports", async () => {
	const { isReviewedReportVersion } = await import("../../mpep/christina-mode/worker/launch/pi-runtime.ts");
	assert.equal(isReviewedReportVersion("1.11.0"), true);
	assert.equal(isReviewedReportVersion("1.12.0"), true);
	for (const version of ["1.10.0", "1.11.1", "1.12.0-rc.1", "1.12.1", "1.13.0"]) {
		assert.equal(isReviewedReportVersion(version), false, version);
	}
});

test("Pi RPC: one synchronous request witness per actual callback, independent of JSONL chunking", async t => {
	const input = new PassThrough();
	const original = input.on;
	const reader = observeRpcInput(input);
	const { session } = await memory(t, pi => { pi.on("input", () => ({ action: "handled" })); });
	const seen: unknown[] = [];
	const replies: unknown[] = [];
	let current: unknown;
	reader.bind((command, forward) => {
		current = command.id;
		try { forward(JSON.stringify(command) + "\n"); }
		finally { current = undefined; }
		return true;
	});
	const bytes: Buffer[] = [];
	const other = (chunk: Buffer) => { bytes.push(chunk); };
	input.on("data", other);
	await runRpc(t, session, input, line => {
		const frame = JSON.parse(line);
		if (frame.type === "response") replies.push(frame.id);
	});
	assert.equal(input.on, original);
	assert.ok(reader.current());
	const callbacks = new Set<Function>();
	const restore = wrapMethod<object, Parameters<AgentSession["prompt"]>, Promise<void>>(session, "prompt", (next, text, options) => {
		const fn = options?.preflightResult;
		if (fn && rpcPreflight(fn)) { callbacks.add(fn); seen.push(current); }
		return next(text, options);
	});
	const raw = Buffer.from([1, 2].map(id => JSON.stringify({
		type: "prompt", message: "同文🧪\u2028", id: "req-" + id, streamingBehavior: "followUp",
	})).join("\r\n") + "\n");
	const cut = raw.indexOf("🧪") + 1;
	input.write(raw.subarray(0, cut));
	assert.equal(seen.length, 0);
	input.write(raw.subarray(cut));
	await new Promise(resolve => setImmediate(resolve));
	restore();
	assert.deepEqual(seen, ["req-1", "req-2"]);
	assert.deepEqual(replies, seen);
	assert.equal(callbacks.size, 2);
	assert.deepEqual(Buffer.concat(bytes), raw);
	input.off("data", other);
	t.after(() => assert.equal(input.listenerCount("data"), 0));
});

const same = "同一份任务🧪";

async function pair(t: TestContext, options: {
	install?(pi: ExtensionAPI): void;
	ask?: boolean;
	legacy?: boolean;
	wrongLaunch?: boolean;
	duplicateEncoder?: boolean;
} = {}) {
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { WorkerGuardChannel, GUARD_NOTICE } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { TREE_CHANNEL_PREFIX } = await import("../../mpep/christina-mode/worker/navigation/tree-protocol.ts");
	const { offerPages } = await import("../../mpep/christina-mode/worker/navigation/page-transport.ts");
	const { reportLaunchKey, REPORT_PROMPT } = await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	const { workerReportReceiver } = await import("../../mpep/christina-mode/worker/reports/receiver.ts");
	const { registerWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const { ReportInbox } = await import("../../mpep/christina-mode/storage/report-handoff.ts");
	const { collectReport, mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { WorkerPrompt } = await import("../../mpep/christina-mode/worker/control/prompt.ts");
	const guard = new WorkerGuardChannel(() => true);
	const input = new PassThrough();
	let instanceId = crypto.randomUUID();
	const owner = { mainSessionId: "synthetic-main", storageKey: "main-12345678", workerId: "w1" };
	const archive = join(fs.mkdtempSync(join(root, "owner-")), owner.storageKey);
	const slot = join(archive, "workers", owner.workerId);
	fs.mkdirSync(slot, { recursive: true });
	let live = true;
	const roster = {
		archiveDirectory: archive, ids: () => [owner.workerId], nameOf: () => "Synthetic",
		assertOpen() { assert.ok(live); },
	} as unknown as ChristinaRosterStore;
	const inbox = new ReportInbox(roster, owner);
	const grants: ReportGrant[] = [];
	const register = inbox.register.bind(inbox);
	t.mock.method(inbox, "register", (...args: Parameters<typeof register>) => {
		const grant = register(...args);
		grants.push(grant);
		return grant;
	});
	const { createAskChannel, askChildEnv } = await import("../../mpep/shared/ask.ts");
	const { installAsk } = await import("../../mpep/ask/runtime.ts");
	const env = askChildEnv(options.ask ? createAskChannel() : undefined);
	Object.assign(process.env, env);
	t.after(() => { delete process.env.MPEP_ASK_CHANNEL; });
	const inputs: string[] = [];
	const users: object[] = [];
	const eligibility: boolean[] = [];
	let canAutoReport!: ReturnType<typeof registerWorkerTaskBoundaries>;
	const f = await memory(t, pi => {
		const launch = reportLaunchKey(options.wrongLaunch ? crypto.randomUUID() : guard.token);
		canAutoReport = registerWorkerTaskBoundaries(pi, options.legacy ? undefined : workerReportReceiver(input, launch, {
			slot, instanceId: () => instanceId,
		}));
		pi.on("input", event => { inputs.push(JSON.stringify(event)); });
		pi.on("message_start", (event, ctx) => {
			if (event.message.role === "user") users.push(event.message);
			if (event.message.role === "assistant") eligibility.push(canAutoReport(ctx));
		});
		if (options.ask) installAsk(pi, () => assert.fail("Unexpected widget in RPC"), env);
		options.install?.(pi);
	});
	const { session } = f;
	const { sessionId } = session;
	const client = new ChristinaRpcClient(f.cwd, [], env);
	const sent: string[] = [];
	const received: string[] = [];
	const publicEvents: string[] = [];
	let send = (line: string) => { input.write(line); };
	const read = (line: string) => client["handleData"](line);
	client["proc"] = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write(line: string, done: () => void) {
			if (JSON.parse(line).type === REPORT_PROMPT) {
				for (const id of inbox.registeredIds()) {
					assert.ok(fs.existsSync(mailboxFile(slot, inbox.identity(id)!)));
				}
			}
			sent.push(line);
			send(line);
			done();
		} },
	} as unknown as import("node:child_process").ChildProcess;
	client.alive = true;
	client["guardChannel"] = guard;
	client.setApprovalRequired(true);
	client.onEvent(event => publicEvents.push(JSON.stringify(event)));
	const notify = (message: string) => read(JSON.stringify({
		type: "extension_ui_request", method: "notify", id: crypto.randomUUID(), message,
	}) + "\n");
	const prove = (phase: string) => notify(GUARD_NOTICE + guard.token + ":" + JSON.stringify({ phase, generation: 1, guard: "registered" }));
	prove("loading");
	const channel = { port: 12345, token: crypto.randomBytes(32).toString("hex") };
	notify(offerPages(channel, { instanceId, sessionId }));
	notify(TREE_CHANNEL_PREFIX + channel.port + ":" + channel.token);
	if (options.duplicateEncoder) {
		const output = (_: unknown) => {};
		const toJsonEvent = (event: unknown) => event;
		const checkShutdownRequested = () => {};
		const off = session.subscribe(event => {
			output(toJsonEvent(event));
			if (event.type === "agent_settled") { checkShutdownRequested(); }
		});
		t.after(off);
	}
	await runRpc(t, session, input, line => {
		received.push(line);
		read(line);
	});
	prove("ready");
	assert.equal(client.guardAdmission, "registered");
	t.after(() => client["handleClose"](null));
	const dispatch = new WorkerPrompt();
	const current = () => live;
	const negotiate = () => client.negotiateReports({ ...owner, inbox, sessionId, current });
	const issue = (mode: "prompt" | "followUp" | "steer" = "prompt", text = same) => dispatch.dispatch({
		client, trimmed: text, mode, signal: new AbortController().signal, statusCall: () => "status",
		isCurrent: current, lateRejection() {}, async refreshSession() {},
	});
	const settled = () => {
		const done = Promise.withResolvers<void>();
		const off = client.onEvent(event => {
			if (event.type === "agent_settled") { off(); done.resolve(); }
		});
		return done.promise;
	};
	return {
		...f, client, input, inbox, negotiate, grants, slot, issue, sent, received, inputs, users, publicEvents,
		settled, notify, guard, canAutoReport, eligibility, current: () => instanceId,
		rotate() { instanceId = crypto.randomUUID(); },
		loseLease() { live = false; },
		down(sink: typeof send) { send = sink; },
		terminal(index: number) { return collectReport(slot, grants[index])?.terminal; },
	};
}

test("real WorkerPrompt and Pi prompt: a grant exists before write, never in a model, diagnostic or transcript", async t => {
	const f = await pair(t);
	assert.equal(await f.negotiate(), true);
	let context = "";
	const model = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = (m, c, opts) => {
		context = JSON.stringify(c);
		return model(m, c, opts);
	};
	f.down(line => {
		assert.equal(f.grants.length, 1);
		assert.deepEqual(f.inbox.registeredIds(), [f.grants[0].identity.reportId]);
		assert.equal(f.terminal(0), undefined);
		f.input.write(line);
	});
	const done = f.settled();
	await f.issue();
	await done;
	const grant = f.grants[0];
	assert.equal(f.client.reportTask, grant.identity.reportId);
	assert.equal(grant.identity.instanceId, f.current());
	assert.equal(grant.identity.sessionId, f.session.sessionId);
	assert.equal(f.terminal(0)?.kind, "finished");
	assert.equal(f.inputs.length, 1);
	assert.ok(context.includes(same));
	const visible = [context, ...f.inputs, ...f.publicEvents, ...f.sent, ...f.received, JSON.stringify(f.session.sessionManager.getEntries())];
	for (const secret of [grant.key, grant.slotPin, grant.filePin, f.guard.token]) {
		assert.ok(visible.every(value => !value.includes(secret)));
	}
	assert.ok(!f.publicEvents.join("").includes("mpep:christina-report"));
});

type Pair = Awaited<ReturnType<typeof pair>>;

function pauseModel(f: Pair) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const stream = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = async (...args) => {
		entered.resolve();
		await release.promise;
		return stream(...args);
	};
	return { entered: entered.promise, open: release.resolve };
}

function finished(f: Pair, index: number, answer: number, boundary = "settled") {
	const terminal = f.terminal(index);
	assert.ok(terminal?.kind === "finished");
	assert.equal(terminal.text, "answer-" + answer);
	assert.equal(terminal.boundary, boundary);
}

function queue(f: Pair, mode: "followUpQueue" | "steeringQueue" = "followUpQueue"): object[] {
	return Reflect.get(f.session.agent, mode).messages;
}

test("auto-report eligibility follows the taken writer across steer, not a matching session ID", async t => {
	let ctx!: ExtensionContext;
	const f = await pair(t, { install(pi) {
		pi.on("session_start", (_event, current) => { ctx = current; });
	} });
	assert.ok(await f.negotiate());
	assert.equal(f.canAutoReport(ctx), false);
	const gate = pauseModel(f);
	const done = f.settled();
	try {
		await f.issue();
		await gate.entered;
		assert.equal(f.canAutoReport(ctx), true);
		assert.equal(f.canAutoReport({ ...ctx, isIdle: () => false }), false);
		await f.issue("steer");
		assert.equal(f.canAutoReport(ctx), true);
		assert.equal(f.terminal(0), undefined);
	} finally { gate.open(); }
	await done;
	assert.deepEqual(f.eligibility, [true, true]);
	assert.equal(f.canAutoReport(ctx), false);
	finished(f, 0, 2);
});

test("identical prompts: reverse async preflights, one busy steer, real FIFO objects and independent reports", async t => {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let count = 0;
	const f = await pair(t, { install(pi) {
		pi.on("input", async () => {
			if (++count === 2) { entered.resolve(); await resume.promise; }
			return { action: "transform", text: "transformed to the same text" };
		});
	} });
	assert.ok(await f.negotiate());
	const gate = pauseModel(f);
	const done = f.settled();
	let objects: object[];
	try {
		await f.issue();
		await gate.entered;
		const earlier = f.client.prompt(same, "followUp");
		await entered.promise;
		await f.issue("followUp");
		await f.issue("steer");
		resume.resolve();
		assert.deepEqual(await earlier, { disposition: "queued" });
		objects = [...queue(f, "steeringQueue"), ...queue(f)];
		assert.equal(objects.length, 3);
		assert.equal(f.client.reportTask, f.grants[0].identity.reportId);
		assert.equal(f.grants.length, 4);
		assert.equal(f.inbox.identity(f.grants[3].identity.reportId), undefined);
		for (const index of [0, 1, 2]) assert.equal(f.terminal(index), undefined);
	} finally { resume.resolve(); gate.open(); }
	await done;
	assert.equal(f.users.length, 4);
	objects.forEach((object, index) => assert.equal(f.users[index + 1], object));
	finished(f, 0, 2, "followUp");
	finished(f, 2, 3, "followUp");
	finished(f, 1, 4);
	assert.equal(f.inbox.registeredIds().length, 3);
});

test("only actual withdrawal releases a queued grant; a late identical preflight is still independently deliverable", async t => {
	const pause = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let seen = 0;
	const f = await pair(t, { install(pi) {
		pi.on("input", async () => { if (++seen === 3) { pause.resolve(); await release.promise; } });
	} });
	assert.ok(await f.negotiate());
	const gate = pauseModel(f);
	const done = f.settled();
	try {
		await f.issue();
		await gate.entered;
		await f.issue("followUp");
		const late = f.client.prompt(same, "followUp");
		await pause.promise;
		const request = f.client.abortQueue.prepare(f.client.abortQueue.binding!);
		assert.deepEqual(await f.client.prompt(request.command), { disposition: "handled" });
		assert.deepEqual(request.items, [{ mode: "followUp", text: same }]);
		assert.equal(f.inbox.identity(f.grants[1].identity.reportId), undefined);
		assert.ok(f.inbox.identity(f.grants[2].identity.reportId));
		assert.equal(queue(f).length, 0);
		release.resolve();
		assert.deepEqual(await late, { disposition: "queued" });
		assert.equal(queue(f).length, 1);
	} finally { release.resolve(); gate.open(); }
	await done;
	finished(f, 0, 1, "followUp");
	finished(f, 2, 2);
	assert.equal(f.calls(), 2);
});

test("handled and rejected preflights release only their own empty slots; idle steering starts a real task", async t => {
	let handled = true;
	const f = await pair(t, { install(pi) {
		pi.on("input", () => { if (handled) return { action: "handled" }; });
	} });
	assert.ok(await f.negotiate());
	assert.deepEqual(await f.client.prompt(same, "followUp"), { disposition: "handled" });
	handled = false;
	const restore = wrapMethod<object, [], Promise<void>>(f.session, "_validateModelAndAuth", async () => {
		throw new Error("synthetic rejection");
	});
	await assert.rejects(f.client.prompt(same, "followUp"), /synthetic rejection/);
	restore();
	assert.deepEqual(f.inbox.registeredIds(), []);
	assert.equal(f.calls(), 0);
	const done = f.settled();
	await f.issue("steer");
	await done;
	finished(f, 2, 1);
	assert.deepEqual(f.inbox.registeredIds(), [f.grants[2].identity.reportId]);
});

test("cancelling a written request never releases it; one late ACK and a replay cannot start two prompts", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const controller = new AbortController();
	f.down(() => controller.abort());
	await assert.rejects(f.client.prompt(same, "followUp", controller.signal), { name: "RpcDeliveryUnknownError" });
	assert.ok(f.client.hasUnconfirmedPrompt("instruction"));
	assert.equal(f.inbox.registeredIds().length, 1);
	assert.equal(f.terminal(0), undefined);
	const done = f.settled();
	const line = f.sent.at(-1)!;
	f.input.write(line + line);
	await done;
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), false);
	assert.equal(f.calls(), 1);
	assert.equal(f.inputs.length, 1);
	finished(f, 0, 1);
});

test("old reader ignores the probe and old foreground never arms a new worker", async t => {
	for (const legacy of [true, false]) {
		const f = await pair(t, { legacy });
		if (legacy) {
			assert.equal(await f.negotiate(), false);
			const probe = JSON.parse(f.sent[0]);
			assert.equal(typeof probe.mpepReportV2, "string");
			assert.ok(!("mpepReportV1" in probe));
		} else {
			// A probe from the experimental, caller-adjudicated protocol must
			// neither arm this worker nor produce a lifecycle-capable proof.
			await f.client.send({ type: "get_state", mpepReportV1: "legacy-probe" });
			assert.equal(f.client.reportTask, undefined);
		}
		const done = f.settled();
		await f.issue();
		await done;
		assert.equal(JSON.parse(f.sent.at(-1)!).type, "prompt");
		assert.deepEqual(f.eligibility, [false]);
		assert.equal(f.grants.length, 0);
		assert.ok(f.received.some(line => JSON.parse(line).type === "message_start" && line.includes("answer-1")));
		assert.ok(!f.received.join("").includes("mpep:christina-report"));
	}
});

for (const fault of ["wrongLaunch", "duplicateEncoder"] as const) {
	test(fault + ": no compatible handshake, no task or fallback", async t => {
		const f = await pair(t, { [fault]: true });
		await assert.rejects(f.negotiate(), /report binding changed/);
		await assert.rejects(f.issue(), /report binding changed/);
		assert.equal(f.sent.length, 1);
		assert.equal(f.grants.length, 0);
		assert.equal(f.calls(), 0);
	});
}

/** Drive a real Pi tool turn, not a synthetic execution-end notification. */
function toolTurn(f: Pair, name: string, args: Record<string, string> = {}) {
	const answer = f.session.agent.streamFunction!;
	let first = true;
	f.session.agent.streamFunction = (model, context, options) => {
		if (!first) return answer(model, context, options);
		first = false;
		const message = f.ai.fauxAssistantMessage("intermediate narration");
		message.content.push(f.ai.fauxToolCall(name, args, { id: "offline-call" }));
		Object.assign(message, { stopReason: "toolUse", api: model.api, provider: model.provider, model: model.id });
		const events = f.ai.createAssistantMessageEventStream();
		events.push({ type: "done", reason: "toolUse", message });
		events.end();
		return events;
	};
}

test("a parked direct-parent answer resumes its original grant; identical ordinary text does not", async t => {
	const { WorkerQuestions } = await import("../../mpep/christina-mode/worker/control/ask.ts");
	const { createAskCard, askReplyPrompt, readChildAsk } = await import("../../mpep/shared/ask.ts");
	const f = await pair(t, { ask: true });
	assert.ok(await f.negotiate());
	toolTurn(f, "ask", { question: "test question" });
	const parked = f.settled();
	await f.issue();
	await parked;
	assert.equal(f.inbox.candidate(f.grants[0].identity)?.text, "answer-1");
	assert.equal(f.terminal(0), undefined);
	const card = f.publicEvents.map(line => readChildAsk(JSON.parse(line), f.client.askChannel)).find(Boolean);
	assert.ok(card);
	let reply!: import("../../mpep/shared/ask.ts").ChildAsk;
	const bridge: import("../../mpep/shared/ask.ts").AskBridge = {
		signal: new AbortController().signal,
		register(request) { reply = request; return () => {}; },
	};
	const questions = new WorkerQuestions({
		client: f.client, sessionId: f.session.sessionId, workerId: "w1", bridge, lookup: () => bridge,
		dispatch: (_message, signal, send) => send(f.client, signal), retire() {}, resuming() {},
	});
	t.after(() => questions.close());
	assert.ok(questions.register(card));
	const answer = "continue";
	const done = f.settled();
	assert.equal(await reply.deliver(answer), "started");
	await done;
	assert.deepEqual(f.eligibility, [true, false, true]);
	assert.equal(f.grants.length, 1);
	finished(f, 0, 2);
	const another = f.settled();
	await f.issue("steer", askReplyPrompt("Christina", card, answer).message);
	await another;
	assert.equal(f.grants.length, 2);
	finished(f, 1, 3);
	assert.equal(questions.register(createAskCard("stale question")), false);
});

test("the actual settlement FIFO carries the original preflight, including a slash command", async t => {
	const pause = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let first = true;
	const f = await pair(t, { install(pi) {
		pi.registerCommand("synthetic", { description: "Synthetic command", async handler() {} });
		pi.on("agent_settled", async () => {
			if (first) { first = false; pause.resolve(); await release.promise; }
		});
	} });
	assert.ok(await f.negotiate());
	await f.issue();
	await pause.promise;
	const command = f.client.prompt("/synthetic", "followUp");
	const second = f.client.prompt(same, "followUp");
	try {
		assert.equal(f.inputs.length, 1);
		assert.equal(f.inbox.registeredIds().length, 3);
		assert.equal(f.terminal(0), undefined);
	} finally { release.resolve(); }
	assert.deepEqual(await command, { disposition: "handled" });
	assert.deepEqual(await second, { disposition: "started" });
	await f.session.waitForIdle();
	assert.equal(f.inbox.identity(f.grants[1].identity.reportId), undefined);
	finished(f, 0, 1);
	finished(f, 2, 2);
});

function backoffOnce(t: TestContext, f: Pair) {
	f.session.setAutoRetryEnabled(true);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = f.session.agent.streamFunction!;
	let attempts = 0;
	f.session.agent.streamFunction = async (model, context, opts) => {
		if (++attempts > 1) return stream(model, context, opts);
		const message = f.ai.fauxAssistantMessage("discarded");
		Object.assign(message, {
			api: model.api, provider: model.provider, model: model.id,
			stopReason: "error", errorMessage: "429 rate limit exceeded",
		});
		const events = f.ai.createAssistantMessageEventStream();
		events.push({ type: "error", reason: "error", error: message });
		events.end();
		return events;
	};
	const backoff = Promise.withResolvers<number>();
	f.client.onEvent(event => {
		if (event.type === "auto_retry_start") backoff.resolve(Number(event.delayMs));
	});
	return {
		attempts: () => attempts,
		async pause() {
			const delay = await backoff.promise;
			assert.equal(f.inbox.candidate(f.grants[0].identity)?.stopReason, "error");
			assert.equal(f.terminal(0), undefined);
			return delay;
		},
	};
}

async function retry(t: TestContext, end: "automatic" | "abort" | "abort_retry" | "abort_retry_with_followUp") {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const backoff = backoffOnce(t, f);
	const done = f.settled();
	await f.issue();
	const delay = await backoff.pause();
	const queued = end === "abort_retry_with_followUp";
	if (queued) await f.issue("followUp");
	if (end === "automatic") t.mock.timers.tick(delay);
	else if (end === "abort") await f.client.abort();
	else await f.client.abortRetry();
	await done;
	assert.equal(f.grants.length, queued ? 2 : 1);
	assert.equal(f.inputs.length, f.grants.length);
	const attempts = backoff.attempts();
	// Native Pi continues A before B if B is queued; without B, cancelling
	// the backoff alone leaves the original failure, not an aborted run.
	if (queued) {
		assert.equal(attempts, 3);
		finished(f, 0, 1, "followUp");
		finished(f, 1, 2);
	} else if (end === "automatic") {
		assert.equal(attempts, 2);
		finished(f, 0, 1);
	} else {
		assert.equal(attempts, 1);
		assert.equal(f.terminal(0)?.kind, end === "abort" ? "aborted" : "failed");
	}
}

for (const end of ["automatic", "abort_retry", "abort_retry_with_followUp", "abort"] as const) {
	test("preserve the task across actual retry backoff: " + end, t => retry(t, end));
}

test("a new instance during input cannot inherit a started or queued grant", async t => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const f = await pair(t, { install(pi) {
		pi.on("input", async () => { entered.resolve(); await release.promise; });
	} });
	assert.ok(await f.negotiate());
	const pending = f.client.prompt(same, "followUp");
	await entered.promise;
	f.rotate();
	release.resolve();
	await assert.rejects(pending, /report request expired/);
	assert.equal(f.calls(), 0);
	assert.equal(f.users.length, 0);
	assert.equal(queue(f).length, 0);
	assert.deepEqual(f.inbox.registeredIds(), []);
});

test("a same-archive rebind or a lost foreground lease fences the original client before the write", async t => {
	for (const lease of [false, true]) {
		const f = await pair(t);
		assert.ok(await f.negotiate());
		if (lease) f.loseLease();
		else await f.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		await assert.rejects(f.issue(), /report binding changed/);
		assert.equal(f.sent.length, 1);
		assert.equal(f.grants.length, 0);
		assert.equal(f.calls(), 0);
	}
});

test("a damaged envelope, switched RPC ID and bare fallback cannot run; a lost pipe is not a withdrawal", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	f.down(line => {
		const frame = JSON.parse(line);
		const corrupt = (frame.frame[0] === "A" ? "B" : "A") + frame.frame.slice(1);
		for (const command of [
			{ ...frame, frame: corrupt }, { ...frame, id: "req-99" },
			{ type: "prompt", message: same, streamingBehavior: "followUp", id: frame.id },
		]) f.input.write(JSON.stringify(command) + "\n");
		f.client["handleClose"](null);
	});
	await assert.rejects(f.client.prompt(same, "followUp"), { name: "RpcDeliveryUnknownError" });
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), true);
	assert.equal(f.inputs.length, 0);
	assert.equal(f.calls(), 0);
	assert.equal(f.terminal(0), undefined);
	assert.equal(f.inbox.registeredIds().length, 1);
	assert.equal(f.sent.length, 2);
});

test("an ordinary control command cannot fall through to a prompt after negotiation", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	await assert.rejects(f.client.prompt(same), /Missing report authorization/);
	await assert.rejects(f.client.steer(same), /authorized worker prompt/);
	assert.equal(f.inputs.length, 0);
	assert.equal(f.calls(), 0);
	assert.equal(f.grants.length, 0);
});

test("a pre-write cancellation can release its empty registration, a throwing writer cannot", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const abort = new AbortController();
	const restore = wrapMethod<object, unknown[], ReportGrant>(f.inbox, "register", (next, ...args) => {
		const grant = next(...args);
		abort.abort();
		return grant;
	});
	await assert.rejects(f.client.prompt(same, "followUp", abort.signal), /Operation aborted/);
	restore();
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.inbox.registeredIds(), []);
	f.down(() => { throw new Error("unknown bytes written"); });
	await assert.rejects(f.client.prompt(same, "followUp"), { name: "RpcDeliveryUnknownError" });
	assert.equal(f.client.hasUnconfirmedPrompt("instruction"), true);
	assert.deepEqual(f.inbox.registeredIds(), [f.grants[1].identity.reportId]);
	assert.equal(f.calls(), 0);
});

test("a replaced mailbox during real preparation blocks the model without deleting the replacement", async t => {
	const { mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const f = await pair(t, { install(pi) {
		pi.on("before_agent_start", async () => { entered.resolve(); await release.promise; });
	} });
	assert.ok(await f.negotiate());
	const pending = f.client.prompt(same, "followUp");
	await entered.promise;
	const file = mailboxFile(f.slot, f.grants[0].identity);
	fs.renameSync(file, file + ".original");
	fs.writeFileSync(file, "replacement");
	release.resolve();
	await assert.rejects(pending, /report request expired/);
	assert.equal(fs.readFileSync(file, "utf8"), "replacement");
	assert.equal(f.inbox.registeredIds().length, 1);
	assert.equal(f.calls(), 0);
	await assert.rejects(f.issue(), /report binding changed/);
});

test("a second verified guard generation cannot restore the old report proof", async t => {
	const { GUARD_NOTICE } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const f = await pair(t);
	assert.ok(await f.negotiate());
	for (const phase of ["loading", "ready"]) {
		f.notify(GUARD_NOTICE + f.guard.token + ":" + JSON.stringify({ phase, generation: 2, guard: "registered" }));
	}
	assert.equal(f.client.guardAdmission, "registered");
	await assert.rejects(f.issue(), /report binding changed/);
	assert.equal(f.grants.length, 0);
	assert.equal(f.sent.length, 1);
});

test("a synchronous queue_update observer inserting identical text cannot steal the later native enqueue", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const gate = pauseModel(f);
	const done = f.settled();
	const other = { role: "user" as const, content: [{ type: "text" as const, text: same }], timestamp: 0 };
	let injected = false;
	try {
		await f.issue();
		await gate.entered;
		const off = f.session.subscribe(event => {
			if (event.type !== "queue_update" || injected) return;
			injected = true;
			f.session.agent.followUp(other);
		});
		await f.issue("followUp");
		off();
		assert.equal(queue(f).length, 2);
		assert.equal(queue(f)[0], other);
	} finally { gate.open(); }
	await done;
	assert.equal(f.users[1], other);
	assert.equal(f.calls(), 3);
	finished(f, 0, 1, "followUp");
	finished(f, 1, 3);
	assert.equal(f.grants.length, 2);
});

for (const scenario of ["resume", "failed", "aborted", "failed after steer"] as const) {
	test("real compaction claim: " + scenario + " closes only the reserved run", { timeout: 8000 }, async t => {
		const steer = scenario === "failed after steer";
		const outcome = steer ? "failed" : scenario;
		const { default: compactForewarn } = await import("../../mpep/compact-forewarn/index.ts");
		const { decodeWorkerTaskBoundary } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const f = await pair(t, { install(pi) {
			compactForewarn(pi);
			if (steer) pi.on("tool_result", async () => { await f.issue("steer"); });
			pi.on("session_before_compact", async ({ preparation }) => {
				entered.resolve();
				await release.promise;
				if (outcome === "aborted") return { cancel: true };
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
			});
			pi.on("input", event => {
				if (event.source === "extension" && outcome === "failed") return { action: "handled" };
			});
		} });
		f.session.sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 0 });
		assert.ok(f.session.getActiveToolNames().includes("request_compaction"));
		assert.ok(await f.negotiate());
		toolTurn(f, "request_compaction");
		// A retry leaves a signed retirement in the same mailbox. The next
		// turn has only a tool call, not a replacement assistant final.
		const backoff = scenario === "failed" ? backoffOnce(t, f) : undefined;
		const first = f.settled();
		const stopped = Promise.withResolvers<void>();
		const phases: string[] = [];
		const hints: unknown[] = [];
		f.client.onUIRequest(message => {
			const boundary = decodeWorkerTaskBoundary(String(message.message));
			if (boundary?.kind === "compaction") {
				phases.push(boundary.phase);
				if (boundary.report) hints.push({ ...boundary.report, onDisk: f.terminal(0)?.kind });
				if (boundary.phase === outcome) stopped.resolve();
			}
			return true;
		});
		await f.issue();
		if (backoff) t.mock.timers.tick(await backoff.pause());
		const done = outcome === "resume" ? first.then(() => f.settled()) : stopped.promise;
		let candidate: Buffer | undefined;
		const { mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
		const file = mailboxFile(f.slot, f.grants[0].identity);
		try {
			await Promise.all([first, entered.promise]);
			assert.deepEqual(phases, ["accepted"]);
			if (backoff) {
				assert.equal(backoff.attempts(), 2);
				assert.equal(f.inbox.candidate(f.grants[0].identity), undefined);
			}
			assert.equal(f.terminal(0), undefined);
			assert.equal(f.inbox.registeredIds().length, 1);
			assert.equal(f.calls(), steer ? 1 : 0);
			if (steer) {
				assert.equal(f.inbox.candidate(f.grants[0].identity)?.text, "answer-1");
				candidate = fs.readFileSync(file);
			}
		} finally { release.resolve(); }
		await done;
		if (candidate) assert.deepEqual(fs.readFileSync(file).subarray(0, candidate.length), candidate);
		assert.deepEqual(phases, ["accepted", outcome]);
		if (steer) assert.deepEqual(f.eligibility, [true, false]);
		if (outcome === "resume") assert.deepEqual(f.eligibility, [true, true]);
		const { reportId } = f.grants[0].identity;
		assert.deepEqual(hints, outcome === "resume" ? [] : [{ reportId, state: "published", onDisk: outcome }]);
		assert.deepEqual(f.inbox.registeredIds(), [reportId]);
		if (outcome === "resume") finished(f, 0, 1);
		else {
			const result = f.terminal(0);
			assert.equal(result?.kind, outcome);
			if (result?.kind === "failed") assert.equal(result.error, "Requested compaction did not resume the task.");
		}
	});
}

test("Pi's finally settlement after a failed post-run check cannot certify a complete candidate", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const restore = wrapMethod<object, [], Promise<boolean>>(f.session, "_handlePostAgentRun", async () => {
		throw new Error("synthetic post-run failure");
	});
	const done = f.settled();
	try { await f.issue(); await done; } finally { restore(); }
	assert.equal(f.inbox.candidate(f.grants[0].identity)?.text, "answer-1");
	assert.equal(f.terminal(0), undefined);
	assert.equal(f.calls(), 1);
});

for (const reason of ["length", "error", "aborted"] as const) {
	test("real settlement retains " + reason + " separately from success", async t => {
		const f = await pair(t);
		assert.ok(await f.negotiate());
		f.session.agent.streamFunction = model => {
			const message = f.ai.fauxAssistantMessage("incomplete");
			Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: reason });
			const events = f.ai.createAssistantMessageEventStream();
			if (reason === "length") events.push({ type: "done", reason, message });
			else {
				message.errorMessage = "synthetic diagnostic";
				events.push({ type: "error", reason, error: message });
			}
			events.end();
			return events;
		};
		const done = f.settled();
		await f.issue();
		await done;
		const result = f.terminal(0);
		assert.equal(result?.kind, reason === "error" ? "failed" : reason);
		if (result?.kind === "length") assert.equal(result.text, "incomplete");
		if (result?.kind === "failed") assert.equal(result.error, "synthetic diagnostic");
	});
}

test("the real direct approval suspends the tool; denial continues the task without publishing narration", async t => {
	const { askSupervisor } = await import("../../mpep/delete-guard/approval.ts");
	const { DirectApprovalLifetime } = await import("../../mpep/christina-mode/worker/approvals/lifetime.ts");
	const { WorkerApprovalBroker } = await import("../../mpep/christina-mode/worker/approvals/broker.ts");
	const broker = new WorkerApprovalBroker();
	const calls = new DirectApprovalLifetime();
	const requested = Promise.withResolvers<string>();
	let decision: string | undefined;
	const f = await pair(t, { ask: true, install(pi) {
		pi.on("tool_call", async (event, ctx) => {
			const result = await askSupervisor(ctx.ui, {
				toolCallId: event.toolCallId, toolName: event.toolName, cwd: root,
				command: "synthetic", reasons: ["offline"], arguments: {},
			}, ctx.signal!);
			decision = result.decision;
			return { block: true, reason: "Synthetic denial" };
		});
	} });
	f.client.onEvent(event => {
		if (event.type === "turn_start") calls.beginTurn();
		if (event.type === "tool_execution_start") calls.start(String(event.toolCallId), event.parentToolCallId);
		if (event.type === "tool_execution_end") calls.end(String(event.toolCallId), event.parentToolCallId);
	});
	f.client.onUIRequest((message, respond) => {
		const approval = broker.tryCaptureDeletePrompt(message, respond, calls);
		if (approval) requested.resolve(approval.requestId);
		return !!approval;
	});
	assert.ok(await f.negotiate());
	toolTurn(f, "ask", { question: "blocked synthetic tool" });
	const done = f.settled();
	await f.issue();
	const id = await requested.promise;
	assert.equal(broker.size, 1);
	assert.equal(f.terminal(0), undefined);
	assert.equal(f.inbox.candidate(f.grants[0].identity), undefined);
	assert.equal(f.calls(), 0);
	assert.equal((await f.client.getState()).isStreaming, true);
	await broker.decide(id, "deny", "synthetic denial", true);
	await done;
	assert.equal(broker.size, 0);
	assert.equal(decision, "deny");
	finished(f, 0, 1);
});

test("a real follow-up supersedes an unanswered Ask without confirming the waiting candidate", async t => {
	const f = await pair(t, { ask: true });
	assert.ok(await f.negotiate());
	const gate = pauseModel(f);
	toolTurn(f, "ask", { question: "still waiting" });
	const done = f.settled();
	try {
		await f.issue();
		await gate.entered;
		await f.issue("followUp");
		assert.equal(f.users.length, 1);
		assert.equal(f.terminal(0), undefined);
	} finally { gate.open(); }
	await done;
	assert.equal(f.inbox.candidate(f.grants[0].identity)?.text, "answer-1");
	assert.equal(f.terminal(0), undefined);
	finished(f, 1, 2);
});

test("loss of the foreground after admission cannot revoke the original task's ability to confirm", async t => {
	const f = await pair(t);
	assert.ok(await f.negotiate());
	const gate = pauseModel(f);
	const settled = Promise.withResolvers<void>();
	const off = f.session.subscribe(event => { if (event.type === "agent_settled") settled.resolve(); });
	t.after(off);
	try {
		await f.issue();
		await gate.entered;
		f.loseLease();
		f.client["handleClose"](null);
		assert.equal(f.terminal(0), undefined);
	} finally { gate.open(); }
	await settled.promise;
	finished(f, 0, 1);
	assert.equal(f.sent.length, 2);
});

test("only delivery of the private card reply resolves Ask; a matching ordinary steer does not", async t => {
	const { askReplyPrompt, readChildAsk } = await import("../../mpep/shared/ask.ts");
	for (const authenticated of [false, true]) {
		const f = await pair(t, { ask: true });
		assert.ok(await f.negotiate());
		const gate = pauseModel(f);
		toolTurn(f, "ask", { question: "which color?" });
		const done = f.settled();
		try {
			await f.issue();
			await gate.entered;
			const card = f.publicEvents.map(line => readChildAsk(JSON.parse(line), f.client.askChannel)).find(Boolean);
			assert.ok(card);
			const { message } = askReplyPrompt("Christina", card, "blue");
			const resume = { reportId: f.grants[0].identity.reportId, questionId: card.questionId };
			const reply = await f.client.prompt(message, "steer", undefined, undefined, undefined, undefined, undefined,
				authenticated ? resume : undefined);
			assert.deepEqual(reply, { disposition: "queued" });
			assert.equal(f.terminal(0), undefined);
		} finally { gate.open(); }
		await done;
		assert.equal(f.users.length, 2);
		assert.deepEqual(f.eligibility, [true, false, authenticated]);
		if (authenticated) finished(f, 0, 2);
		else {
			assert.equal(f.inbox.candidate(f.grants[0].identity)?.text, "answer-2");
			assert.equal(f.terminal(0), undefined);
		}
	}
});
