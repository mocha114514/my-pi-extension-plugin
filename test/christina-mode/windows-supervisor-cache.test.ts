import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { prepareWindowsSupervisor, type WindowsSupervisor } from "../../mpep/christina-mode/windows-supervisor-cache.ts";

const options = { skip: process.platform !== "win32", timeout: 35_000 };
const moduleUrl = new URL("../../mpep/christina-mode/windows-supervisor-cache.ts", import.meta.url);
const original = fileURLToPath(new URL("process-windows-job-v2.cs", moduleUrl));
const entry = fileURLToPath(new URL("process-windows-entry.cs", moduleUrl));

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(join(tmpdir(), "win-cache-"));
	const cache = join(root, "windows-supervisor");
	const held: WindowsSupervisor[] = [];
	const source = join(root, "snapshot.cs");
	const main = join(root, "main.cs");
	fs.copyFileSync(original, source);
	fs.copyFileSync(entry, main);
	t.after(async () => {
		for (const lease of held) lease.release();
		await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8 });
	});
	return {
		root, cache, source, main,
		async get(signal = new AbortController().signal) {
			const lease = await prepareWindowsSupervisor(root, signal, source, main);
			held.push(lease);
			return lease;
		},
	};
}

test("Windows supervisor: concurrent foregrounds compile once and hits do not invoke PowerShell", options, async t => {
	const f = fixture(t);
	// Count actual compiler invocations, not successful publications. Two callers
	// per process also compete for the version before either lease is released.
	const script = `
		import child from 'node:child_process';
		import { syncBuiltinESMExports } from 'node:module';
		import { appendFileSync } from 'node:fs';
		const exec = child.execFile;
		child.execFile = function (...args) {
			appendFileSync('builds', 'x');
			return exec(...args);
		};
		syncBuiltinESMExports();
		const { prepareWindowsSupervisor } = await import(${JSON.stringify(moduleUrl.href)});
		const get = () => prepareWindowsSupervisor(process.cwd(), new AbortController().signal);
		const leases = await Promise.all([get(), get()]);
		console.log(JSON.stringify(leases.map(v => v.executable())));
		for (const lease of leases) lease.release();
	`;
	const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
		cwd: f.root, timeout: 20_000, windowsHide: true,
	});
	const results = await Promise.allSettled([run(), run(), run()]);
	const hit = await f.get();
	for (const result of results) {
		if (result.status === "rejected") throw result.reason;
		assert.deepEqual(JSON.parse(result.value.stdout), [hit.executable(), hit.executable()]);
	}
	await run();
	assert.equal(fs.readFileSync(join(f.root, "builds"), "utf8"), "x");
});

test("Windows supervisor: concurrent foregrounds share a failed build but a fresh request can retry", options, async t => {
	const f = fixture(t);
	// Hold the first compiler until both other processes have actually seen
	// its lock. Process startup timing alone cannot establish contention.
	const script = `
		import assert from 'node:assert/strict';
		import child from 'node:child_process';
		import fs from 'node:fs';
		import { syncBuiltinESMExports } from 'node:module';
		import { basename } from 'node:path';
		import { setTimeout as delay } from 'node:timers/promises';
		const read = fs.readdirSync;
		let waiting = false;
		fs.readdirSync = (dir, ...args) => {
			const result = read(dir, ...args);
			if (!waiting && basename(dir).startsWith('.lock-') && result.length) {
				waiting = true;
				fs.appendFileSync('waiting', 'x');
			}
			return result;
		};
		child.execFile = async (...args) => {
			fs.appendFileSync('builds', 'x');
			const deadline = performance.now() + 8000;
			while (performance.now() < deadline && (!fs.existsSync('waiting') || fs.statSync('waiting').size < 2)) {
				await delay(20);
			}
			args.at(-1)(new Error('compiler unavailable'));
		};
		syncBuiltinESMExports();
		const { prepareWindowsSupervisor } = await import(${JSON.stringify(moduleUrl.href)});
		await assert.rejects(prepareWindowsSupervisor(process.cwd(), new AbortController().signal),
			/compiler unavailable|Concurrent Windows supervisor build failed/);
	`;
	const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
		cwd: f.root, timeout: 20_000, windowsHide: true,
	});
	const results = await Promise.allSettled([run(), run(), run()]);
	for (const result of results) if (result.status === "rejected") throw result.reason;
	assert.equal(fs.readFileSync(join(f.root, "waiting"), "utf8"), "xx");
	assert.equal(fs.readFileSync(join(f.root, "builds"), "utf8"), "x");
	const retry = await f.get();
	assert.equal(basename(retry.executable()), "supervisor.exe");
	assert.deepEqual(fs.readdirSync(f.cache), [basename(dirname(retry.executable()))]);
});

test("Windows supervisor: changing the package mid-build cannot relabel different source bytes", options, async t => {
	const f = fixture(t);
	const pending = f.get();
	const deadline = performance.now() + 5_000;
	while (!fs.existsSync(f.cache) || !fs.readdirSync(f.cache).some(name => name.startsWith(".build-"))) {
		assert.ok(performance.now() < deadline, "the compiler ran asynchronously");
		await delay(10);
	}
	// Editing the package copy cannot change the input to the running compiler.
	fs.writeFileSync(f.main, "not valid C#");
	const pinned = await pending;
	assert.ok(fs.existsSync(pinned.executable()));
	await assert.rejects(f.get());
	fs.copyFileSync(entry, f.main);
	assert.equal((await f.get()).executable(), pinned.executable());
});

