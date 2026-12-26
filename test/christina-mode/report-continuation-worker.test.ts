import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path, { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RunContinuation } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";
import type { ChildAsk } from "../../mpep/shared/ask.ts";
import type { ReportGrant, ReportIdentity, TerminalReport } from "../../mpep/christina-mode/storage/report-mailbox.ts";

const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const root = resolve("vb-test", "memory-only-" + crypto.randomUUID());
const owner = { storageKey: "main-00112233", mainSessionId: "synthetic-main", workerId: "w1" };
const archive = join(root, "cache", "sessions", owner.storageKey);
const slot = join(archive, "workers", owner.workerId);
const sessionId = "synthetic-worker";
const file = join(slot, sessionId + ".jsonl");

/** The launch header, registrations and worker mailboxes are memory only.
 * Real descriptors are read-only for module loading. No cleanup touches disk. */
function memoryFiles(t: TestContext) {
	const nodes = new Map<string, { ino: bigint; directory: boolean; data: Buffer<ArrayBuffer> }>();
	function add(name: string, body?: string) {
		const node = { ino: BigInt(nodes.size + 1), directory: body === undefined, data: Buffer.from(body ?? "") };
		nodes.set(name, node);
		return node;
	}
	for (const name of [root, join(root, "cache"), join(root, "cache", "sessions"), archive, join(archive, "workers"), slot]) add(name);
	add(file, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root }) + "\n");
	let inode = 200n;
	const handles = new Map<number, { node: ReturnType<typeof add>; cursor: number }>();
	let serial = 0;
	const stat = (node: ReturnType<typeof add>, bigint = true) => ({
		dev: 7n, ino: node.ino, birthtimeNs: 1n, nlink: 1n, size: bigint ? BigInt(node.data.length) : node.data.length,
		isDirectory: () => node.directory, isFile: () => !node.directory,
	});
	const { lstatSync, openSync, readSync, fstatSync, closeSync, readdirSync } = fs;
	t.mock.method(fs, "readdirSync", (dir: string, options: { encoding: "utf8" }) => {
		if (dir !== archive) return readdirSync(dir, options);
		return [...nodes.keys()].filter(name => path.dirname(name) === archive).map(name => path.basename(name));
	});
	t.mock.method(fs, "lstatSync", (name: string, opts: fs.StatOptions) => {
		const node = nodes.get(name);
		if (node) return stat(node);
		if (typeof name === "string" && name.startsWith(root + path.sep)) {
			if (opts?.throwIfNoEntry === false) return;
			throw Object.assign(new Error("No memory file"), { code: "ENOENT" });
		}
		return lstatSync(name, opts);
	});
	t.mock.method(fs, "openSync", (name: string, flags: string | number) => {
		let node = nodes.get(name);
		if (flags === "wx" && name.startsWith(archive + path.sep)) {
			assert.ok(!node);
			node = add(name, "");
			node.ino = ++inode;
		}
		if (!node) {
			assert.ok(flags === "r" || flags === fs.constants.O_RDONLY, "unexpected disk write");
			return openSync(name, flags);
		}
		const fd = --serial;
		handles.set(fd, { node, cursor: 0 });
		return fd;
	});
	t.mock.method(fs, "fstatSync", (fd: number, opts: fs.StatOptions) =>
		handles.has(fd) ? stat(handles.get(fd)!.node, !!opts?.bigint) : fstatSync(fd, opts));
	t.mock.method(fs, "readSync", (fd: number, buf: Buffer, offset: number, n: number, pos: number | null) => {
		const handle = handles.get(fd);
		if (!handle) return readSync(fd, buf, offset, n, pos);
		const start = pos ?? handle.cursor;
		const count = handle.node.data.copy(buf, offset, start, start + n);
		if (pos === null) handle.cursor += count;
		return count;
	});
	t.mock.method(fs, "writeSync", (fd: number, buf: Buffer, offset: number, n: number, pos: number) => {
		const handle = handles.get(fd);
		assert.ok(handle && !handle.node.directory);
		const node = handle.node;
		if (node.data.length < pos + n) node.data = Buffer.concat([node.data, Buffer.alloc(pos + n - node.data.length)]);
		return buf.copy(node.data, pos, offset, offset + n);
	});
	t.mock.method(fs, "fsyncSync", (fd: number) => assert.ok(handles.has(fd)));
	t.mock.method(fs, "closeSync", (fd: number) => { if (!handles.delete(fd)) closeSync(fd); });
	t.mock.method(fs, "writeFileSync", (fd: number, value: string | Buffer) => {
		const handle = handles.get(fd);
		assert.ok(handle && !handle.node.directory);
		handle.node.data = Buffer.from(value);
	});
	t.mock.method(fs, "renameSync", (from: string, to: string) => {
		const node = nodes.get(from);
		assert.ok(node && to.startsWith(archive + path.sep) && from === to + ".part");
		nodes.set(to, node);
		nodes.delete(from);
	});
}

