import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import test, { before, beforeEach } from "node:test";

// Load the actual installer, substituting only its filesystem, cache and clock.
// Refuse to run if the test loader ever bypasses the in-memory bindings.
const target = new URL("../../../mpep/shared/media/ffmpeg/distribution/installer.mjs", import.meta.url).href;
let install;
before(async () => {
	const imports = new Set(["node:fs/promises", "./cache.mjs", "node:timers/promises"]);
	const intercepted = new Set();
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (context.parentURL !== target || !imports.has(specifier)) return next(specifier, context);
			intercepted.add(specifier);
			return { url: import.meta.url, shortCircuit: true };
		},
	});
	try {
		const module = await import(target);
		assert.deepEqual(intercepted, imports);
		install = module.installDistribution;
	} finally {
		hooks.deregister();
	}
});

const directory = resolve("synthetic-install");
const lock = join(directory, ".install-lock");
const distribution = { directory, windows: true, files: [{ tool: "mock", path: join(directory, "mock") }] };
const unexpected = () => assert.fail("Unexpected download, binary access or publication");
const run = () => install(distribution, unexpected, { approved: ["mock"] });
const fault = code => Object.assign(new Error(code), { code });
const competitor = `${process.pid}-00000000-0000-4000-8000-000000000001`;
let state;

beforeEach(t => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	t.mock.method(process, "kill", (pid, signal) => {
		assert.equal(pid, process.pid);
		assert.equal(signal, 0);
		return true; // A simulated live process; never query an OS process.
	});
	state = {
		entries: undefined, owner: undefined, directory: true, mtime: 0, attempts: [], waits: [], removals: 0,
		unlinkFailures: [], removeError: undefined, installError: undefined, onWait: undefined,
		advance: ms => t.mock.timers.tick(ms),
	};
});

export const isReady = unexpected, publish = unexpected, access = unexpected, chmod = unexpected;
export const matchesBinary = async () => true;
export async function recordInstallation() {
	if (state.installError) throw state.installError;
}

export async function setTimeout(ms) {
	assert.ok(ms > 0 && state.waits.length < 3, "release must remain bounded");
	state.waits.push(ms);
	state.advance(ms);
	state.onWait?.();
}

export async function mkdir(path) {
	if (path === directory) return;
	assert.equal(path, lock);
	if (state.entries) throw fault("EEXIST");
	state.entries = new Set();
	state.mtime = Date.now();
}

export async function writeFile(path, data, options) {
	assert.equal(dirname(path), lock);
	assert.equal(data, "");
	assert.equal(options.flag, "wx");
	assert.equal(state.entries.size, 0);
	state.owner = basename(path);
	assert.ok(state.owner.startsWith(`${process.pid}-`));
	state.entries.add(state.owner);
}

export async function lstat(path) {
	if (path === lock && state.entries) return { isDirectory: () => state.directory, mtimeMs: state.mtime };
	if (dirname(path) === lock && state.entries?.has(basename(path))) return { isFile: () => true };
	throw fault("ENOENT");
}

export async function readdir(path) {
	assert.equal(path, lock);
	return [...state.entries];
}

export async function unlink(path) {
	state.attempts.push(path);
	assert.equal(path, join(lock, state.owner));
	const failure = state.unlinkFailures.shift();
	if (failure) throw failure;
	if (!state.entries?.delete(basename(path))) throw fault("ENOENT");
	state.mtime = Date.now();
}

export async function rmdir(path) {
	assert.equal(path, lock);
	state.removals++;
	if (state.removeError) throw state.removeError;
	if (state.entries.size) throw fault("ENOTEMPTY");
	state.entries = undefined;
}

for (const code of ["EBUSY", "EINTR", ...(process.platform === "win32" ? ["EPERM"] : [])]) {
	test(`install lock: transient ${code} retries only our ticket and allows another install`, async () => {
		state.unlinkFailures.push(fault(code), fault(code));
		await run();
		assert.deepEqual(state.waits, [25, 75]);
		assert.deepEqual(state.attempts, Array(3).fill(join(lock, state.owner)));
		assert.equal(state.removals, 1);
		assert.equal(state.entries, undefined);
		await run();
		assert.equal(state.removals, 2);
	});
}

test("install lock: exhausted retries surface cleanup failure without taking a live lock", async () => {
	const error = fault("EBUSY");
	state.unlinkFailures.push(error, error, error);
	await assert.rejects(run(), e => e === error);
	assert.deepEqual(state.waits, [25, 75]);
	assert.equal(state.attempts.length, 3);
	state.advance(86_400_000);
	await assert.rejects(run(), { code: "INSTALL_BUSY" });
	assert.equal(state.attempts.length, 3);
	assert.equal(state.removals, 0);
});

for (const scenario of ["new owner", "extra entry", "empty", "missing", "not a directory"]) {
	test(`install lock: stop after ownership changes during backoff (${scenario})`, async () => {
		state.unlinkFailures.push(fault("EBUSY"));
		state.onWait = () => {
			if (scenario === "new owner") state.entries = new Set([competitor]);
			if (scenario === "extra entry") state.entries.add(competitor);
			if (scenario === "empty") state.entries.clear();
			if (scenario === "missing") state.entries = undefined;
			if (scenario === "not a directory") state.directory = false;
		};
		await assert.rejects(run(), { code: "EBUSY" });
		assert.deepEqual(state.waits, [25]);
		assert.equal(state.attempts.length, 1);
		assert.equal(state.removals, 0);
	});
}

test("install lock: permanent failures never retry", async () => {
	const error = fault("EROFS");
	state.unlinkFailures.push(error);
	await assert.rejects(run(), e => e === error);
	assert.deepEqual(state.waits, []);
	assert.equal(state.attempts.length, 1);
	assert.equal(state.removals, 0);
});

test("install lock: no retry after unlink; leave empty directory recovery to the existing protocol", async () => {
	state.removeError = fault("EBUSY");
	await assert.rejects(run(), e => e === state.removeError);
	assert.equal(state.removals, 1);
	assert.deepEqual(state.waits, []);
	state.removeError = undefined;
	state.advance(59_999);
	await assert.rejects(run(), { code: "INSTALL_BUSY" });
	state.advance(1);
	await run();
	assert.equal(state.entries, undefined);
});

for (const stage of ["unlink", "rmdir"]) {
	test(`install lock: ${stage} failure cannot replace the installation error`, async () => {
		state.installError = fault("INTEGRITY");
		if (stage === "unlink") state.unlinkFailures.push(...Array(3).fill(fault("EBUSY")));
		else state.removeError = fault("EBUSY");
		await assert.rejects(run(), e => e === state.installError);
		assert.equal(state.attempts.length, stage === "unlink" ? 3 : 1);
		assert.equal(state.removals, stage === "unlink" ? 0 : 1);
	});
}
