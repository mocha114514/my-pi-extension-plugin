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
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaWorkerNoticeEvent } from "../../../mpep/christina-mode/protocol.ts";

const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const entry = (name: string) => resolve("mpep", name + ".ts");
const pocket = "__christinaIntegration_" + crypto.randomUUID().replaceAll("-", "");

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

type File = { ino: number; directory: boolean; bytes: Buffer; time: number };
type Options = { bigint?: boolean; throwIfNoEntry?: boolean };

/** No path under the synthetic agent directory reaches a native descriptor.
 * All namespace operations (including ordinary product retirement) run on
 * the Map. There is no disk fixture to create, remove or recover. */
function memory(t: TestContext, root: string, modules: Map<string, string>) {
	const forbidden = () => assert.fail("unexpected external I/O");
	const files = new Map<string, File>();
	const descriptors = new Map<number, { file: File; cursor: number }>();
	let serial = 100;
	let time = Date.now();
	const local = (name: unknown): name is string => typeof name === "string" &&
		(name === root || name.startsWith(root + path.sep));
	function fail(code: string, name: string): never {
		throw Object.assign(new Error(code + " " + path.relative(root, name)), { code });
	}
	function get(name: string) {
		assert.ok(local(name), "outside memory root");
		return files.get(name) ?? fail("ENOENT", name);
	}
	function create(name: string, directory = false) {
		assert.ok(local(name), "create outside: " + path.relative(process.cwd(), name));
		if (files.has(name)) fail("EEXIST", name);
		if (name !== root && !get(path.dirname(name)).directory) fail("ENOTDIR", name);
		const file: File = { ino: ++serial, directory, bytes: Buffer.alloc(0), time: ++time };
		files.set(name, file);
		return file;
	}
	function mkdir(name: string, opts?: { recursive?: boolean }) {
		assert.ok(local(name), "mkdir outside: " + path.relative(process.cwd(), name));
		if (opts?.recursive) {
			if (files.get(name)?.directory) return;
			mkdir(path.dirname(name), opts);
		}
		create(name, true);
	}
	function stat(f: File, o?: Options) {
		const n = (v: number) => o?.bigint ? BigInt(v) : v;
		return {
			dev: n(17), ino: n(f.ino), nlink: n(1), size: n(f.bytes.length), mode: n(f.directory ? 16832 : 33152),
			birthtimeNs: BigInt(f.ino), mtimeNs: BigInt(f.time), ctimeNs: BigInt(f.time),
			birthtimeMs: n(f.ino), mtimeMs: n(f.time), ctimeMs: n(f.time), mtime: new Date(f.time),
			isDirectory: () => f.directory, isFile: () => !f.directory, isSymbolicLink: () => false,
		};
	}
	function move(from: string, to: string) {
		assert.ok(local(from) && local(to));
		get(from);
		for (const [key, value] of [...files]) {
			if (key !== from && !key.startsWith(from + path.sep)) continue;
			files.set(to + key.slice(from.length), value);
			files.delete(key);
		}
	}
	function remove(name: string, options?: { recursive?: boolean; force?: boolean }) {
		assert.ok(local(name), "remove outside: " + path.relative(process.cwd(), name));
		if (!options?.force) get(name);
		for (const key of files.keys()) {
			if (key.startsWith(name + path.sep)) {
				if (!options?.recursive) fail("ENOTEMPTY", name);
				files.delete(key);
			}
		}
		files.delete(name);
	}
	create(root, true);
	const native = { ...fs };
	for (const name of ["statSync", "lstatSync"] as const) {
		t.mock.method(fs, name, (file: string, o?: Options) => {
			if (!local(file)) return native[name](file, o as fs.StatOptions);
			if (!files.has(file) && o?.throwIfNoEntry === false) return;
			return stat(get(file), o);
		});
	}
	const nativeRealpath = native.realpathSync.native;
	const realpath = (name: string) => {
		if (!local(name)) return nativeRealpath(name);
		get(name);
		return name;
	};
	t.mock.method(fs, "realpathSync", Object.assign(realpath, { native: realpath }));
	t.mock.method(fs.realpathSync, "native", realpath);
	t.mock.method(fs, "existsSync", (name: string) => local(name) ? files.has(name) : native.existsSync(name));
	t.mock.method(fs, "mkdirSync", mkdir);
	t.mock.method(fs, "mkdtempSync", (prefix: string) => {
		const base = prefix.startsWith(path.toNamespacedPath(root)) ? root + prefix.slice(path.toNamespacedPath(root).length) : prefix;
		const name = base + crypto.randomUUID().slice(0, 6);
		mkdir(name);
		return name;
	});
	t.mock.method(fs, "renameSync", move);
	t.mock.method(fs, "linkSync", (from: string, to: string) => {
		assert.ok(local(to));
		if (files.has(to)) fail("EEXIST", to);
		files.set(to, get(from));
	});
	for (const name of ["unlinkSync", "rmSync", "rmdirSync"] as const) t.mock.method(fs, name, remove);
	t.mock.method(fs, "readdirSync", (dir: string, options?: { withFileTypes?: boolean }) => {
		if (!local(dir)) return native.readdirSync(dir, options as never);
		get(dir);
		const entries = [...files.keys()].filter(key => path.dirname(key) === dir);
		return entries.map(key => options?.withFileTypes
			? { name: path.basename(key), parentPath: dir, ...stat(get(key)) } : path.basename(key));
	});
	t.mock.method(fs, "openSync", (name: string, flags: string | number) => {
		if (!local(name)) {
			assert.ok(flags === "r" || flags === fs.constants.O_RDONLY);
			return native.openSync(name, flags);
		}
		const exclusive = typeof flags === "string" ? flags.includes("x") : flags & fs.constants.O_EXCL;
		const creating = typeof flags === "string" ? /^[wa]/.test(flags) : flags & fs.constants.O_CREAT;
		const file = creating && (exclusive || !files.has(name)) ? create(name) : get(name);
		if (typeof flags === "string" && flags.startsWith("w")) file.bytes = Buffer.alloc(0);
		const fd = -(++serial);
		descriptors.set(fd, { file, cursor: 0 });
		return fd;
	});
	t.mock.method(fs, "fstatSync", (fd: number, o: fs.StatOptions) => descriptors.has(fd)
		? stat(descriptors.get(fd)!.file, o) : native.fstatSync(fd, o));
	t.mock.method(fs, "fsyncSync", (fd: number) => assert.ok(descriptors.has(fd)));
	t.mock.method(fs, "closeSync", (fd: number) => { if (!descriptors.delete(fd)) native.closeSync(fd); });
	t.mock.method(fs, "readSync", (fd: number, buf: Buffer, offset: number, length: number, pos: number | null) => {
		const handle = descriptors.get(fd);
		if (!handle) return native.readSync(fd, buf, offset, length, pos);
		const start = pos ?? handle.cursor;
		const count = handle.file.bytes.copy(buf, offset, start, start + length);
		if (pos == null) handle.cursor += count;
		return count;
	});
	t.mock.method(fs, "writeSync", (fd: number, buf: Buffer, offset: number, length: number, pos: number) => {
		const handle = descriptors.get(fd);
		assert.ok(handle);
		const f = handle.file;
		const start = pos ?? handle.cursor;
		if (f.bytes.length < start + length) f.bytes = Buffer.concat([f.bytes, Buffer.alloc(start + length - f.bytes.length)]);
		if (pos == null) handle.cursor += length;
		f.time = ++time;
		return buf.copy(f.bytes, start, offset, offset + length);
	});
	function write(name: string | number, value: Buffer | string, opts?: { flag?: string }, append = false) {
		const f = typeof name === "number" ? descriptors.get(name)?.file :
			!files.has(name) || opts?.flag?.includes("x") ? create(name) : get(name);
		assert.ok(f && !f.directory);
		f.bytes = append ? Buffer.concat([f.bytes, Buffer.from(value)]) : Buffer.from(value);
		f.time = ++time;
	}
	t.mock.method(fs, "writeFileSync", write);
	t.mock.method(fs, "appendFileSync", (name: string, data: string) => write(name, data, undefined, true));
	t.mock.method(fs, "readFileSync", (name: number | string, opts?: BufferEncoding | { encoding?: BufferEncoding }) => {
		if (typeof name === "string" && modules.has(resolve(name))) {
			return modules.get(resolve(name));
		}
		if (!local(name) && !(typeof name === "number" && descriptors.has(name))) {
			return native.readFileSync(name, typeof opts === "string" ? { encoding: opts } : opts ?? {});
		}
		const bytes = typeof name === "number" ? descriptors.get(name)!.file.bytes : get(name).bytes;
		const encoding = typeof opts === "string" ? opts : opts?.encoding;
		return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
	});
	for (const name of ["rm", "unlink", "rmdir", "rename", "mkdir", "appendFile", "writeFile"] as const) {
		t.mock.method(fs, name, forbidden);
		t.mock.method(fs.promises, name, forbidden);
	}
	for (const name of ["spawn", "exec", "fork", "execFile", "execSync"] as const) t.mock.method(childProcess, name, forbidden);
	t.mock.method(childProcess, "spawnSync", () => ({ status: 1, stdout: "", stderr: "not available" }));
	t.mock.method(childProcess, "execFileSync", (_exe: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
		const request = opts.env?.MPEP_SUBAGENT_STORAGE_OP;
		if (_args.at(-1)?.includes(".StartTime.ToFileTimeUtc()")) return "133000000000000000";
		if (_args.at(-1)?.includes("Win32_Process WHERE ProcessId=4")) return "12345678-1234-4111-8999-123456789012\n132000000000000000";
		if (!request) return forbidden();
		const { from, to } = JSON.parse(request);
		if (from) move(from.replace(/^\\\\\?\\/, ""), to.replace(/^\\\\\?\\/, ""));
		return "null";
	});
	t.mock.method(globalThis, "fetch", forbidden);
	t.mock.method(net, "createConnection", forbidden);
	t.mock.method(net, "createServer", () => Object.assign(new EventEmitter(), {
		unref() {}, close() {}, address: () => ({ port: 12345 }),
		listen(this: EventEmitter) { queueMicrotask(() => this.emit("listening")); },
	}));
	t.mock.method(process, "exit", forbidden);
	syncBuiltinESMExports();
	return files;
}

