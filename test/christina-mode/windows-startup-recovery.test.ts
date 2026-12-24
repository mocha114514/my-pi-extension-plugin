import assert from "node:assert/strict";
import child, { execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareWindowsSupervisor } from "../../mpep/christina-mode/windows-supervisor-cache.ts";
import { launchChristinaProcess, type ChristinaProcessContainment } from "../../mpep/christina-mode/process/containment.ts";

const options = { skip: process.platform !== "win32", timeout: 25_000 };
const root = fileURLToPath(new URL("../../", import.meta.url));
const christinaDir = "mpep/christina-mode";

function isolatedEnvironment(dir: string) {
	const agent = join(dir, "pi");
	fs.mkdirSync(agent);
	return {
		TEMP: dir, TMP: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1", OPENAI_API_KEY: "synthetic-christina-startup-key",
	};
}

// rpc-client imports the Pi SDK through worker/launch/pi-runtime. Cold module loading
// can exhaust the recovery deadline before the first launch. Load only the
// module here, before registering any tests, with no ambient profile or keys.
// The writer fixture, client construction and both launches stay in the test.
async function loadWindowsRpcClient() {
	if (options.skip) return;
	const env = process.env;
	const dir = fs.mkdtempSync(join(tmpdir(), "christina-windows-import-"));
	try {
		process.env = { ...isolatedEnvironment(dir), HOME: dir, USERPROFILE: dir };
		return await import("../../mpep/christina-mode/rpc-client.ts");
	} finally {
		process.env = env;
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

const rpcClient = await loadWindowsRpcClient();

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(join(tmpdir(), "christina-windows-startup-"));
	const entry = join(dir, "writer.mjs");
	fs.writeFileSync(entry, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.CHECK_EXE_ENV) {
	if (Object.keys(process.env).some(name => name.startsWith("MPEP_CHRISTINA_JOB_"))) process.exit(78);
	if (!process.env.MPEP_CHRISTINA_PROCESS_SCOPE?.startsWith("win32:")) process.exit(79);
	if (!/^[a-f0-9]{64}$/.test(process.env.MPEP_CHRISTINA_NATIVE_SCAN_KEY)) process.exit(80);
	process.stderr.write("fixture diagnostic");
}
writeFileSync("writer-ran-" + process.pid, "");
createInterface({ input: process.stdin }).on("line", line => {
	const { id, type } = JSON.parse(line);
	console.log(JSON.stringify({ id, type: "response", command: type, success: true, data: { pid: process.pid } }));
});
`);
	const isolated = isolatedEnvironment(dir);
	const previous = Object.keys(isolated).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, isolated);
	const launches: ChristinaProcessContainment[] = [];
	t.after(async () => {
		try {
			for (const control of launches) {
				const { proc } = control;
				if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) continue;
				const closed = once(proc, "close");
				await control.stop().catch(() => proc.kill());
				await closed;
			}
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	});
	return {
		dir, entry,
		launch(launch = launchChristinaProcess, command = process.execPath) {
			const control = launch({ command, args: [entry], cwd: dir, env: process.env });
			launches.push(control);
			let stdout = "", stderr = "";
			control.proc.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
			control.proc.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
			return { control, closed: once(control.proc, "close"), stdout: () => stdout, stderr: () => stderr };
		},
		writerRan(pid: number) { return fs.existsSync(join(dir, `writer-ran-${pid}`)); },
	};
}

function assertNonCleanDrain(control: ChristinaProcessContainment, code: number | null): void {
	assert.ok(typeof code === "number" && code > 1, "startup failed but the helper returned a native receipt");
	assert.equal(control.confirmed(), true);
	assert.equal(control.writerExitCode!(code), null, "drain must not synthesize a writer exit");
	assert.equal(control.writerExitCode!(0), null, "an unauthenticated zero is not a writer exit");
}

function assertSuspendedWriterDrained(f: ReturnType<typeof fixture>, pid: number): void {
	assert.ok(Number.isSafeInteger(pid) && pid > 0, "CreateProcess must have returned a real writer PID");
	assert.equal(f.writerRan(pid), false, "the writer never passed the authorization gate");
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the exact suspended writer is gone");
}

test("Windows CreateProcess failure returns authenticated non-clean drain", options, async t => {
	const f = fixture(t);
	const { control, closed, stderr } = f.launch(launchChristinaProcess, join(f.dir, "no-such-writer.exe"));
	await assert.rejects(control.waitForWriter(), /did not register a writer/);
	const [code, signal] = await closed;
	assert.equal(signal, null);
	assert.match(stderr(), /Windows christina supervision failed: System\.ComponentModel\.Win32Exception[\s\S]*MpepChristinaJobV2\.Launch\(/);
	assertNonCleanDrain(control, code);
	await control.stop();
});

test("Windows PID publication failure drains the real suspended writer", options, async t => {
	const f = fixture(t);
	let jobDir = "";
	const mkdtemp = fs.mkdtempSync;
	// Provision the collision before the helper spawns. Only the fixture's local
	// filesystem setup is intercepted; File.Move and Job drain run natively.
	const seed = t.mock.method(fs, "mkdtempSync", (prefix: string) => {
		jobDir = mkdtemp(prefix);
		fs.mkdirSync(join(jobDir, "pid"));
		fs.writeFileSync(join(jobDir, "writer-exit"), `37:${"0".repeat(64)}`);
		return jobDir;
	});
	syncBuiltinESMExports();
	const { control, closed, stderr } = (() => {
		try { return f.launch(); }
		finally { seed.mock.restore(); syncBuiltinESMExports(); }
	})();
	let pid = 0;
	control.proc.prependOnceListener("exit", () => {
		// Read the unpublished announcement before the owner removes its state.
		try { pid = Number(fs.readFileSync(join(jobDir, "pid.tmp"), "utf8")); }
		catch { /* The assertion below reports a missing CreateProcess result. */ }
	});
	const [code, signal] = await closed;
	assert.equal(signal, null);
	assert.match(stderr(), /Windows christina supervision failed: System\.IO\.IOException/);
	assertSuspendedWriterDrained(f, pid);
	assertNonCleanDrain(control, code);
	await control.stop();
});

test("Windows RPC can restart after its PID publisher rejects a suspended launch", options, async t => {
	const f = fixture(t);
	assert.ok(rpcClient);
	const { ChristinaRpcClient, setChristinaPiEntryForTest } = rpcClient;
	const restore = setChristinaPiEntryForTest(f.entry);
	const client = new ChristinaRpcClient(f.dir, []);
	try {
		const failure = new Error("fixture PID publisher refused the lease");
		let rejectedPid = 0;
		await assert.rejects(client.start(pid => { rejectedPid = pid; throw failure; }), error => error === failure);
		assertSuspendedWriterDrained(f, rejectedPid);
		assert.equal(client.isProcessConfirmedDead(), true);
		await client.start();
		assert.equal(basename(guardian(client).spawnfile), "supervisor.exe");
		assert.deepEqual(await client.send({ type: "get_state" }), { pid: client.pid() });
	} finally {
		try { await client.gracefulStop(1_000, 1_000); }
		finally { restore(); }
	}
});

function guardian(client: unknown): ChildProcess {
	return (client as { proc: ChildProcess }).proc;
}

/** Keep the installed Pi CLI and real user profile entirely out of these launches. */
async function withClient(t: TestContext, exercise: (
	client: import("../../mpep/christina-mode/rpc-client.ts").ChristinaRpcClient,
	f: ReturnType<typeof fixture>, cache: string,
) => Promise<void>) {
	const f = fixture(t);
	assert.ok(rpcClient);
	const restore = rpcClient.setChristinaPiEntryForTest(f.entry);
	const client = new rpcClient.ChristinaRpcClient(f.dir, [], { CHECK_EXE_ENV: "1" });
	try {
		await exercise(client, f, join(f.dir, "pi", "mpep-cache", "christina-mode"));
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		try { if (!client.hasExited()) await client.gracefulStop(1_000, 1_000); }
		finally { restore(); }
	}
}

test("Windows abort inside the PID publisher keeps the real writer suspended through drain", options, async t => {
	await withClient(t, async (client, f) => {
		const cancel = new AbortController();
		let suspended = 0;
		const writes = t.mock.method(fs, "writeFileSync");
		syncBuiltinESMExports();
		await assert.rejects(client.start(pid => {
			suspended = pid;
			cancel.abort();
		}, cancel.signal), { name: "AbortError" });
		assert.equal(basename(guardian(client).spawnfile), "supervisor.exe");
		assert.equal(writes.mock.calls.some(call => basename(String(call.arguments[0])) === "go"), false);
		assertSuspendedWriterDrained(f, suspended);
		assert.equal(client.isProcessConfirmedDead(), true);
	});
});

test("Windows EXE queries the pinned image before exit despite upgrade and a broken cache receipt", options, async t => {
	await withClient(t, async (client, f, cache) => {
		await client.start(pid => assert.equal(f.writerRan(pid), false));
		const proc = guardian(client);
		const exe = proc.spawnfile;
		assert.equal(basename(exe), "supervisor.exe");
		assert.equal(dirname(dirname(exe)), join(cache, "windows-supervisor"));
		assert.equal(proc.spawnargs[1], "supervise");
		assert.equal(client.stderrText(), "fixture diagnostic");
		assert.deepEqual(await client.getState(), { pid: client.pid() });
		const changed = join(f.dir, "changed.cs");
		fs.copyFileSync(join(root, christinaDir, "process-windows-job-v2.cs"), changed);
		fs.appendFileSync(changed, "\n// simulated in-place upgrade\n");
		const newer = await prepareWindowsSupervisor(cache, new AbortController().signal, changed);
		try {
			assert.notEqual(newer.executable(), exe);
			assert.ok(fs.existsSync(exe));
			fs.writeFileSync(join(dirname(exe), "receipt"), "broken metadata");
			await assert.rejects(prepareWindowsSupervisor(cache, new AbortController().signal), /integrity/);
			const sync = t.mock.method(child, "execFileSync");
			syncBuiltinESMExports();
			const closed = once(proc, "close");
			client.killSync();
			assert.equal(proc.exitCode, null, "no async exit delivered yet");
			if (!process.versions.bun) {
				assert.equal(client.isProcessConfirmedDead(), true, client.stderrText());
				assert.equal(sync.mock.calls.length, 1);
				assert.equal(sync.mock.calls[0].arguments[0], exe);
				assert.deepEqual(sync.mock.calls[0].arguments[1], ["query", String(proc.pid), "4000"]);
			} else {
				assert.equal(client.isProcessConfirmedDead(), false);
				assert.equal(sync.mock.calls.length, 0);
			}
			await closed;
			assert.equal(client.isProcessConfirmedDead(), true);
		} finally { newer.release(); }
	});
});

test("Windows cache failure falls back before launch and still gates the writer", options, async t => {
	await withClient(t, async (client, f, cache) => {
		fs.mkdirSync(cache, { recursive: true });
		const obstruction = join(cache, "windows-supervisor");
		fs.writeFileSync(obstruction, "unrelated");
		await client.start(pid => assert.equal(f.writerRan(pid), false));
		assert.equal(basename(guardian(client).spawnfile), "powershell.exe");
		assert.equal(fs.readFileSync(obstruction, "utf8"), "unrelated");
	});
});

test("Windows retries only a proven missing image, never a created supervisor exiting without PID publication", options, async t => {
	await withClient(t, async (client, f, cache) => {
		const lease = await prepareWindowsSupervisor(cache, new AbortController().signal);
		const image = lease.executable();
		lease.release();
		const spawn = child.spawn;
		const calls: string[] = [];
		let drained = 0;
		client.onProcessExit(() => { drained++; });
		let missing = true;
		t.mock.method(child, "spawn", (file: string, args: string[], settings: import("node:child_process").SpawnOptions) => {
			calls.push(file);
			if (file !== image) return spawn(file, args, settings);
			if (missing) return spawn(join(f.dir, "missing.exe"), args, settings);
			// Exercise the real executable, but give it a mode that cannot create a writer.
			return spawn(file, ["invalid", ...args.slice(1)], settings);
		});
		syncBuiltinESMExports();
		await client.start();
		assert.deepEqual(calls.map(file => basename(file)), ["supervisor.exe", "powershell.exe"]);
		assert.equal(drained, 0, "an intermediate missing image is not the worker exit");
		await client.gracefulStop();
		assert.equal(drained, 1);
		missing = false;
		calls.length = 0;
		await assert.rejects(client.start(), /did not register a writer/);
		assert.deepEqual(calls, [image]);
		assert.equal(client.isProcessConfirmedDead(), false, "an arbitrary exit is not proof of drain");
	});
});

test("Windows delayed supervisor PID still binds the real EXE and its native exit", options, async t => {
	await withClient(t, async client => {
		const spawn = child.spawn;
		const calls = t.mock.method(child, "spawn", (file: string, args: string[], settings: child.SpawnOptions) => {
			const proc = spawn(file, args, settings);
			const pid = proc.pid;
			Object.assign(proc, { pid: undefined });
			proc.prependOnceListener("spawn", () => {
				assert.equal(guardian(client), proc);
				assert.equal(client.isProcessConfirmedDead(), false);
				Object.assign(proc, { pid });
			});
			return proc;
		});
		syncBuiltinESMExports();
		await client.start();
		const proc = guardian(client);
		assert.equal(basename(proc.spawnfile), "supervisor.exe");
		assert.equal(calls.mock.calls.length, 1);
		assert.deepEqual(await client.getState(), { pid: client.pid() });
		const closed = once(proc, "close");
		client.killSync();
		assert.equal(client.isProcessConfirmedDead(), !process.versions.bun);
		await closed;
		assert.equal(client.isProcessConfirmedDead(), true);
	});
});

test("Windows pending creation stays owned through cancellation, early close and ambiguous errors", options, async t => {
	await withClient(t, async (client, _f, cache) => {
		const lease = await prepareWindowsSupervisor(cache, new AbortController().signal);
		const image = lease.executable();
		lease.release();
		let reached = Promise.withResolvers<NodeJS.ProcessEnv>();
		const calls = t.mock.method(child, "spawn", (file: string, _args: string[], settings: child.SpawnOptions) => {
			assert.equal(file, image);
			reached.resolve(settings.env!);
			return Object.assign(new EventEmitter(), {
				exitCode: null, signalCode: null, unref() {}, kill: () => assert.fail("no known handle"),
			});
		});
		syncBuiltinESMExports();
		for (const reason of ["abort", "stop", "timeout", "close", "error", "spawn-error", "abort-missing"]) {
			reached = Promise.withResolvers<NodeJS.ProcessEnv>();
			const before = calls.mock.calls.length;
			const signal = new AbortController();
			let notices = 0, published = 0;
			client.onProcessExit(() => { notices++; });
			if (reason === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
			const startup = client.start(() => { published++; }, signal.signal);
			const env = await reached.promise;
			const dir = env.MPEP_CHRISTINA_JOB_DIR!;
			const proc = guardian(client);
			assert.equal(client.hasExited(), false);
			assert.equal(client.isProcessConfirmedDead(), false);
			await assert.rejects(client.start(), /still active/);
			const missing = Object.assign(new Error("missing"), { code: "ENOENT", syscall: "spawn" });
			const rejected = assert.rejects(startup, reason === "timeout" ? /timed out/ : /abort|not confirmed|did not register/i);
			if (reason === "timeout") {
				t.mock.timers.tick(15_000);
				t.mock.timers.reset();
			} else if (reason === "close") proc.emit("close", null);
			else if (reason === "error") proc.emit("error", Object.assign(new Error("uncertain"), { code: "EIO", syscall: "spawn" }));
			else if (reason === "spawn-error") proc.emit("spawn");
			else if (reason === "stop") client.killSync();
			else signal.abort();
			if (["close", "error", "spawn-error"].includes(reason)) proc.emit("error", missing);
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(client.isProcessConfirmedDead(), false, reason);
			assert.equal(client.hasExited(), false, reason);
			assert.equal(notices, 0);
			assert.ok(fs.existsSync(join(dir, "stop")), reason);
			assert.equal(fs.existsSync(join(dir, "go")), false);
			if (reason === "abort-missing") {
				proc.emit("error", missing);
			} else {
				// A late native creation sees the existing stop sentinel. Only
				// its actual receipt, not a late PID, can finish the drain.
				if (reason !== "spawn-error") {
					Object.assign(proc, { pid: 123 });
					proc.emit("spawn");
				}
				assert.equal(client.isProcessConfirmedDead(), false);
				proc.emit("exit", Number(env.MPEP_CHRISTINA_JOB_DRAIN_CODE), null);
			}
			proc.emit("close", null);
			await rejected;
			assert.equal(notices, 1, reason);
			assert.equal(client.isProcessConfirmedDead(), true);
			assert.equal(published, 0);
			assert.equal(calls.mock.calls.length, before + 1, "no fallback or late launch");
			assert.equal(fs.readdirSync(dirname(image)).some(name => name.startsWith("use-")), false);
		}
	});
});

test("Windows cancelled preparation cannot launch after the lock is released", options, async t => {
	await withClient(t, async (client, _f, cache) => {
		const lease = await prepareWindowsSupervisor(cache, new AbortController().signal);
		const dir = dirname(lease.executable());
		lease.release();
		const lock = join(dirname(dir), `.lock-${basename(dir).slice(3, 35)}`);
		fs.mkdirSync(lock);
		const token = join(lock, `owner-${process.pid}-${randomUUID()}`);
		fs.writeFileSync(token, "");
		const launches = t.mock.method(child, "spawn");
		syncBuiltinESMExports();
		for (const stop of ["kill", "killSync", "gracefulStop", "signal"] as const) {
			const signal = new AbortController();
			const pending = client.start(undefined, signal.signal);
			const rejected = assert.rejects(pending, { name: "AbortError" });
			await delay(75);
			if (stop === "signal") signal.abort();
			else await client[stop]();
			await rejected;
		}
		fs.unlinkSync(token);
		fs.rmdirSync(lock);
		await delay(100);
		assert.equal(launches.mock.calls.length, 0);
	});
});

test("Windows 10s compiler timeout falls back only inside the original 15s budget", options, async t => {
	await withClient(t, async client => {
		const now = performance.now.bind(performance);
		let elapsed = 0;
		t.mock.method(performance, "now", () => now() + elapsed);
		const launches = t.mock.method(child, "spawn");
		let finish!: (error: Error) => void;
		let compiling = Promise.withResolvers<number>();
		t.mock.method(child, "execFile", (...args: unknown[]) => {
			finish = args.at(-1) as typeof finish;
			compiling.resolve((args[2] as { timeout: number }).timeout);
		});
		syncBuiltinESMExports();
		for (const reason of ["expired", "cancel", "stop", "fallback"]) {
			compiling = Promise.withResolvers<number>();
			const cancel = new AbortController();
			const start = client.start(undefined, cancel.signal);
			assert.equal(await compiling.promise, 10_000);
			// Advance the monotonic clock without firing the overall timer:
			// even a delayed timer must not grant a second preparation budget.
			elapsed += reason === "expired" ? 15_000 : 10_000;
			finish(Object.assign(new Error("compiler timeout"), { killed: true }));
			if (reason === "cancel") cancel.abort();
			if (reason === "stop") client.killSync();
			if (reason === "fallback") {
				await start;
				assert.equal(basename(guardian(client).spawnfile), "powershell.exe");
				assert.equal(launches.mock.calls.length, 1);
			} else {
				await assert.rejects(start, reason === "expired" ? /preparation timed out/ : /abort/i);
				await new Promise<void>(resolve => setImmediate(resolve));
				assert.equal(launches.mock.calls.length, 0);
			}
		}
	});
});

test("Windows 12s lock timeout may use PowerShell but cannot extend a spent 15s budget", options, async t => {
	await withClient(t, async (client, _f, cache) => {
		const lease = await prepareWindowsSupervisor(cache, new AbortController().signal);
		const dir = dirname(lease.executable());
		lease.release();
		const lock = join(dirname(dir), `.lock-${basename(dir).slice(3, 35)}`);
		fs.mkdirSync(lock);
		const owner = `owner-${process.pid}-${randomUUID()}`;
		fs.writeFileSync(join(lock, owner), "");
		const read = fs.readdirSync;
		let elapsed = 0;
		// First exhaust the entire budget. Then observe the live lock at
		// 11,999 ms and again at 12,000 ms before allowing the fallback.
		const increments = [15_000, 11_999, 1];
		const clock = t.mock.method(performance, "now", () => elapsed);
		t.mock.method(fs, "readdirSync", (path: string) => {
			if (path === lock) elapsed += increments.shift() ?? 15_000;
			return read(path);
		});
		const launches = t.mock.method(child, "spawn");
		syncBuiltinESMExports();
		await assert.rejects(client.start(), /preparation timed out/);
		assert.equal(launches.mock.calls.length, 0);
		await client.start();
		clock.mock.restore();
		assert.equal(elapsed, 27_000);
		assert.equal(launches.mock.calls.length, 1);
		assert.equal(basename(guardian(client).spawnfile), "powershell.exe");
		assert.deepEqual(read(lock), [owner]);
	});
});

test("Windows delayed compiler completion cannot spawn after stop or preparation timeout", options, async t => {
	await withClient(t, async (client, _f, cache) => {
		let finish!: (error: Error) => void;
		const launches = t.mock.method(child, "spawn");
		const compiler = t.mock.method(child, "execFile", (...args: unknown[]) => {
			finish = args.at(-1) as typeof finish;
		});
		syncBuiltinESMExports();
		for (const reason of ["stop", "timeout"]) {
			const previous = compiler.mock.calls.length;
			if (reason === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
			const start = client.start();
			const rejection = assert.rejects(start, reason === "stop" ? /abort/i : /timed out/i);
			const deadline = performance.now() + 3000;
			while (compiler.mock.calls.length === previous) {
				assert.ok(performance.now() < deadline, "reached async compiler");
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			if (reason === "stop") client.killSync();
			else t.mock.timers.tick(15_000);
			await rejection;
			finish(new Error("late compilation failure"));
			if (reason === "timeout") t.mock.timers.reset();
			await delay(25);
			const records = fs.readdirSync(join(cache, "windows-supervisor"));
			assert.equal(records.length, 1);
			assert.match(records[0], /^\.failed-v1-[0-9a-f]{64}$/);
			assert.equal(launches.mock.calls.length, 0, "no EXE or fallback after cancellation");
		}
	});
});

test("Windows successful compilation after cancellation publishes no use token or worker", options, async t => {
	await withClient(t, async (client, _f, cache) => {
		const exec = child.execFile;
		const compiling = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<() => void>();
		const launches = t.mock.method(child, "spawn");
		t.mock.method(child, "execFile", (file: string, args: string[], settings: child.ExecFileOptions, done: (error: Error | null) => void) => {
			compiling.resolve();
			return exec(file, args, settings, error => {
				completion.resolve(() => { done(error); assert.ifError(error); });
			});
		});
		syncBuiltinESMExports();
		const cancel = new AbortController();
		const start = client.start(undefined, cancel.signal);
		await compiling.promise;
		cancel.abort();
		await assert.rejects(start, { name: "AbortError" });
		const finish = await completion.promise;
		finish();
		await new Promise<void>(resolve => setImmediate(resolve));
		const root = join(cache, "windows-supervisor");
		const versions = fs.readdirSync(root);
		assert.equal(versions.length, 1);
		assert.match(versions[0], /^v1-[0-9a-f]{64}$/);
		assert.deepEqual(fs.readdirSync(join(root, versions[0])).sort(), ["receipt", "supervisor.exe"]);
		assert.equal(launches.mock.calls.length, 0);
	});
});

test("Windows resident V2 PowerShell calls remain loadable alongside the new EXE entry", options, async t => {
	const f = fixture(t);
	const v2 = join(root, christinaDir, "process-windows-job-v2.cs");
	const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const check = [
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -LiteralPath $env:V2_SOURCE",
		"[MpepChristinaJobV2].GetMethods() | Where-Object { $_.Name -eq 'Run' } | ForEach-Object { $_.GetParameters().Length }",
	].join("; ");
	const lengths = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", check], {
		cwd: f.dir, timeout: 10_000, encoding: "utf8", windowsHide: true, env: { ...process.env, V2_SOURCE: v2 },
	});
	assert.deepEqual(lengths.trim().split(/\s+/).sort(), ["8", "9"]);
	const { control, closed, stdout } = f.launch();
	assert.equal(basename(control.proc.spawnfile), "powershell.exe");
	const pid = await control.waitForWriter();
	assert.equal(f.writerRan(pid), false);
	control.authorizeWriter();
	control.proc.stdin!.end('{"type":"get_state","id":"legacy"}\n');
	const [code] = await closed;
	assert.equal(JSON.parse(stdout()).data.pid, pid);
	assert.equal(control.writerExitCode!(code), 0);
});

async function assertMemberReply(dir: string, pid: number, pidOnly: boolean): Promise<void> {
	const nonce = randomUUID();
	fs.writeFileSync(join(dir, "members-request"), `${nonce}:${pid}`, { flag: "wx" });
	const member = pidOnly ? "[1-9]\\d{0,9}" : "[1-9]\\d{0,9}@[1-9]\\d{0,18}";
	const deadline = performance.now() + 2_000;
	while (performance.now() < deadline) {
		try {
			const reply = fs.readFileSync(join(dir, "members-response"), "utf8");
			assert.match(reply, new RegExp(`^${nonce}:${member}(?:,${member})*\\n$`));
			const members = reply.slice(nonce.length + 1, -1).split(",");
			assert.ok(members.some(entry => entry.split("@")[0] === String(pid)), "the reply includes the real writer");
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await delay(25);
	}
	assert.fail(`The native helper did not answer the membership request for ${pid}`);
}

test("resident 3608556 and b31dc5f Windows launchers use the upgraded on-disk helpers", options, async t => {
	const f = fixture(t);
	const fromGit = (baseline: string, name: string) => execFileSync("git", ["show", `${baseline}:${christinaDir}/${name}`], {
		cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
	});
	const launcherName = "process-windows.ts";
	const legacyHelper = "process-windows-job.cs";
	const exitDecoder = "process-windows-exit.ts";
	const installed = join(f.dir, "installed");
	fs.mkdirSync(installed);
	const launcherFile = join(installed, launcherName);
	const url = pathToFileURL(launcherFile).href;
	const launchers: Array<{ version: string; launch: typeof launchChristinaProcess }> = [];
	for (const version of ["3608556", "b31dc5f"]) {
		let archivedLauncher: Buffer;
		try { archivedLauncher = fromGit(version, launcherName); }
		catch { t.skip(`The ${version} Git baseline is unavailable.`); return; }
		fs.writeFileSync(launcherFile, archivedLauncher);
		fs.writeFileSync(join(installed, legacyHelper), fromGit(version, legacyHelper));
		if (version === "b31dc5f") fs.writeFileSync(join(installed, exitDecoder), fromGit(version, exitDecoder));
		const { launchWindowsChristinaProcess: launch } = await import(`${url}?resident=${version}`);
		launchers.push({ version, launch });
	}

	// Both historical modules are already loaded from this same install path.
	// Neither has started its native helper before the on-disk replacement.
	const currentLauncher = "process/windows/launcher.ts";
	fs.mkdirSync(dirname(join(installed, currentLauncher)), { recursive: true });
	for (const name of [
		legacyHelper, "process-windows-job-v2.cs",
		currentLauncher, "process/windows/exit.ts", "process/windows/scan.ts",
	]) {
		fs.copyFileSync(join(root, christinaDir, name), join(installed, name));
	}
	const currentUrl = pathToFileURL(join(installed, currentLauncher)).href;
	const { launchWindowsChristinaProcess: current } = await import(`${currentUrl}?updated`);
	launchers.push({ version: "current", launch: current });

	for (const { version, launch } of launchers) {
		const pidOnly = version === "3608556";
		const { control, closed, stdout, stderr } = f.launch(launch);
		const pid = await control.waitForWriter();
		assert.equal(f.writerRan(pid), false);
		const jobDirs = fs.readdirSync(f.dir).filter(name => name.startsWith("mpep-christina-job-"));
		assert.equal(jobDirs.length, 1);
		const jobDir = join(f.dir, jobDirs[0]);
		assert.equal(fs.existsSync(join(jobDir, "creating")), pidOnly);
		const nativeMarker = join(jobDir, "scan-v1");
		if (version === "current") assert.equal(fs.readFileSync(nativeMarker, "utf8"), `native-v1:${pid}\n`);
		else assert.equal(fs.existsSync(nativeMarker), false, "historical launchers do not opt into the native scan");
		control.authorizeWriter();
		await assertMemberReply(jobDir, pid, pidOnly);
		control.proc.stdin!.end('{"type":"get_state","id":"upgrade"}\n');
		const [code, signal] = await closed;
		assert.equal(signal, null);
		assert.deepEqual(JSON.parse(stdout()).data, { pid }, stderr());
		assert.equal(control.confirmed(), true);
		if (pidOnly) {
			assert.equal(code, 0, "the five-argument caller receives the writer's raw status");
		} else {
			assert.notEqual(code, 0, "a clean receipt is not the helper's raw zero");
			assert.equal(control.writerExitCode!(code), 0);
		}

		// The two old synchronous paths poll a marker (3608556) or compile
		// MpepChristinaJob.PrintExitCode (b31dc5f); the synchronous compatibility entry still uses V2.
		if (process.versions.bun && !pidOnly) continue;
		const cancelled = f.launch(launch);
		const suspendedPid = await cancelled.control.waitForWriter();
		cancelled.control.force();
		assert.equal(cancelled.control.confirmed(), true, `${version} verified before Node delivers exit`);
		const [cancelCode] = await cancelled.closed;
		assertSuspendedWriterDrained(f, suspendedPid);
		if (pidOnly) assert.equal(cancelCode, 1);
		else assertNonCleanDrain(cancelled.control, cancelCode);
	}
});
