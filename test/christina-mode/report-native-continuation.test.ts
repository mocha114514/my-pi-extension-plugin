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
import type { ReportInbox } from "../../mpep/christina-mode/storage/report-handoff.ts";
import type { ReportGrant, ReportIdentity } from "../../mpep/christina-mode/storage/report-mailbox.ts";

const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const root = resolve("vb-test", "memory-only-" + crypto.randomUUID());
const owner = { storageKey: "main-00112233", mainSessionId: "synthetic-main", workerId: "w1" };
const archive = join(root, owner.storageKey);
const slot = join(archive, "workers", owner.workerId);
const sessionId = "synthetic-worker";
const file = join(slot, sessionId + ".jsonl");

/** Only the launch header and the preallocated worker mailboxes exist.
 * Real descriptors are read-only for module loading. No cleanup touches disk. */
function memoryFiles(t: TestContext) {
	const nodes = new Map<string, { ino: bigint; directory: boolean; data: Buffer<ArrayBuffer> }>();
	function add(name: string, body?: string) {
		const node = { ino: BigInt(nodes.size + 1), directory: body === undefined, data: Buffer.from(body ?? "") };
		nodes.set(name, node);
		return node;
	}
	for (const name of [archive, join(archive, "workers"), slot]) add(name);
	add(file, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root }) + "\n");
	const handles = new Map<number, { node: ReturnType<typeof add>; cursor: number }>();
	let serial = 0;
	const stat = (node: ReturnType<typeof add>, bigint = true) => ({
		dev: 7n, ino: node.ino, birthtimeNs: 1n, nlink: 1n, size: bigint ? BigInt(node.data.length) : node.data.length,
		isDirectory: () => node.directory, isFile: () => !node.directory,
	});
	const { lstatSync, openSync, readSync, fstatSync, closeSync } = fs;
	t.mock.method(fs, "lstatSync", (name: string, opts: fs.StatOptions) => {
		const node = nodes.get(name);
		return node ? stat(node) : lstatSync(name, opts);
	});
	t.mock.method(fs, "openSync", (name: string, flags: string | number) => {
		const node = nodes.get(name);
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
	return (name: string) => add(name, "");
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
	t.mock.method(net, "createConnection", forbidden);
	t.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
		unref() {}, close() {}, address: () => ({ port: 12345 }),
		listen(this: EventEmitter) { queueMicrotask(() => this.emit("listening")); },
	}));
	for (const key of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"] as const) {
		t.mock.method(childProcess, key, forbidden);
	}
	for (const key of ["mkdirSync", "writeFileSync", "appendFileSync", "renameSync", "rmSync", "unlinkSync", "rmdirSync"] as const) {
		t.mock.method(fs, key, forbidden);
	}
	t.mock.method(process, "exit", forbidden);
	const allocate = memoryFiles(t);
	syncBuiltinESMExports();
	return allocate;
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

type Hooks = {
	resume?(notice: string): void;
	waiting?(): void;
	input?(): Promise<{ action: "handled" } | void>;
	preparing?(): void;
	compacted?(): Promise<void>;
};

