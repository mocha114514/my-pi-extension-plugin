import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { basename, dirname, join } from "node:path";
import test, { before, beforeEach } from "node:test";

const linuxModule = await import("../../mpep/usage/process/linux.ts");
const storage = await import("../../mpep/usage/storage.ts");
const { linuxStart } = linuxModule.default ?? linuxModule;
export const { validOwner, errorCode } = storage.default ?? storage;

// Redirect only the lock module's dependencies to the in-memory exports below.
// Never invoke the lock unless every binding was intercepted.
const target = new URL("../../mpep/usage/ledger/lock.ts", import.meta.url).href;
let withLedgerLock;
before(async () => {
	const imports = new Set(["node:fs/promises", "../process/index.ts", "node:timers/promises", "../storage.ts"]);
	const intercepted = new Set();
	const hooks = registerHooks({
		// Keep the lock's static imports visible to the resolver instead of letting
		// the test loader bundle them. Only erase types; run the original logic.
		load(url, context, next) {
			if (url !== target) return next(url, context);
			const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"));
			return { format: "module", source, shortCircuit: true };
		},
		resolve(specifier, context, next) {
			if (context.parentURL !== target || !imports.has(specifier)) return next(specifier, context);
			intercepted.add(specifier);
			return { url: import.meta.url, shortCircuit: true };
		},
	});
	try {
		const lock = await import(target);
		assert.deepEqual(intercepted, imports);
		withLedgerLock = lock.withLedgerLock;
	} finally {
		hooks.deregister();
	}
});

const root = "memory";
const directory = join(root, "ledger-lock");
const boot = "12345678-1234-5678-9abc-123456789abc";
function linux(ticks) {
	const pid = 1234567;
	const stat = `${pid} (synthetic) S ${"0 ".repeat(18)}${ticks}`;
	return { platform: "linux", host: "a".repeat(64), pid, start: linuxStart(stat, boot) };
}

let local, limit, entries, attempts, probe, failure;
beforeEach(t => {
	local = linux("12345678");
	limit = 255;
	entries = new Set([directory]);
	attempts = [];
	probe = "unknown";
	failure = undefined;
	t.mock.method(process, "kill", (_pid, signal) => {
		assert.equal(signal, 0);
		if (probe === "unknown") throw Object.assign(new Error("synthetic denial"), { code: "EPERM" });
		return true;
	});
});

export const currentOwner = async () => local;
export const probeOwner = async () => probe;
// Stop at the first wait instead of sleeping. Both writers must already have
// tickets in the same queue, regardless of which representation came first.
export async function setTimeout() {
	const tickets = [...entries].filter(path => dirname(dirname(path)) === directory);
	assert.deepEqual(tickets.map(path => basename(path)), ["t1", "t2"]);
	throw new Error("blocked on contender");
}

export async function mkdir(path) {
	if (path === directory) return;
	assert.ok(entries.has(dirname(path)));
	if (dirname(path) === directory) {
		attempts.push(basename(path));
		if (failure) throw failure;
	}
	const bytes = Buffer.byteLength(basename(path));
	if (bytes > limit) throw Object.assign(new Error(`claim ${bytes} bytes > ${limit}`), { code: "ENAMETOOLONG" });
	assert.ok(!entries.has(path));
	entries.add(path);
}

export async function readdir(path) {
	assert.ok(entries.has(path));
	return [...entries].filter(item => dirname(item) === path).map(item => basename(item));
}

export async function rmdir(path) {
	assert.deepEqual(await readdir(path), []);
	assert.ok(entries.delete(path));
}

// The pre-fix reader's exact claim-name grammar and owner validator.
function legacyOwner(name) {
	const match = /^[a-f0-9-]{36}\.([A-Za-z0-9_-]+)$/.exec(name);
	assert.ok(match);
	const owner = JSON.parse(Buffer.from(match[1], "base64url").toString());
	assert.ok(validOwner(owner));
	return owner;
}

const sizes = () => attempts.map(name => Buffer.byteLength(name));

// A lock from the existing protocol whose start time could not be determined.
// With the same PID, substituting a truncated start instead would cause eviction.
test("the original reader waits on a start:null owner even when its own start is known", async () => {
	local = linux("1234567");
	const payload = Buffer.from(JSON.stringify({ ...local, start: null })).toString("base64url");
	const claim = join(directory, "11111111-1111-4111-8111-111111111111." + payload);
	entries.add(claim);
	entries.add(join(claim, "t1"));
	const original = new Set(entries);
	await assert.rejects(withLedgerLock(root, async () => assert.fail("entered")), /blocked on contender/);
	assert.deepEqual(entries, original);
});

test("Linux claim limit: a full identity that fits exactly stays intact", async () => {
	local = linux("1234567");
	await withLedgerLock(root, async () => {
		assert.deepEqual(sizes(), [255]);
		assert.deepEqual(legacyOwner(attempts[0]), local);
	});
});

test("Linux claim limit: one extra tick digit still publishes one legacy-readable ticket", async () => {
	let entered = 0;
	await withLedgerLock(root, async () => {
		entered++;
		assert.deepEqual(sizes(), [256, 199]);
		const [claim] = await readdir(directory);
		assert.deepEqual(legacyOwner(claim), { ...local, start: null });
		assert.deepEqual(await readdir(join(directory, claim)), ["t1"]);
	});
	assert.equal(entered, 1);
	assert.deepEqual(await readdir(directory), []);
});

test("a capable filesystem keeps even a long Linux identity unmodified", async () => {
	limit = 512;
	local = linux("18446744073709551615");
	await withLedgerLock(root, async () => {
		assert.deepEqual(sizes(), [272]);
		assert.deepEqual(legacyOwner(attempts[0]), local);
	});
});

for (const first of ["full", "short"]) {
	for (const state of ["alive", "unknown"]) {
		test(`full and short claims share ticket order: ${first} first, ${state} owner`, async () => {
			probe = state;
			const full = linux("1234567");
			const short = { ...linux("12345678"), pid: 1234568 };
			local = first === "full" ? full : short;
			await withLedgerLock(root, async () => {
				const holder = new Set(entries);
				local = first === "full" ? short : full;
				await assert.rejects(
					withLedgerLock(root, async () => assert.fail("second writer entered")),
					/blocked on contender/,
				);
				assert.deepEqual(entries, holder);
				assert.deepEqual(sizes(), first === "full" ? [255, 256, 199] : [256, 199, 255]);
			});
			assert.deepEqual(await readdir(directory), []);
		});
	}
}

test("unsupported limits, other platforms and unrelated errors fail without entering", async () => {
	limit = 198;
	const work = async () => assert.fail("entered without a claim");
	await assert.rejects(withLedgerLock(root, work), { code: "ENAMETOOLONG" });
	assert.deepEqual(sizes(), [256, 199]);
	for (const platform of ["linux", "win32", "darwin"]) {
		attempts = [];
		local = { ...local, platform, start: platform === "linux" ? null : "123456789012345678" };
		await assert.rejects(withLedgerLock(root, work), { code: "ENAMETOOLONG" });
		assert.equal(attempts.length, 1);
	}
	attempts = [];
	local = linux("12345678");
	failure = Object.assign(new Error("synthetic I/O error"), { code: "EIO" });
	await assert.rejects(withLedgerLock(root, work), { code: "EIO" });
	assert.deepEqual(sizes(), [256]);
	assert.deepEqual(await readdir(directory), []);
});