function isolate(t: TestContext) {
	const { env, argv } = process;
	const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TEMP: root, TMP: root, JITI_FS_CACHE: "false",
	};
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		process.env = env;
		process.argv = argv;
		Object.defineProperty(process, "stdin", stdin);
	});
	const forbidden = () => assert.fail("unexpected external I/O");
	t.mock.method(globalThis, "fetch", forbidden);
	for (const method of ["rm", "unlink", "rmdir"] as const) {
		t.mock.method(fs, method, forbidden);
		t.mock.method(fs.promises, method, forbidden);
	}
	t.mock.method(net, "createConnection", forbidden);
	t.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
		unref() {}, close() {}, address: () => ({ port: 12345 }),
		listen(this: EventEmitter) { queueMicrotask(() => this.emit("listening")); },
	}));
	for (const key of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"] as const) {
		t.mock.method(childProcess, key, forbidden);
	}
	for (const key of ["mkdirSync", "appendFileSync", "rmSync", "unlinkSync", "rmdirSync"] as const) {
		t.mock.method(fs, key, forbidden);
	}
	t.mock.method(process, "exit", forbidden);
	memoryFiles(t);
	syncBuiltinESMExports();
}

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

type Reply = { text: string; tool?: "ask" | "subagent" | "request_compaction"; input?: number; output?: number; error?: string };
const notice = () => ({ customType: "synthetic-notice", display: false, content: "memory child result", details: {} });