test("Windows supervisor: both sources invalidate; active versions survive pruning and damaged files rebuild", options, async t => {
	const f = fixture(t);
	const first = await f.get();
	const path = first.executable();
	const same = await f.get();
	assert.equal(same.executable(), path);
	same.release();
	await delay(20);
	fs.appendFileSync(f.source, "\n// new supervisor\n");
	const second = await f.get();
	const next = second.executable();
	assert.notEqual(next, path);
	assert.equal(first.executable(), path);
	first.release();
	fs.appendFileSync(f.main, "\n// new entry\n");
	const third = await f.get();
	assert.notEqual(third.executable(), next);
	assert.equal(fs.existsSync(path), false, "only the idle version was pruned");
	assert.equal(second.executable(), next);
	const damaged = third.executable();
	fs.writeFileSync(damaged, "MZbroken");
	assert.throws(() => third.executable(), /integrity/);
	assert.throws(() => third.executableForQuery(), /integrity/);
	await assert.rejects(f.get(), /integrity/, "do not overwrite a pinned version");
	third.release();
	const rebuilt = await f.get();
	assert.equal(rebuilt.executable(), damaged);
	assert.ok(fs.statSync(damaged).size > 1024);
	const unknown = join(dirname(next), "unrelated");
	fs.writeFileSync(unknown, "keep");
	second.release();
	await f.get();
	assert.equal(fs.readFileSync(unknown, "utf8"), "keep");
	assert.ok(fs.existsSync(next));
});

test("Windows supervisor: reject redirected cache roots and hard-linked binaries without touching targets", options, async t => {
	const f = fixture(t);
	const target = join(f.root, "outside");
	fs.mkdirSync(target);
	fs.symlinkSync(target, f.cache, "junction");
	await assert.rejects(f.get(), /cache/);
	assert.deepEqual(fs.readdirSync(target), []);
	fs.unlinkSync(f.cache);
	const lease = await f.get();
	const exe = lease.executable();
	const alias = join(target, "alias");
	fs.linkSync(exe, alias);
	assert.throws(() => lease.executableForQuery(), /Unsafe/);
	lease.release();
	await assert.rejects(f.get(), /Unsafe/);
	assert.equal(fs.statSync(alias).nlink, 2);
});

test("Windows supervisor: live owner retries transient token and empty lock release failures", options, async t => {
	const f = fixture(t);
	const image = (await f.get()).executable();
	const lock = join(f.cache, `.lock-${basename(dirname(image)).slice(3, 35)}`);
	const unlink = fs.unlinkSync;
	const rmdir = fs.rmdirSync;
	let tokens = 0, dirs = 0;
	const busy = () => Object.assign(new Error("temporarily busy"), { code: "EPERM" });
	t.mock.method(fs, "unlinkSync", (file: string) => {
		if (dirname(file) === lock && ++tokens === 1) throw busy();
		unlink(file);
	});
	t.mock.method(fs, "rmdirSync", (dir: string) => {
		if (dir === lock && ++dirs === 1) throw busy();
		rmdir(dir);
	});
	syncBuiltinESMExports();
	try {
		assert.equal((await f.get()).executable(), image);
		assert.equal(tokens, 1);
		const deadline = performance.now() + 2_000;
		while (fs.existsSync(lock) && performance.now() < deadline) await delay(25);
		assert.equal(fs.existsSync(lock), false, "released without a competing request or owner exit");
		assert.equal(tokens, 2);
		assert.equal(dirs, 2);
		// A successor can acquire the lock after unlink but before rmdir retries.
		dirs = 0;
		await f.get();
		const successor = `owner-${process.pid}-${randomUUID()}`;
		fs.writeFileSync(join(lock, successor), "", { flag: "wx" });
		fs.writeFileSync(join(lock, "unknown"), "keep");
		await delay(120);
		assert.deepEqual(fs.readdirSync(lock).sort(), [successor, "unknown"]);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("Windows supervisor: an abandoned lock recovers; cancelled live-lock wait does not publish", options, async t => {
	const f = fixture(t);
	const first = await f.get();
	const version = dirname(first.executable());
	first.release();
	const lock = join(f.cache, `.lock-${basename(version).slice(3, 35)}`);
	fs.mkdirSync(lock);
	const live = join(lock, `owner-${process.pid}-${randomUUID()}`);
	fs.writeFileSync(live, "");
	const pending = new AbortController();
	const waiting = f.get(pending.signal);
	await delay(80);
	pending.abort();
	await assert.rejects(waiting, { name: "AbortError" });
	assert.equal(fs.readdirSync(lock).length, 1);
	const { stdout } = await promisify(execFile)(process.execPath, ["-e", "console.log(process.pid)"], { windowsHide: true });
	fs.renameSync(live, join(lock, `owner-${stdout.trim()}-${randomUUID()}`));
	const recovered = await f.get();
	assert.equal(dirname(recovered.executable()), version);
	assert.equal(fs.existsSync(lock), false);
});