async function worker(t: TestContext, bundle: boolean) {
	const allocate = isolate(t);
	const input = new PassThrough();
	Object.defineProperty(process, "stdin", { configurable: true, value: input });
	const helper = resolve("mpep/christina-mode/index.ts");
	const guardEntry = resolve("mpep/christina-mode/worker/managed-guard.ts");
	const forewarn = resolve("mpep/compact-forewarn/index.ts");
	const args = ["--mode", "rpc", "--session-dir", slot, "--session", file, "-e", forewarn, "-e", helper, "--extension", guardEntry];
	process.argv = [process.execPath, join(dist, bundle ? "bundle/cli.js" : "cli.js"), ...args];
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	const ai = await import("@earendil-works/pi-ai");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { WorkerGuardChannel, GUARD_TOKEN_ENV } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { REPORT_ENV } = await import("../../mpep/christina-mode/worker/reports/protocol.ts");
	const { reportArchive } = await import("../../mpep/christina-mode/worker/reports/archive.ts");
	const mail = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { reportPin, statReportPath } = await import("../../mpep/christina-mode/storage/report-files.ts");
	const { COMPACTION_HANDOFF } = await import("../../mpep/shared/compaction-request.ts");
	const { decodeWorkerTaskBoundary } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const { createAskChannel, askChildEnv, readChildAsk } = await import("../../mpep/shared/ask.ts");
	const { installAsk } = await import("../../mpep/ask/runtime.ts");
	const ask = askChildEnv(createAskChannel());
	assert.equal(sdk.VERSION, "1.11.0");
	const guard = new WorkerGuardChannel();
	guard.setApprovalRequired(true);
	Object.assign(process.env, {
		MPEP_CHRISTINA_WORKER: "1", MPEP_DELETE_GUARD_CHILD: "1", ...ask,
		[GUARD_TOKEN_ENV]: guard.token, [REPORT_ENV]: "1",
	});
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 }, retry: { enabled: false },
	});
	const model = faux.getModel();
	assert.equal(model.contextWindow, 128000);
	assert.equal(model.maxTokens, 16384);
	const hooks: Hooks = {};
	const cards: import("../../mpep/shared/ask.ts").AskCard[] = [];
	const inputs: string[] = [];
	const phases: string[] = [];
	const handoffs: string[] = [];
	const cuts: string[] = [];
	let plugin!: ExtensionAPI;
	const loader = new sdk.DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, extensionFactories: [pi => {
			plugin = pi;
			installAsk(pi, () => assert.fail("No widget in RPC"), ask);
			pi.events.on(COMPACTION_HANDOFF, value => {
				const signal = value as { kind: string; text: string };
				handoffs.push(signal.kind);
				if (signal.kind === "resume") hooks.resume?.(signal.text);
			});
			pi.on("input", event => {
				inputs.push(event.source);
				if (event.source === "extension") return hooks.input?.();
			});
			pi.on("before_agent_start", () => { hooks.preparing?.(); });
			pi.on("session_before_compact", ({ preparation }) => {
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "memory summary" } };
			});
			pi.on("session_compact", event => {
				cuts.push(event.reason + ":" + event.willRetry);
				return hooks.compacted?.();
			});
		}],
	});
	const extensions = await loader["loadFinalExtensionSet"]([forewarn, helper, guardEntry], undefined);
	assert.deepEqual(extensions.errors, []);
	loader["extensionsResult"] = extensions;
	const manager = sdk.SessionManager.inMemory(root, { id: sessionId });
	manager.appendMessage({ role: "user", content: "earlier context", timestamp: 0 });
	Object.assign(manager, { getSessionFile: () => file, getSessionDir: () => slot });
	const { session } = await sdk.createAgentSession({
		cwd: root, agentDir: root, resourceLoader: loader, sessionManager: manager,
		modelRuntime, settingsManager, model, noTools: "builtin",
	});
	const calls: string[] = [];
	const replies: Array<{ text: string; input?: number; output?: number; tool?: string; error?: string }> = [];
	session.agent.streamFunction = async m => {
		const reply = replies.shift();
		calls.push(reply?.text ?? "unexpected model call");
		assert.ok(reply, "unexpected model call");
		const reason = reply.tool ? "toolUse" : reply.error ? "error" : reply.input ? "length" : "stop";
		const args: Record<string, string> = reply.tool === "ask" ? { question: "Synthetic question?" } : {};
		const message = ai.fauxAssistantMessage(reply.tool ? ai.fauxToolCall(reply.tool, args) : reply.text, {
			stopReason: reason, errorMessage: reply.error,
		});
		Object.assign(message, { api: m.api, provider: m.provider, model: m.id });
		const input = reply.input ?? 32;
		const output = reply.output ?? (reply.input ? 16384 : 10);
		message.usage = { ...message.usage, input, output, totalTokens: input + output };
		const stream = ai.createAssistantMessageEventStream();
		if (reason === "error") stream.push({ type: "error", reason, error: message });
		else stream.push({ type: "done", reason, message });
		stream.end();
		return stream;
	};

	// Synthetic owner, real dispatch, private grant, guard and mailbox seals.
	const grants: ReportGrant[] = [];
	const inbox = {
		register(binding: Pick<ReportIdentity, "workerId" | "instanceId" | "sessionId">) {
			const identity = { ...owner, ...binding, reportId: crypto.randomUUID() };
			const name = mail.mailboxFile(slot, identity);
			allocate(name);
			const grant: ReportGrant = {
				version: 1, identity, key: crypto.randomBytes(32).toString("hex"),
				slotPin: mail.reportSlotPin(slot, identity), filePin: reportPin(statReportPath(name)),
			};
			grants.push(grant);
			return grant;
		},
	} as unknown as ReportInbox;
	const client = new ChristinaRpcClient(root, args, ask);
	const proc = { exitCode: null, signalCode: null, stdin: {
		writable: true, write(line: string, done: () => void) { input.write(line); done(); return true; },
	} };
	Object.assign(client, { proc, alive: true, guardChannel: guard });
	client.setApprovalRequired(true);
	const bound = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<number>();
	input.on("newListener", name => {
		if (name === "end" && input.listenerCount("end") === 1) queueMicrotask(bound.resolve);
	});
	const { toJsonEvent } = await load("modes/json-event.js");
	const { attachJsonlLineReader, serializeJsonLine } = await jsonl(bundle);
	const terminal = (index: number) => mail.collectReport(slot, grants[index])?.terminal;
	const candidate = (index: number) => mail.inspectReportCandidate(slot, grants[index]);
	const snapshots: string[] = [];
	const withheld: string[] = [];
	const imports = {
		theme: {}, process: { stdin: input, on() {}, exit: exited.resolve }, crypto, crypto3: crypto, path, path11: path,
		attachJsonlLineReader, serializeJsonLine, toJsonEvent,
		takeOverStdout() {}, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
		killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
		writeRawStdout(line: string) {
			const event = JSON.parse(line);
			const card = readChildAsk(event, client.askChannel);
			if (card) cards.push(card);
			if (event.type === "agent_settled") {
				const at = grants.findIndex(grant => grant.identity.reportId === event.report?.reportId);
				const sealed = at >= 0 && terminal(at);
				const result = sealed ? sealed.kind : at >= 0 ? candidate(at)?.text : "no-grant";
				snapshots.push([at, event.report?.state, result].join(":"));
				if (event.report?.state === "waiting") hooks.waiting?.();
			}
			if (event.type === "message_end" && event.report?.state === "unconfirmed") withheld.push(calls.at(-1)!);
			client["handleData"](line);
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
	await Promise.race([bound.promise, run(host)]);
	assert.equal(client.guardAdmission, "registered");
	assert.ok(guard.offersReports);
	client.onUIRequest(message => {
		const boundary = decodeWorkerTaskBoundary(String(message.message));
		if (boundary?.kind === "compaction") phases.push(boundary.phase);
		return true;
	});
	async function negotiate() {
		const source = reportArchive(slot, sessionId, file)!;
		assert.ok(await client.negotiateReports({
			...owner, sessionId, sessionFile: file, inbox, archive: source.proof, current: source.current,
		}));
	}
	const send = async (text: string) => {
		await client.prompt(text, "followUp", undefined, 2500);
		await session.waitForIdle();
		// A nested start can release Pi's idle waiter before the outer FIFO
		// has dispatched the remaining actions. Allow those to run as well.
		await new Promise<void>(resolve => setImmediate(resolve));
		await session.waitForIdle();
	};
	async function close() {
		input.end();
		assert.equal(await exited.promise, 0);
		await modelRuntime.dispose();
	}
	function reset() {
		for (const key of Object.keys(hooks) as Array<keyof Hooks>) delete hooks[key];
		for (const list of [inputs, phases, cards, calls, replies, handoffs, cuts, snapshots, withheld]) list.length = 0;
		return grants.length;
	}
	return {
		session, modelRuntime, client, plugin, hooks, inputs, phases, cards, negotiate, send, calls, replies, handoffs, cuts,
		grants, terminal, candidate, snapshots, withheld, reset, close,
	};
}

for (const bundle of [false, true]) {
	test("managed native " + (bundle ? "bundle" : "dist"), { timeout: 30000 }, async t => {
		let close: (() => Promise<void>) | undefined;
		t.after(() => close?.());
		const f = await worker(t, bundle);
		close = f.close;
		const high = { text: "cut-high", input: 100000 };
		const final = { text: "completed-resume" };
		const run = (name: string, check: (at: number, sub: TestContext) => Promise<void>) => t.test(name, async sub => {
			const at = f.reset();
			await check(at, sub);
			assert.ok(!f.calls.includes("unexpected model call"));
			assert.deepEqual(f.replies, []);
		});

		await run("before negotiation the ordinary Pi extension path remains unclaimed", async () => {
			f.replies.push(high, final);
			await f.session.prompt("plain");
			assert.deepEqual(f.inputs, ["interactive", "extension"]);
			assert.deepEqual(f.calls, [high.text, final.text]);
			assert.deepEqual(f.phases, []);
			assert.equal(f.grants.length, 0);
		});
		await f.negotiate();

		await run("one original grant, one selected supplement, only its final result published", async (at, sub) => {
			const now = Date.now;
			f.hooks.waiting = () => { sub.mock.method(Date, "now", () => now() + 5000); };
			f.replies.push(high, final);
			await f.send("high");
			assert.deepEqual(f.cuts, ["threshold:false"]);
			assert.deepEqual(f.handoffs, ["hold", "resume"]);
			assert.deepEqual(f.phases, ["accepted", "resume"]);
			assert.deepEqual(f.inputs, ["rpc", "extension"]);
			assert.deepEqual(f.calls, [high.text, final.text]);
			assert.equal(f.grants.length, at + 1);
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high", at + ":published:finished"]);
			assert.deepEqual(f.withheld, []);
			assert.equal(f.candidate(at), undefined);
			const terminal = f.terminal(at);
			assert.equal(terminal?.kind, "finished");
			assert.equal(terminal.text, final.text);
			assert.ok(terminal.elapsedSeconds >= 5, "keep the original task clock");
		});

		await run("successive cuts each require their own selection on the same task", async at => {
			f.replies.push(high, { ...high, text: "second-cut" }, final);
			await f.send("twice");
			assert.equal(f.grants.length, at + 1);
			assert.deepEqual(f.phases, ["accepted", "resume", "accepted", "resume"]);
			assert.deepEqual(f.inputs, ["rpc", "extension", "extension"]);
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high", at + ":waiting:second-cut", at + ":published:finished"]);
			assert.deepEqual(f.withheld, []);
		});

		await run("ordinary length has no reservation or supplement", async at => {
			f.replies.push({ text: "cut-low", input: 1024 });
			await f.send("low");
			assert.deepEqual(f.calls, ["cut-low"]);
			assert.deepEqual(f.cuts, []);
			assert.deepEqual(f.phases, []);
			assert.deepEqual(f.snapshots, [at + ":published:length"]);
		});

		await run("Pi retries a recoverable length without a second user prompt", async at => {
			f.replies.push({ ...high, output: 16383 }, final);
			await f.send("retry");
			assert.deepEqual(f.cuts, ["overflow:true"]);
			assert.deepEqual(f.inputs, ["rpc"]);
			assert.deepEqual(f.phases, []);
			assert.deepEqual(f.calls, [high.text, final.text]);
			assert.deepEqual(f.snapshots, [at + ":published:finished"]);
		});

		for (const reason of ["handled", "auth", "prepare"] as const) {
			await run(reason + " before start confirms the original length, never compaction_failed", async (at, sub) => {
				let injected = false;
				f.hooks.input = async () => {
					if (reason === "handled") {
						injected = true;
						return { action: "handled" };
					}
					const reject = () => { injected = true; throw new Error("synthetic preflight rejection"); };
					if (reason === "auth") sub.mock.method(f.modelRuntime, "hasConfiguredAuth", reject);
					else sub.mock.method(f.session, "getActiveToolNames", reject);
				};
				f.replies.push(high);
				await f.send(reason);
				assert.ok(injected);
				assert.deepEqual(f.calls, [high.text]);
				assert.deepEqual(f.snapshots, [at + ":waiting:cut-high"]);
				assert.deepEqual(f.phases, ["accepted", "failed"]);
				const terminal = f.terminal(at);
				assert.equal(terminal?.kind, "length");
				assert.equal(terminal.text, high.text);
			});
		}

		await run("abort between selection and public settlement prevents the deferred prompt", async at => {
			f.hooks.resume = () => { void f.session.abort(); };
			f.replies.push(high);
			await f.send("early abort");
			assert.deepEqual(f.inputs, ["rpc"]);
			assert.deepEqual(f.phases, ["accepted", "aborted"]);
			assert.deepEqual(f.snapshots, [at + ":published:aborted"]);
		});

		await run("an explicit abort in the idle preflight gap is not a length fallback", async at => {
			f.hooks.input = async () => { await f.session.abort(); };
			f.replies.push(high);
			await f.send("abort");
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high"]);
			assert.deepEqual(f.phases, ["accepted", "aborted"]);
			assert.deepEqual(f.calls, [high.text]);
			assert.equal(f.terminal(at)?.kind, "aborted");
		});

		await run("withdrawal of the pending supplement has no user queue item to remove", async at => {
			const ticket = f.client.abortQueue.prepare(f.client.abortQueue.binding!);
			f.hooks.input = async () => { await f.client.prompt(ticket.command, undefined, undefined, 2500); };
			f.replies.push(high);
			await f.send("withdraw");
			assert.deepEqual(ticket.items, []);
			assert.deepEqual(f.calls, [high.text]);
			assert.deepEqual(f.phases, ["accepted", "aborted"]);
			assert.equal(f.terminal(at)?.kind, "aborted");
		});

		await run("a changed owner during preparation cannot start the supplemental model", async (at, sub) => {
			let replaced = false;
			f.hooks.input = async () => {
				f.hooks.preparing = () => {
					const manager = f.session.sessionManager;
					const header = { ...manager.getHeader()! };
					sub.mock.method(manager, "getHeader", () => header);
					replaced = true;
				};
			};
			f.replies.push(high);
			await f.send("owner");
			assert.ok(replaced);
			assert.deepEqual(f.calls, [high.text]);
			assert.deepEqual(f.inputs, ["rpc", "extension"]);
			assert.equal(f.terminal(at), undefined);
			assert.equal(f.candidate(at)?.text, high.text);
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high"]);
		});

		await run("a started supplement reports its own error, not the earlier truncation", async at => {
			f.replies.push(high, { text: "error", error: "synthetic model error" });
			await f.send("provider");
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high", at + ":published:failed"]);
			const terminal = f.terminal(at);
			assert.equal(terminal?.kind, "failed");
			assert.equal(terminal.error, "synthetic model error");
		});

		await run("a real queue delivery during auto-compaction needs no supplement", async at => {
			let disposition: unknown;
			f.hooks.compacted = async () => { disposition = await f.client.prompt("queued", "followUp"); };
			f.replies.push(high, { text: "queued-result" });
			await f.send("queue");
			assert.deepEqual(disposition, { disposition: "queued" });
			assert.deepEqual(f.phases, []);
			assert.deepEqual(f.inputs, ["rpc", "rpc"]);
			assert.deepEqual(f.calls, [high.text, "queued-result"]);
			assert.equal(f.terminal(at)?.boundary, "followUp");
			assert.equal(f.terminal(at)?.kind, "length");
			assert.equal(f.terminal(at + 1)?.kind, "finished");
		});

		await run("the same notice from another extension never takes the parked report", async at => {
			f.hooks.resume = text => f.plugin.sendUserMessage(text, { deliverAs: "followUp" });
			f.replies.push(high, { text: "unrelated" });
			await f.send("lookalike");
			assert.deepEqual(f.inputs, ["rpc", "extension"]);
			assert.deepEqual(f.phases, ["accepted", "continued"]);
			assert.deepEqual(f.calls, [high.text, "unrelated"]);
			assert.deepEqual(f.withheld, ["unrelated"]);
			assert.equal(f.terminal(at)?.kind, "length");
		});

		for (const order of ["before", "after", "during input"] as const) {
			await run("independent RPC " + order + " keeps its FIFO position and separate grant", async at => {
				let ack: Promise<unknown> | undefined;
				const sendOther = (text: string) => { ack = f.client.prompt(text, "followUp", undefined, 2500); };
				// The observer runs before the publisher's send. Public settlement
				// runs afterwards, while both submissions are still deferred by Pi.
				if (order === "before") f.hooks.resume = sendOther;
				if (order === "after") f.hooks.waiting = () => sendOther("after");
				if (order === "during input") f.hooks.input = async () => { sendOther("racing"); await ack; };
				f.replies.push(high);
				if (order === "after") f.replies.push(final);
				f.replies.push({ text: "other-result" });
				await f.send(order);
				assert.deepEqual(await ack, { disposition: "started" });
				assert.equal(f.grants.length, at + 2);
				assert.deepEqual(f.inputs, order === "before" ? ["rpc", "rpc"] : ["rpc", "extension", "rpc"]);
				assert.deepEqual(f.calls, order === "after" ? [high.text, final.text, "other-result"] : [high.text, "other-result"]);
				assert.deepEqual(f.withheld, []);
				assert.equal(f.terminal(at)?.kind, order === "after" ? "finished" : "length");
				const other = f.terminal(at + 1);
				assert.equal(other?.kind, "finished");
				assert.equal(other.text, "other-result");
			});
		}

		await run("loss after the started receipt is not a failed preflight", async (at, sub) => {
			let reached = false;
			f.hooks.input = async () => {
				sub.mock.method(f.session.agent, "prompt", async () => {
					reached = true;
					throw new Error("synthetic loss before delivery");
				});
			};
			f.replies.push(high);
			await f.send("unknown");
			assert.ok(reached);
			assert.deepEqual(f.calls, [high.text]);
			assert.equal(f.terminal(at), undefined);
			assert.equal(f.candidate(at)?.text, high.text);
		});

		await run("an earlier deferred action throwing cannot leave a claim for a later task", async (at, sub) => {
			let interrupted = false;
			f.hooks.resume = () => {
				sub.mock.method(f.session, "getActiveToolNames", () => {
					interrupted = true;
					throw new Error("synthetic interrupted FIFO");
				}, { times: 1 });
				f.plugin.sendMessage({ customType: "other", display: false, content: "earlier" }, { triggerTurn: true });
			};
			f.replies.push(high);
			await f.send("interrupted");
			assert.ok(interrupted);
			assert.equal(f.terminal(at), undefined);
			f.replies.push({ text: "next-task" });
			await f.send("next");
			assert.equal(f.terminal(at + 1)?.kind, "finished");
			assert.equal(f.terminal(at), undefined);
			assert.equal(f.candidate(at)?.text, high.text);
		});

		await run("Ask reached by a real supplement stays parked until its authenticated reply", async at => {
			const { askReplyPrompt } = await import("../../mpep/shared/ask.ts");
			f.replies.push(high, { text: "question", tool: "ask" }, { text: "waiting" });
			await f.send("ask");
			assert.equal(f.terminal(at), undefined);
			assert.equal(f.candidate(at)?.text, "waiting");
			assert.equal(f.cards.length, 1);
			const [card] = f.cards;
			const { message } = askReplyPrompt("Christina", card, "answer");
			const resume = { reportId: f.grants[at].identity.reportId, questionId: card.questionId };
			f.replies.push(final);
			await f.client.prompt(message, "steer", undefined, 2500, undefined, undefined, undefined, resume);
			await f.session.waitForIdle();
			assert.equal(f.grants.length, at + 1);
			assert.deepEqual(f.snapshots, [at + ":waiting:cut-high", at + ":waiting:waiting", at + ":published:finished"]);
		});

		await run("explicit tool reservations still own their distinct continuation", async at => {
			f.replies.push({ text: "tool", tool: "request_compaction" }, final);
			await f.send("explicit");
			assert.deepEqual(f.cuts, ["manual:false"]);
			assert.deepEqual(f.phases, ["accepted", "resume"]);
			assert.deepEqual(f.calls, ["tool", final.text]);
			assert.deepEqual(f.snapshots, [at + ":waiting:", at + ":published:finished"]);
		});
	});
}