async function worker(t: TestContext, bundle: boolean) {
	isolate(t);
	const input = new PassThrough();
	Object.defineProperty(process, "stdin", { configurable: true, value: input });
	process.argv = [process.execPath, join(dist, bundle ? "bundle/cli.js" : "cli.js"), "--mode", "rpc"];
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	assert.equal(sdk.VERSION, "1.11.0");
	const ai = await import("@earendil-works/pi-ai");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { ReportInbox } = await import("../../mpep/christina-mode/storage/report-handoff.ts");
	const { collectReport } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { reportNotice } = await import("../../mpep/christina-mode/worker/control/completion.ts");
	const { WorkerQuestions } = await import("../../mpep/christina-mode/worker/control/ask.ts");
	const { registerWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const { workerReportReceiver } = await import("../../mpep/christina-mode/worker/reports/receiver.ts");
	const { reportLaunchKey, HANDOFF_COMMAND, REPORT_NOTICE, HANDOFF_NOTICE } =
		await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	const { registerSubagentSources } = await import("../../mpep/shared/subagent-continuation.ts");
	const { createAskChannel, askChildEnv, readChildAsk } = await import("../../mpep/shared/ask.ts");
	const { Type } = await import("typebox");
	const { installAsk } = await import("../../mpep/ask/runtime.ts");
	const { default: forewarn } = await import("../../mpep/compact-forewarn/index.ts");
	const { wrapMethod } = await import("../../mpep/shared/method-wrappers.ts");
	const channel = createAskChannel();
	const ask = askChildEnv(channel);
	Object.assign(process.env, ask);
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = sdk.SettingsManager.inMemory({
		packages: [], cacheWarming: "off", compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 },
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
	});
	const token = crypto.randomBytes(32).toString("hex");
	const instanceId = crypto.randomUUID();
	const state = {
		current: true, attached: true, branch: true, drop: "", reads: 0, onDrop: undefined as (() => void) | undefined,
		preparing: undefined as (() => void | Promise<void>) | undefined,
		starting: undefined as (() => void) | undefined,
		consume: undefined as (() => void) | undefined,
	};
	const receiver = workerReportReceiver(input, reportLaunchKey(token), {
		instanceId: () => instanceId, slot, archive: "synthetic-archive",
	});
	const guards: Array<{ guard: object; read(): void }> = [];
	const starts: object[] = [];
	const prepared: object[] = [];
	const cuts: string[] = [];
	let run!: RunContinuation;
	const register = (pi: ExtensionAPI) => {
		// Real tool execution and source capture, but no child and no result I/O.
		const tool = sdk.defineTool({
			name: "subagent", label: "memory", description: "Memory source recorder",
			parameters: Type.Object({}),
			async execute(_id, _args, _signal, _update, ctx) {
				const capture = record(this, ctx);
				assert.ok(capture);
				const guard = {};
				let unread = true;
				capture(guard, {
					instanceId: "child", sessionId: "child-session", dispatchId: crypto.randomUUID(), runRef: "memory",
				}, () => unread);
				guards.push({ guard, read() { unread = false; } });
				return { content: [{ type: "text" as const, text: "recorded" }], details: {} };
			},
		});
		const record = registerSubagentSources(tool);
		pi.registerTool(tool);
		installAsk(pi, () => assert.fail("no widget in RPC"), ask);
		registerWorkerTaskBoundaries(pi, receiver, undefined, submit => { run = submit; });
		pi.on("before_agent_start", async event => {
			if (event.messageType !== "custom") return;
			prepared.push(event.message);
			await state.preparing?.();
		});
		pi.on("agent_start", () => { state.starting?.(); });
		pi.on("message_start", event => {
			if (event.message.role !== "custom") return;
			starts.push(event.message);
			state.consume?.();
		});
		pi.on("session_before_compact", ({ preparation }) => {
			const { firstKeptEntryId, tokensBefore } = preparation;
			return { compaction: { firstKeptEntryId, tokensBefore, summary: "memory summary" } };
		});
		pi.on("session_compact", event => { cuts.push(event.reason + ":" + event.willRetry); });
	};
	const loader = new sdk.DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, extensionFactories: [forewarn, register],
		noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
	});
	const extensions = await loader["loadFinalExtensionSet"]([], undefined);
	assert.deepEqual(extensions.errors, []);
	loader["extensionsResult"] = extensions;
	const manager = sdk.SessionManager.inMemory(root, { id: sessionId });
	Object.assign(manager, { getSessionFile: () => file, getSessionDir: () => slot });
	const { session } = await sdk.createAgentSession({
		cwd: root, agentDir: root, resourceLoader: loader, sessionManager: manager,
		modelRuntime, settingsManager, model: faux.getModel(), noTools: "builtin",
	});
	const calls: Array<{ report: string | null | undefined; text: string; context: string }> = [];
	const replies: Reply[] = [];
	const client = new ChristinaRpcClient(root, [], ask);
	session.agent.streamFunction = async (model, context) => {
		const reply = replies.shift();
		calls.push({ report: client.reportTask, text: reply?.text ?? "unexpected", context: JSON.stringify(context.messages) });
		assert.ok(reply);
		const reason = reply.tool ? "toolUse" : reply.error ? "error" : reply.input ? "length" : "stop";
		const args: Record<string, string> = reply.tool === "ask" ? { question: reply.text } : {};
		const message = ai.fauxAssistantMessage(reply.tool ? ai.fauxToolCall(reply.tool, args) : reply.text, {
			stopReason: reason, errorMessage: reply.error,
		});
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
		const input = reply.input ?? 32;
		const output = reply.output ?? (reply.input ? 16384 : 10);
		message.usage = { ...message.usage, input, output, totalTokens: input + output };
		const stream = ai.createAssistantMessageEventStream();
		if (reason === "error") stream.push({ type: "error", reason, error: message });
		else stream.push({ type: "done", reason, message });
		stream.end();
		return stream;
	};

	// The real report registration, descriptor checks, seals and receive
	// transaction run over memory files. Downstream stores only record.
	const store = { archiveDirectory: archive, ids: () => ["w1"], nameOf: () => "memory", assertOpen() {} };
	const inbox = new ReportInbox(store as unknown as ConstructorParameters<typeof ReportInbox>[0], owner);
	const registered = t.mock.method(inbox, "register");
	const cancelled: string[] = [];
	t.mock.method(inbox, "cancelUndispatched", (id: ReportIdentity) => cancelled.push(id.reportId));
	const grants = () => registered.mock.calls.map(call => call.result!);
	const outputs = new Map<string, string>();
	const unread = new Map<string, { id: string }>();
	Object.assign(inbox, {
		outputs: {
			planReport: (_worker: string, report: string, floor: bigint) => (floor + 1n).toString(16).padStart(16, "0") + "-" + report,
			persistReport(_worker: string, value: { text: string }, outputId: string, verify: () => void) {
				verify();
				outputs.set(outputId, value.text);
				return { outputId, totalLength: value.text.length };
			},
		},
		unread: {
			persist(events: { id: string }[]) {
				for (const event of events) {
					assert.ok(!unread.has(event.id));
					unread.set(event.id, event);
				}
			},
			readHandoff: (_worker: string, id: string) => unread.get(id),
		},
	});
	const terminal = (grant: ReportGrant) => collectReport(slot, grant)?.terminal;
	const seals = () => grants().filter(grant => !!terminal(grant)).length;
	const controls: string[] = [];
	const delayed: string[] = [];
	let down = 0;
	const proc = {
		exitCode: null, signalCode: null,
		stdin: {
			writable: true,
			write(line: string, callback: () => void) {
				if (JSON.parse(line).type === HANDOFF_COMMAND) {
					const phase = ["verify", "grant", "confirmation"][down++];
					controls.push(phase);
					if (state.drop === phase) {
						delayed.push(line);
						state.onDrop?.();
						callback();
						return true;
					}
				}
				input.write(line);
				callback();
				return true;
			},
		},
	};
	Object.assign(client, {
		proc, alive: true, treeChannel: { proc, pages: { sessionId, instanceId } },
		guardChannel: { token, admission: "registered", ready: true, offersReports: true },
		abortQueue: { binding: { sessionId }, receive: () => false },
	});
	const cards: Array<{ request: ChildAsk; report: string | null | undefined }> = [];
	const bridge = {
		signal: new AbortController().signal,
		register(request: ChildAsk) {
			cards.push({ request, report: client.reportTask });
			return () => {};
		},
	};
	const snapshots: string[] = [];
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
			const event = JSON.parse(line);
			if (event.type === "agent_settled") snapshots.push(event.report?.state);
			if (event.type === "extension_ui_request" && event.message?.startsWith(REPORT_NOTICE + HANDOFF_NOTICE)) {
				state.reads++;
			}
			const card = readChildAsk(event, channel);
			if (card) {
				const questions = new WorkerQuestions({
					client, sessionId, workerId: owner.workerId, bridge, lookup: () => bridge,
					dispatch: (_text, signal, send) => send(client, signal),
					retire() {}, resuming() {},
				});
				assert.ok(questions.register(card));
			}
			client["handleData"](line);
		},
	};
	const rpc = compileFunction("return (" + sdk.runRpcMode.toString() + ")", Object.keys(imports))(...Object.values(imports));
	const host = Object.create(sdk.AgentSessionRuntime.prototype, {
		session: { value: session }, takeUnreportedDiagnostics: { value: () => [] },
		dispose: { value: async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		} },
	});
	await Promise.race([bound.promise, rpc(host)]);
	assert.ok(await client.negotiateReports({
		...owner, sessionId, sessionFile: file, archive: "synthetic-archive", inbox,
		current: () => state.current, attached: () => state.attached, captureOriginBranch: () => () => state.branch,
		receiveReport(identity, boundary) {
			let result: TerminalReport | undefined;
			const event = inbox.receive(identity, (value, output) => {
				result = value;
				return reportNotice(owner.workerId, value, output);
			}, boundary);
			if (event && result) return { terminal: result, wake: () => assert.fail("no wake") };
		},
	}, undefined, () => true));
	assert.ok(client["reports"]?.supportsHandoff);
	async function idle() {
		await session.waitForIdle();
		await new Promise<void>(resolve => setImmediate(resolve));
		await session.waitForIdle();
	}
	async function send(text: string) {
		await client.prompt(text, "followUp", undefined, 2500);
		await idle();
	}
	function receive(text: string) {
		const result = client.collectReport("settled")?.terminal;
		assert.equal(result?.kind, "finished");
		assert.equal(result.boundary, "settled");
		assert.equal(result.text, text);
		assert.equal(client.collectReport("settled"), undefined);
	}
	async function begin() {
		const at = grants().length;
		replies.push({ tool: "subagent", text: "record" }, { text: "first" });
		await send("A");
		assert.equal(grants().length, at + 1);
		receive("first");
		const source = guards.at(-1)!;
		assert.ok(source);
		return { at, source, first: grants()[at], calls: calls.length, seals: seals(), notices: unread.size };
	}
	function submit(guard: object, signal?: AbortSignal) {
		down = 0;
		return run([guard], notice(), signal);
	}
	return {
		session, input, client, state, starts, prepared, grants, snapshots, guards, controls, cancelled, delayed, cuts,
		history: () => manager.getBranch().filter(item => item.type === "custom_message").length,
		terminal, seals, outputs, unread, replies, calls, cards, submit, begin, send, receive, idle, wrapMethod,
		async close() {
			input.end();
			assert.equal(await exited.promise, 0);
			await modelRuntime.dispose();
		},
	};
}

