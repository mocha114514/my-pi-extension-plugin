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
import { after, before, mock, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import type { ChristinaRpcClient } from "../../../mpep/christina-mode/rpc-client.ts";

const project = process.cwd();
export const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
export const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
export const original = { env: process.env, argv: process.argv, stdin: Object.getOwnPropertyDescriptor(process, "stdin")! };
export let root: string;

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

export type SDK = typeof import("@earendil-works/pi-coding-agent");
export async function managedHost(t: TestContext, client: ChristinaRpcClient, bundle: boolean) {
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	const ai = await import("@earendil-works/pi-ai");
	const { WorkerGuardChannel, GUARD_TOKEN_ENV } = await import("../../../mpep/christina-mode/worker/guard-channel.ts");
	const { REPORT_ENV } = await import("../../../mpep/christina-mode/worker/reports/protocol.ts");
	assert.equal(sdk.VERSION, "1.11.0");
	const guard = new WorkerGuardChannel();
	const input = new PassThrough();
	const writes: string[] = [];
	const outputs: string[] = [];
	const args = client["args"];
	const file = args[args.indexOf("--session") + 1];
	const slot = args[args.indexOf("--session-dir") + 1];
	const helper = resolve(project, "mpep/christina-mode/index.ts");
	const entry = resolve(project, "mpep/christina-mode/worker/managed-guard.ts");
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