type Session = InstanceType<SDK["AgentSession"]>;
type Tool = { name: string; args: Record<string, string> };
type Reply = { text: string; tools?: Tool[]; before?: () => Promise<void> };
type Spec = { args: string[]; env: NodeJS.ProcessEnv; cwd: string };

export async function until(check: () => boolean, label: string, timeout = 5000) {
	const deadline = performance.now() + timeout;
	while (!check()) {
		if (performance.now() >= deadline) assert.fail("Timed out: " + label);
		await delay(10);
	}
}

export async function integration(t: TestContext, bundle: boolean) {
	const root = resolve("vb-test", "memory-" + crypto.randomUUID());
	const { env, argv } = process;
	const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TEMP: root, TMP: root, JITI_FS_CACHE: "false", JITI_INTEROP_DEFAULT: "false",
	};
	const cli = join(dist, bundle ? "bundle/cli.js" : "cli.js");
	const subagent = entry("subagent/index");
	const ask = entry("ask/index");
	const christina = entry("christina-mode/index");
	const guard = entry("christina-mode/worker/managed-guard");
	process.argv = [process.execPath, cli, "--no-session", "--extension", subagent, "--extension", ask];
	Object.defineProperty(process, "stdin", { configurable: true, value: new PassThrough() });
	const stops: Array<() => Promise<void>> = [];
	t.after(async () => {
		try { for (const stop of stops.reverse()) await stop(); }
		finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			process.env = env;
			process.argv = argv;
			Object.defineProperty(process, "stdin", stdin);
			Reflect.deleteProperty(globalThis, pocket);
		}
	});

	// Jiti loads each entry in a separate cache. Supply only the process
	// perimeter as memory modules. No patched loader, report client, approval
	// policy, dispatch, mailbox, notice queue or application entry point.
	const local = "globalThis." + pocket;
	const modules = new Map([
		[entry("christina-mode/windows-supervisor-cache"), "export async function prepareWindowsSupervisor() {}"],
		[entry("christina-mode/process/windows/launcher"), "export const launchWindowsChristinaProcess = spec => " + local + ".launch(spec);"],
		[entry("christina-mode/process/containment"), "export const launchChristinaProcess = spec => " + local + ".launch(spec);"],
		[entry("subagent/startup/spawn-policy"), [
			"export const resolveWorkingDirectory = cwd => cwd;",
			"export const buildSpawn = async (_, item, cwd) => ({cwd, args: [], env: {}, assertCwd() {}});",
		].join("\n")],
		[entry("subagent/rpc/client"), [
			"export const RpcSubprocess = " + local + ".Child;",
			"export class RpcSessionMismatchError extends Error {}",
			"export class RpcFrameTooLargeError extends Error {}",
			"export class RpcPromptUnconfirmedError extends Error {}",
			"export class RpcTransportError extends Error {}",
			"export const lostRpcContact = () => false;",
		].join("\n")],
	]);
	const files = memory(t, root, modules);
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	assert.equal(sdk.VERSION, "1.11.0");
	const ai = await import("@earendil-works/pi-ai");
	const { getSharedLifecycle } = await import("../../../mpep/christina-mode/foreground/lifecycle.ts");
	const { HANDOFF_COMMAND, REPORT_NOTICE, HANDOFF_NOTICE } = await import("../../../mpep/christina-mode/worker/reports/protocol.ts");
	const errors: string[] = [];
	const children = new Map<string, Child>();
	const calls: string[] = [];
	const frontCalls: string[] = [];
	const state = {
		settlement: undefined as ReturnType<typeof Promise.withResolvers<void>> | undefined,
		probe: undefined as (() => void) | undefined,
		onSettling: undefined as (() => Promise<void>) | undefined,
		beforeCustom: undefined as ((content: string) => Promise<void>) | undefined,
		holdAbort: false,
	};
	const replies: Reply[] = [];
	const starts: object[] = [];
	const results: unknown[] = [];
	const controls = { up: 0, down: 0, drop: -1, late: "" };
	class Child extends EventEmitter {
		alive = false;
		observeSpawn() {}
		revokeStartup() {}
		mcpDiagnostics() { return []; }
		onUIRequest() { return () => {}; }
		onEvent(listener: () => void) { this.on("event", listener); return () => this.off("event", listener); }
		onExit(listener: () => void) { this.on("exit", listener); return () => this.off("exit", listener); }
		async start() { this.alive = true; }
		hasConfirmedExit() { return !this.alive; }
		kill() { this.alive = false; this.emit("exit", 0); }
		killSync() { this.kill(); }
		async stop() { this.kill(); }
		async getState() {
			return { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
		}
		async prompt(task: string, options: { onSent(): void }) {
			assert.ok(!children.has(task), "duplicate child dispatch");
			children.set(task, this);
			options.onSent();
			this.emit("event", { type: "agent_start" });
			return { disposition: "started" };
		}
		finish() {
			const message = ai.fauxAssistantMessage("private child output");
			this.emit("event", { type: "agent_end", messages: [message] });
			this.emit("event", { type: "agent_settled", aborted: false });
		}
	}

	async function create(worker: boolean, paths: string[], file?: string) {
		const faux = ai.fauxProvider();
		const modelRuntime = await sdk.ModelRuntime.create({
			credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
			modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		stops.push(() => modelRuntime.dispose());
		const settingsManager = sdk.SettingsManager.inMemory({
			cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
		});
		// Keep discovery inside these synthetic entry points, including on a
		// real SDK reload. The old runner disposes its Ask bridge on shutdown.
		class LocalExtensions extends sdk.DefaultResourceLoader {
			override async reload() {
				const events = sdk.createEventBus();
				const extensions = await sdk.discoverAndLoadExtensions(paths, root, root, events);
				assert.deepEqual(extensions.errors, []);
				// A slow extension hook exposes Pi's idle-but-still-settling gap.
				if (file) {
					const { loadExtensionFromFactory } = await load("core/extensions/loader.js");
					extensions.extensions.push(await loadExtensionFromFactory((pi: ExtensionAPI) => {
						pi.on("agent_settled", async () => state.onSettling?.());
						pi.on("before_agent_start", async event => {
							if (event.messageType === "custom") await state.beforeCustom?.(String(event.message.content));
						});
					}, root, events, extensions.runtime));
				}
				Object.assign(this.getExtensions(), extensions);
			}
		}
		const resourceLoader = new LocalExtensions({
			cwd: root, agentDir: root, settingsManager, noSkills: true, noThemes: true,
			noPromptTemplates: true, noContextFiles: true,
		});
		await resourceLoader.reload();
		const header = file && JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
		const manager = sdk.SessionManager.inMemory(root, header ? { id: header.id } : undefined);
		if (file) Object.assign(manager, { getSessionFile: () => file, getSessionDir: () => path.dirname(file) });
		else if (!worker) manager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
		const { session } = await sdk.createAgentSession({
			cwd: root, agentDir: root, resourceLoader, sessionManager: manager, settingsManager, modelRuntime,
			model: faux.getModel(), noTools: "builtin",
		});
		session.agent.streamFunction = async (model, context) => {
			const request = JSON.stringify(context.messages);
			(worker ? calls : frontCalls).push(request);
			const reply: Reply | undefined = worker ? replies.shift() : { text: "supervisor" };
			if (!reply) errors.push("unexpected model request " + calls.length);
			await reply?.before?.();
			const message = ai.fauxAssistantMessage(reply?.text ?? "unexpected");
			for (const tool of reply?.tools ?? []) message.content.push(ai.fauxToolCall(tool.name, tool.args));
			const reason = reply?.tools ? "toolUse" : "stop";
			Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: reason });
			const stream = ai.createAssistantMessageEventStream();
			stream.push({ type: "done", reason, message });
			stream.end();
			return stream;
		};
		return session;
	}

	let peer!: Session;
	const input = new PassThrough();
	const exited = Promise.withResolvers<number>();
	const stdout = new PassThrough();
	async function serve(spec: Spec) {
		const { argv, env, stdin } = process;
		try {
			process.env = { ...spec.env };
			process.argv = [process.execPath, cli, ...spec.args];
			Object.defineProperty(process, "stdin", { configurable: true, value: input });
			const file = spec.args[spec.args.indexOf("--session") + 1];
			for (const path of [subagent, ask, christina, guard]) assert.ok(spec.args.includes(path), path);
			peer = await create(true, [subagent, ask, christina, guard], file);
			fs.writeFileSync(join(root, "mpep-cache", "subagent", "agents", "memory.md"),
				["---", "name: memory", "description: Synthetic worker", "---", "Memory only"].join("\n"));
			const { toJsonEvent } = await load("modes/json-event.js");
			const { attachJsonlLineReader, serializeJsonLine } = await jsonl(bundle);
			const imports = {
				theme: {}, process: { stdin: input, on() {}, exit: exited.resolve }, crypto, crypto3: crypto, path, path11: path,
				attachJsonlLineReader, serializeJsonLine, toJsonEvent,
				takeOverStdout() {}, async waitForRawStdoutBackpressure() {}, async flushRawStdout() {},
				killTrackedDetachedChildren() {}, writeDiagnosticsToStderr() {},
				writeRawStdout(line: string) {
					const event = JSON.parse(line);
					if (event.message?.role === "custom" && event.type === "message_start") starts.push(event.message);
					if (event.type === "extension_error") errors.push(event.error);
					if (event.type === "tool_execution_end") {
						results.push(event.result?.details);
						if (event.isError) errors.push(event.result?.content?.[0]?.text);
					}
					if (typeof event.message === "string" && event.message.startsWith(REPORT_NOTICE + HANDOFF_NOTICE)) controls.up++;
					stdout.write(line);
				},
			};
			const host = Object.create(sdk.AgentSessionRuntime.prototype, {
				session: { value: peer }, takeUnreportedDiagnostics: { value: () => [] },
				dispose: { value: async () => {
					await peer.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					peer.dispose();
				} },
			});
			const bound = Promise.withResolvers<void>();
			input.on("newListener", name => {
				if (name === "end" && input.listenerCount("end") === 1) queueMicrotask(bound.resolve);
			});
			const run = compileFunction("return (" + sdk.runRpcMode.toString() + ")", Object.keys(imports))(...Object.values(imports));
			await Promise.race([bound.promise, run(host)]);
		} finally {
			process.argv = argv;
			process.env = env;
			Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
		}
	}

	let resumePipe: (() => void) | undefined;
	function launch(spec: Spec) {
		const stdin = new PassThrough();
		stdin.on("data", bytes => {
			const line = bytes.toString();
			const { type } = JSON.parse(line);
			if (type === "abort" && state.holdAbort) {
				// Keep the original withdrawal ahead of the abort and preserve FIFO.
				stdin.pause();
				resumePipe = () => {
					input.write(line);
					stdin.resume();
				};
				return;
			}
			if (type === "get_state" && state.settlement) {
				state.probe?.();
				void state.settlement.promise.then(() => input.write(line));
				return;
			}
			if (type === HANDOFF_COMMAND && ++controls.down === controls.drop) {
				controls.late = line;
				return;
			}
			input.write(line);
		});
		const proc = Object.assign(new EventEmitter(), {
			pid: process.pid, stdout, stdin, stderr: new PassThrough(), unref() {},
			exitCode: null as null | number, signalCode: null,
		});
		let closed = false;
		function finish() {
			if (closed) return;
			closed = true;
			proc.exitCode = 0;
			proc.emit("exit", 0);
			proc.emit("close", 0);
		}
		stdin.on("end", () => input.end());
		void exited.promise.then(finish);
		return {
			proc, waitForWriter: async () => process.pid,
			authorizeWriter() {
				void serve(spec).catch(error => { errors.push(String(error)); finish(); });
			},
			stop: async () => { input.end(); finish(); }, force: finish, confirmed: () => closed,
		};
	}
	Object.defineProperty(globalThis, pocket, { value: { Child, launch }, configurable: true });
	const front = await create(false, [ask, christina]);
	await front.bindExtensions({
		mode: "tui",
		uiContext: {
			setWidget() {},
			onTerminalInput() { return () => {}; },
			notify(message: string, level: string) { if (level === "error") errors.push(message); },
		} as unknown as ExtensionUIContext,
		onError: e => errors.push(e.error),
	});
	const shared = getSharedLifecycle();
	const fleet = shared.fleet;
	stops.push(async () => {
		await front.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		front.dispose();
		await Promise.all(shared.retiringFleets.values());
	});
	assert.ok(fleet && fleet.reportDelivery, errors.join("\n"));
	const { prepareFleetReports } = await import("../../../mpep/christina-mode/foreground/lifecycle.ts");
	const inbox = prepareFleetReports();
	const registrations = t.mock.method(inbox, "register");
	try {
		await fleet.roster.manage("create", undefined, undefined, undefined, "Synthetic");
	} catch (e) { throw new Error([e instanceof Error ? e.stack : String(e), ...errors].join("\n")); }
	const worker = fleet.roster.getWorker("w1");
	const notices = () => front.sessionManager.getEntries().flatMap(item => item.type === "custom_message" &&
		item.customType === "mpep-christina-notice" ? JSON.parse(String(item.content)).events as ChristinaWorkerNoticeEvent[] : []);
	const reports = () => notices().filter(item => item.eventType === "worker_finished");
	const unread = () => fleet.listUnread("w1").filter(event => event.id.startsWith("handoff-"));
	async function tool(session: Session, name: string, args: Record<string, string>) {
		const definition = session.extensionRunner.getToolDefinition(name);
		assert.ok(definition, "missing tool: " + name);
		const id = crypto.randomUUID();
		return definition.execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
	}
	const send = async (text: string) => {
		await tool(front, "christina_send", { workerId: "w1", message: text });
		await peer.waitForIdle();
		await tick();
		assert.deepEqual(errors, []);
	};
	function outputs() {
		return reports().map(row => fleet!.getOutput("w1", row.outputId!)?.text);
	}
	let resume: (() => Promise<void>) | undefined;
	async function detach() {
		assert.ok(!resume);
		const detached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const old = front.extensionRunner;
		const reloading = front.reload({
			beforeSessionStart() {
				assert.notEqual(front.extensionRunner, old);
				detached.resolve();
				return release.promise;
			},
		});
		resume = () => { release.resolve(); return reloading; };
		await Promise.race([detached.promise, reloading]);
	}
	const attach = async () => {
		assert.ok(resume);
		await resume();
		resume = undefined;
		assert.equal(shared.fleet, fleet);
		assert.equal(fleet.roster.getWorker("w1"), worker);
	};
	return {
		front, peer, worker, children, calls, replies, frontCalls, results, starts, controls, errors,
		tool, outputs, state, detach, attach,
		releaseAbort() {
			state.holdAbort = false;
			assert.ok(resumePipe);
			resumePipe();
			resumePipe = undefined;
		},
		async ordinary() {
			const session = await create(true, [subagent]);
			stops.push(async () => {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			});
			await session.bindExtensions({ mode: "rpc", onError: event => errors.push(event.error) });
			return session;
		},
		shared, fleet, notices, reports, unread, send, files, input,
		registered: () => registrations.mock.callCount(),
		registeredIds: () => inbox.registeredIds(),
	};
}