for (const bundle of [true, false]) {
	test("private continuation on Pi 1.11.0 " + (bundle ? "bundle" : "dist"), { timeout: 45_000 }, async t => {
		const f = await worker(t, bundle);
		try {
			await t.test("real custom start consumes only after confirmation; two independent final seals", async () => {
				const a = await f.begin();
				const before = f.starts.length;
				f.state.consume = a.source.read;
				f.replies.push({ text: "employee final" });
				assert.equal(await f.submit(a.source.guard), "claimed");
				f.state.consume = undefined;
				assert.equal(f.starts.length, before + 1);
				assert.equal(f.starts.at(-1), f.prepared.at(-1));
				assert.deepEqual(f.controls, ["verify", "grant", "confirmation"]);
				assert.equal(f.state.reads, 3, "one request, one verification, one real take");
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.calls.at(-1)?.report, f.grants()[a.at + 1].identity.reportId);
				assert.ok(f.calls.at(-1)?.context.includes("memory child result"));
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("employee final");
				assert.equal(f.unread.size, a.notices + 1);
				assert.deepEqual([...f.outputs.values()], ["first", "employee final"]);
				assert.equal(f.terminal(a.first)?.kind, "finished");
				assert.equal(await f.submit(a.source.guard), "unavailable");
				assert.equal(f.calls.length, a.calls + 1);
			});

			await t.test("new Ask belongs to R2; parked text is not a seal and the old card cannot answer again", async () => {
				const at = f.grants().length;
				f.replies.push({ tool: "subagent", text: "record" }, { tool: "ask", text: "Same question?" }, { text: "A waiting" });
				await f.send("A with ask");
				const old = f.cards.at(-1)!;
				assert.equal(old.report, f.grants()[at].identity.reportId);
				assert.equal(f.snapshots.at(-1), "waiting");
				assert.equal(f.terminal(f.grants()[at]), undefined);
				const source = f.guards.at(-1)!;
				assert.equal(await f.submit(source.guard), "unavailable");
				f.replies.push({ text: "first after answer" });
				assert.equal(await old.request.deliver("answer one"), "started");
				await f.idle();
				f.receive("first after answer");
				const before = f.seals();
				const start = f.calls.length;
				f.replies.push({ tool: "ask", text: "Same question?" }, { text: "R2 waiting" });
				assert.equal(await f.submit(source.guard), "claimed");
				const next = f.cards.at(-1)!;
				const r2 = f.grants()[at + 1];
				assert.equal(next.report, r2.identity.reportId);
				assert.notEqual(old.request.card.questionId, next.request.card.questionId);
				assert.equal(f.snapshots.at(-1), "waiting");
				assert.equal(f.seals(), before);
				assert.equal(f.client.collectReport("settled"), undefined);
				await assert.rejects(old.request.deliver("stale reply"), /no longer active/);
				await assert.rejects(f.client.prompt("stale reply", "steer", undefined, 1000, undefined, undefined, undefined, {
					reportId: old.report!, questionId: old.request.card.questionId,
				}), /original report task is not active/);
				assert.equal(f.calls.length, start + 2);
				f.replies.push({ text: "R2 after answer" });
				assert.equal(await next.request.deliver("answer two"), "started");
				await f.idle();
				assert.equal(f.calls.length, start + 3);
				assert.ok(f.calls.slice(start).every(call => call.report === next.report));
				assert.ok(f.calls.at(-1)?.context.includes(next.request.card.questionId));
				assert.ok(f.calls.at(-1)?.context.includes("answer two"));
				assert.ok(!f.calls.at(-1)?.context.includes("stale reply"));
				f.receive("R2 after answer");
				assert.equal(f.seals(), before + 1);
				assert.equal(f.grants().length, at + 2);
			});

			for (const mode of ["provider retry", "overflow retry", "native supplement"]) {
				await t.test(mode + " stays on the same R2", async () => {
					const a = await f.begin();
					const previous = f.cuts.length;
					const attempt = mode === "provider retry"
						? { text: "provider failure", error: "503 Service Unavailable" }
						: { text: "truncated", input: 100000, output: mode === "overflow retry" ? 16383 : 16384 };
					f.replies.push(attempt, { text: "final after recovery" });
					assert.equal(await f.submit(a.source.guard), "claimed");
					await f.idle();
					if (mode !== "provider retry") {
						assert.deepEqual(f.cuts.slice(previous), [mode === "overflow retry" ? "overflow:true" : "threshold:false"]);
					}
					assert.equal(f.calls.length, a.calls + 2);
					const r2 = f.grants()[a.at + 1];
					assert.ok(f.calls.slice(a.calls).every(call => call.report === r2.identity.reportId));
					assert.equal(f.grants().length, a.at + 2);
					assert.equal(f.seals(), a.seals + 1);
					f.receive("final after recovery");
				});
			}

			await t.test("same ordinary custom remains ordinary; copied and read guards get no grant", async () => {
				const a = await f.begin();
				assert.equal(await f.submit({ ...a.source.guard }), "unavailable");
				a.source.read();
				assert.equal(await f.submit(a.source.guard), "unavailable");
				assert.equal(f.calls.length, a.calls);
				f.replies.push({ text: "ordinary local result" });
				await f.session.sendCustomMessage(notice(), { triggerTurn: true, deliverAs: "steer" });
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.calls.at(-1)?.report, null);
				assert.equal(f.grants().length, a.at + 1);
				assert.equal(f.seals(), a.seals);
				assert.equal(f.unread.size, a.notices);
			});

			for (const cut of ["read in preparation", "abort in preparation", "prepared copy", "copy at take", "read at start", "branch at start"]) {
				await t.test(cut + " cannot enter the model", async () => {
					const a = await f.begin();
					const abort = new AbortController();
					const count = f.starts.length;
					const history = f.history();
					const calls = f.controls.length;
					let restore: (() => void) | undefined;
					if (cut === "read in preparation") f.state.preparing = a.source.read;
					if (cut === "abort in preparation") f.state.preparing = () => abort.abort();
					if (cut === "read at start") f.state.starting = a.source.read;
					if (cut === "branch at start") f.state.starting = () => {
						f.state.branch = false;
						setImmediate(() => abort.abort());
					};
					if (cut === "copy at take") {
						type Event = { type: string; message?: { role: string } };
						restore = f.wrapMethod<object, [Event], Promise<void>>(
							f.session.agent, "processEvents", (next, event) => {
								if (event.type !== "message_start" || event.message?.role !== "custom") return next(event);
								return next({ ...event, message: { ...event.message } });
							},
						);
					}
					if (cut === "prepared copy") {
						restore = f.wrapMethod<object, [object], Promise<{ role?: string }[]>>(
							f.session, "_prepareRun", async (next, trigger) => {
								const messages = await next(trigger);
								return messages.map(msg => msg.role === "custom" ? { ...msg } : msg);
							},
						);
					}
					try {
						const result = await f.submit(a.source.guard, abort.signal);
						assert.equal(result, cut === "branch at start" ? "unconfirmed" : "withdrawn");
					} finally {
						restore?.();
						f.state.starting = f.state.preparing = undefined;
						f.state.branch = true;
					}
					assert.deepEqual(f.controls.slice(calls), ["verify", "grant"]);
					assert.equal(f.starts.length, count);
					assert.equal(f.history(), history);
					assert.equal(f.grants().length, a.at + 2);
					assert.equal(f.calls.length, a.calls);
					assert.equal(f.seals(), a.seals);
					assert.equal(f.unread.size, a.notices);
				});
			}

			await t.test("B already took over: no new grant and no independent call for A", async () => {
				const a = await f.begin();
				f.replies.push({ text: "B only" });
				await f.send("B");
				assert.equal(await f.submit(a.source.guard), "unavailable");
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("B only");
			});

			await t.test("B arriving during before_agent_start keeps its original preflight and runs exactly once", async () => {
				const a = await f.begin();
				const entered = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				const count = f.starts.length;
				f.state.preparing = () => { entered.resolve(); return resume.promise; };
				const attempt = f.submit(a.source.guard);
				await entered.promise;
				f.replies.push({ text: "B after preemption" });
				const b = f.send("B during preparation");
				await new Promise<void>(resolve => setImmediate(resolve));
				resume.resolve();
				f.state.preparing = undefined;
				assert.equal(await attempt, "withdrawn");
				await b;
				assert.equal(f.starts.length, count);
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.grants().length, a.at + 3);
				assert.equal(f.calls.at(-1)?.report, f.grants()[a.at + 2].identity.reportId);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("B after preemption");
			});

			await t.test("lost confirmation expires negatively; the late frame cannot authorize a model or block B", async () => {
				const a = await f.begin();
				const before = f.starts.length;
				const cancelled = f.cancelled.length;
				f.state.drop = "confirmation";
				assert.equal(await f.submit(a.source.guard), "unconfirmed");
				f.state.drop = "";
				assert.equal(f.session.isIdle, true);
				assert.equal(f.starts.length, before);
				assert.equal(f.calls.length, a.calls);
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.seals(), a.seals);
				assert.equal(f.cancelled.length, cancelled);
				assert.equal(f.delayed.length, 1);
				f.input.write(f.delayed.shift()!);
				assert.equal(await f.submit(a.source.guard), "unavailable");
				f.replies.push({ text: "B ignores late confirmation" });
				await f.send("B after lost confirmation");
				assert.equal(f.grants().length, a.at + 3);
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("B ignores late confirmation");
			});

			await t.test("explicit compaction holds R2 and resumes it without a third registration", async () => {
				const a = await f.begin();
				const snapshots = f.snapshots.length;
				const cuts = f.cuts.length;
				f.replies.push({ tool: "request_compaction", text: "compact" }, { text: "after explicit compaction" });
				assert.equal(await f.submit(a.source.guard), "claimed");
				await f.idle();
				assert.deepEqual(f.cuts.slice(cuts), ["manual:false"]);
				assert.deepEqual(f.snapshots.slice(snapshots), ["waiting", "published"]);
				assert.equal(f.calls.length, a.calls + 2);
				assert.equal(f.grants().length, a.at + 2);
				assert.ok(f.calls.slice(a.calls).every(call => call.report === f.grants()[a.at + 1].identity.reportId));
				assert.equal(f.seals(), a.seals + 1);
				f.receive("after explicit compaction");
			});

			await t.test("B can preempt an unresolved receipt without waiting for the deadline", async () => {
				const a = await f.begin();
				const before = f.cancelled.length;
				f.state.drop = "confirmation";
				const written = Promise.withResolvers<void>();
				f.state.onDrop = written.resolve;
				const attempt = f.submit(a.source.guard);
				await written.promise;
				f.state.onDrop = undefined;
				f.state.drop = "";
				assert.equal(f.calls.length, a.calls);
				f.replies.push({ text: "B after take" });
				const b = f.send("new task B");
				assert.equal(await attempt, "unconfirmed");
				await b;
				f.input.write(f.delayed.shift()!);
				assert.equal(f.cancelled.length, before);
				assert.equal(f.grants().length, a.at + 3);
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.calls.at(-1)?.report, f.grants()[a.at + 2].identity.reportId);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("B after take");
			});

			await t.test("stale source during the private round trip cannot be consumed or revived", async () => {
				const a = await f.begin();
				const controller = new AbortController();
				const before = f.history();
				const cancelled = f.cancelled.length;
				f.state.drop = "confirmation";
				f.state.onDrop = () => {
					a.source.read();
					controller.abort();
				};
				assert.equal(await f.submit(a.source.guard, controller.signal), "unconfirmed");
				f.state.drop = "";
				f.state.onDrop = undefined;
				f.input.write(f.delayed.shift()!);
				assert.equal(f.history(), before);
				assert.equal(f.cancelled.length, cancelled);
				assert.equal(f.calls.length, a.calls);
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.seals(), a.seals);
			});

			await t.test("one live preparation excludes a duplicate and a real session abort stops it", async () => {
				const a = await f.begin();
				const entered = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				const before = f.history();
				f.state.preparing = () => { entered.resolve(); return resume.promise; };
				const original = f.submit(a.source.guard);
				await entered.promise;
				assert.equal(await f.submit(a.source.guard), "unavailable");
				const abort = f.session.abort();
				resume.resolve();
				f.state.preparing = undefined;
				await abort;
				assert.equal(await original, "withdrawn");
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.calls.length, a.calls);
				assert.equal(f.history(), before);
				assert.equal(f.seals(), a.seals);
			});

			await t.test("late grant after B starts is not a delivery or reason to resend A", async () => {
				const a = await f.begin();
				const before = f.history();
				const written = Promise.withResolvers<void>();
				f.state.drop = "grant";
				f.state.onDrop = written.resolve;
				const attempt = f.submit(a.source.guard);
				await written.promise;
				f.state.onDrop = undefined;
				f.state.drop = "";
				f.replies.push({ text: "B after delayed grant" });
				await f.send("B before grant");
				assert.equal(await attempt, "unconfirmed");
				f.input.write(f.delayed.shift()!);
				assert.equal(f.history(), before);
				assert.equal(f.calls.length, a.calls + 1);
				assert.equal(f.grants().length, a.at + 3);
				assert.equal(f.seals(), a.seals + 1);
				f.receive("B after delayed grant");
			});

			await t.test("loss of the foreground owner before take fails closed", async () => {
				const a = await f.begin();
				const before = f.history();
				const controller = new AbortController();
				const controls = f.controls.length;
				f.state.starting = () => {
					f.state.current = false;
					setImmediate(() => controller.abort());
				};
				assert.equal(await f.submit(a.source.guard, controller.signal), "unconfirmed");
				assert.deepEqual(f.controls.slice(controls), ["verify", "grant"]);
				assert.equal(f.history(), before);
				assert.equal(f.grants().length, a.at + 2);
				assert.equal(f.seals(), a.seals);
				assert.equal(f.calls.length, a.calls);
				assert.equal(f.client["reports"]?.supportsHandoff, false);
			});
		} finally { await f.close(); }
	});
}
