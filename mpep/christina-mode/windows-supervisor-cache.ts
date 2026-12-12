import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "./worker/types.ts";

const versionName = /^v1-[a-f0-9]{64}$/;
const uniqueOwner = /^(?:owner|use)-([1-9]\d{0,9})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxExeBytes = 4 * 1024 * 1024;
const supervisorSource = fileURLToPath(new URL("./process-windows-job-v2.cs", import.meta.url));
const entrySource = fileURLToPath(new URL("./process-windows-entry.cs", import.meta.url));
const build = [
	"$ErrorActionPreference = 'Stop'",
	// A surviving compiler must not race recovery after its foreground dies.
	// Deny deletion of this exact owner's token for the duration of Add-Type.
	"$lock = [IO.File]::Open($env:CHRISTINA_BUILD_OWNER, 'Open', 'Read', 'Read')",
	"try { Add-Type -LiteralPath @('job.cs', 'entry.cs') -OutputAssembly 'supervisor.exe' -OutputType ConsoleApplication } finally { $lock.Dispose() }",
].join("; ");

export interface WindowsSupervisor {
	/** Admission requires the on-disk receipt. Queries use the digest pinned at admission. */
	executable(): string;
	executableForQuery(): string;
	release(): void;
}

function digest(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function regular(path: string, maximum: number): fs.Stats {
	const stat = fs.lstatSync(path);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error("Unsafe supervisor cache file.");
	return stat;
}

/** The configured Pi user directory is the trust anchor, not a worker cwd or TEMP.
 * Reject remote/device paths, junctions and file aliases. A digest detects damage;
 * it is not a signature against an attacker controlling the user's own Pi directory.
 */
function checkDirectory(path: string, create = false): void {
	const root = parse(path).root;
	if (!/^[a-z]:\\$/i.test(root)) throw new Error("Expected a local Windows supervisor cache.");
	let current = root;
	for (const part of path.slice(root.length).split("\\")) {
		if (!part || /[. ]$|:/.test(part)) throw new Error("Ambiguous supervisor cache path.");
		current = join(current, part);
		if (create && !fs.lstatSync(current, { throwIfNoEntry: false })) {
			try { fs.mkdirSync(current); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		if (!fs.lstatSync(current).isDirectory()) throw new Error("Unexpected supervisor cache link.");
	}
	const canonical = (fs.realpathSync.native ?? fs.realpathSync)(path);
	if (canonical.toLowerCase() !== path.toLowerCase()) throw new Error("Redirected supervisor cache.");
}

function unlinkToken(file: string): void {
	try {
		checkDirectory(dirname(file));
		if (regular(file, 0).size === 0) fs.unlinkSync(file);
	} catch { /* Missing, unverified, or still held by the compiler. */ }
}

function removeEmpty(dir: string): void {
	try {
		checkDirectory(dir);
		fs.rmdirSync(dir);
	} catch { /* Never recurse into an unrecognized or newly occupied path. */ }
}

// Only retry our exact UUID. A delayed retry must never unlink the next
// owner's token, and rmdir cannot remove a repopulated lock directory.
function releaseLock(token: string, attempt = 0): void {
	const dir = dirname(token);
	try {
		checkDirectory(dir);
		if (fs.lstatSync(token, { throwIfNoEntry: false })) {
			regular(token, 0);
			fs.unlinkSync(token);
		}
		fs.rmdirSync(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (attempt < 5 && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) {
			setTimeout(() => releaseLock(token, attempt + 1), 20 * 2 ** attempt).unref?.();
		}
	}
}

function abandoned(name: string): boolean {
	const pid = Number(uniqueOwner.exec(name)?.[1]);
	return pid > 0 && pid <= 0x7fffffff && !isPidAlive(pid);
}

/** Publish a populated directory, never an empty lock followed by a PID write.
 * A stale observer may unlink only the token it actually inspected. Another
 * owner's populated directory cannot be removed by a delayed rmdir.
 */
function tryLock(dir: string): { token: string; release(): void } | undefined {
	// Keep the Framework compiler's token path short. A prefix collision
	// only serializes two builds; the published version uses the full hash.
	const lock = join(dirname(dir), `.lock-${basename(dir).slice(3, 35)}`);
	if (fs.lstatSync(lock, { throwIfNoEntry: false })) {
		checkDirectory(lock);
		const entries = fs.readdirSync(lock);
		if (entries.length === 1 && entries[0].startsWith("owner-") && abandoned(entries[0])) {
			unlinkToken(join(lock, entries[0]));
		} else if (entries.length) return;
		removeEmpty(lock);
	}
	const name = `owner-${process.pid}-${randomUUID()}`;
	const staged = join(dirname(dir), `.${name}`);
	fs.mkdirSync(staged);
	try {
		fs.writeFileSync(join(staged, name), "", { flag: "wx" });
		fs.renameSync(staged, lock);
	} catch (error) {
		unlinkToken(join(staged, name));
		removeEmpty(staged);
		// On Windows a competing directory rename can return EPERM even if
		// the winner released its lock before this process could check again.
		const code = (error as NodeJS.ErrnoException).code;
		if (["EPERM", "EACCES", "EBUSY", "EEXIST", "ENOTEMPTY"].includes(code ?? "")) return;
		throw error;
	}
	const token = join(lock, name);
	return { token, release() { releaseLock(token); } };
}

// A failure changes the generation only for callers already contending for
// this version. A later request starts at the new generation and may retry.
function failureGeneration(path: string): string | undefined {
	if (!fs.lstatSync(path, { throwIfNoEntry: false })) return;
	regular(path, 64);
	const owner = fs.readFileSync(path, "utf8");
	if (!owner.startsWith("owner-") || !uniqueOwner.test(owner)) throw new Error("Unknown build failure record.");
	return owner;
}

/** Publish a complete generation before unlocking. A reader must never see
 * a partial write, and an unfamiliar record must not be overwritten. */
function publishFailure(path: string, previous: string | undefined, token: string): void {
	const root = dirname(path);
	checkDirectory(root);
	if (failureGeneration(path) !== previous) return;
	const staged = join(root, `.${basename(token)}.failed`);
	fs.writeFileSync(staged, basename(token), { flag: "wx" });
	try {
		fs.renameSync(staged, path);
	} catch (error) {
		if (failureGeneration(staged) === basename(token)) fs.unlinkSync(staged);
		throw error;
	}
}

async function acquire(dir: string, signal: AbortSignal) {
	const deadline = performance.now() + 12_000;
	while (performance.now() < deadline) {
		signal.throwIfAborted();
		try {
			checkDirectory(dirname(dir));
			const lock = tryLock(dir);
			if (lock) return lock;
		} catch (error) {
			// The winner may remove its lock between lstat and enumeration.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await delay(40, undefined, { signal });
	}
	throw new DOMException("Timed out waiting for the Windows supervisor build.", "TimeoutError");
}

function contents(dir: string): string[] {
	checkDirectory(dir);
	const pins: string[] = [];
	for (const name of fs.readdirSync(dir)) {
		if (name === "supervisor.exe" || name === "receipt") continue;
		if (!name.startsWith("use-") || !uniqueOwner.test(name)) throw new Error("Unknown supervisor cache contents.");
		try {
			regular(join(dir, name), 0);
			pins.push(name);
		} catch (error) {
			// A previous helper can release its pin while this directory is read.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return pins;
}

function imageDigest(dir: string): string {
	const exe = join(dir, "supervisor.exe");
	if (regular(exe, maxExeBytes).size < 2) throw new Error("Empty supervisor.");
	const bytes = fs.readFileSync(exe);
	if (bytes[0] !== 77 || bytes[1] !== 90) throw new Error("Invalid Windows supervisor image.");
	return digest(bytes);
}

function verify(dir: string, version: string, expected?: string): string {
	const receipt = join(dir, "receipt");
	regular(receipt, 160);
	const record = fs.readFileSync(receipt, "utf8");
	const hash = imageDigest(dir);
	if (record !== `${version}:${hash}\n` || (expected && hash !== expected)) {
		throw new Error("Windows supervisor integrity check failed.");
	}
	return hash;
}

/** Called only under the version lock. Live pins cover even the gaps before
 * spawn and between native exit and Node's synchronous receipt query. */
function discardIdle(dir: string, pins: string[]): boolean {
	if (!pins.every(abandoned)) return false;
	for (const name of pins) unlinkToken(join(dir, name));
	if (contents(dir).length) return false;
	const files = [join(dir, "supervisor.exe"), join(dir, "receipt")]
		.filter(file => fs.lstatSync(file, { throwIfNoEntry: false }));
	for (const file of files) regular(file, Number.MAX_SAFE_INTEGER);
	for (const file of files) fs.unlinkSync(file);
	fs.rmdirSync(dir);
	return true;
}

function prune(root: string, current: string): void {
	const currentBirth = fs.lstatSync(join(root, current), { bigint: true }).birthtimeNs;
	for (const name of fs.readdirSync(root)) {
		if (name === current || !versionName.test(name)) continue;
		const dir = join(root, name);
		try {
			const lock = tryLock(dir);
			if (!lock) continue;
			try {
				const pins = contents(dir);
				if (fs.lstatSync(dir, { bigint: true }).birthtimeNs >= currentBirth) continue;
				verify(dir, name);
				discardIdle(dir, pins);
			} finally { lock.release(); }
		} catch { /* A busy, unknown or unverifiable version is not ours to collect. */ }
	}
}

async function compile(dir: string, version: string, owner: string, sources: Buffer[]): Promise<void> {
	const stage = join(dirname(dir), `.build-${randomUUID()}`);
	fs.mkdirSync(stage);
	const identity = fs.lstatSync(stage, { bigint: true });
	const checkStage = () => {
		checkDirectory(stage);
		const stat = fs.lstatSync(stage, { bigint: true });
		if (!identity.ino || stat.ino !== identity.ino || stat.dev !== identity.dev) throw new Error("Build directory changed.");
	};
	let published = false;
	try {
		// Compile immutable snapshots, not package paths which an upgrade can replace.
		fs.writeFileSync(join(stage, "job.cs"), sources[0], { flag: "wx" });
		fs.writeFileSync(join(stage, "entry.cs"), sources[1], { flag: "wx" });
		const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		// Do not kill a shared build on one waiter's cancellation. Aborting
		// execFile could report completion before PowerShell closes the lock.
		// The caller can detach immediately; the bounded build owns no writer.
		await new Promise<void>((accept, reject) => {
			execFile(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", build], {
				cwd: stage, windowsHide: true, timeout: 10_000,
				env: { ...process.env, CHRISTINA_BUILD_OWNER: owner },
			}, error => {
				if (error?.killed) reject(new DOMException("Windows supervisor build timed out.", "TimeoutError"));
				else if (error) reject(error);
				else accept();
			});
		});
		checkStage();
		const exe = join(stage, "supervisor.exe");
		for (const [index, file] of ["job.cs", "entry.cs"].entries()) {
			const path = join(stage, file);
			regular(path, sources[index].length);
			if (!sources[index].equals(fs.readFileSync(path))) throw new Error("Supervisor build input changed.");
		}
		regular(exe, maxExeBytes);
		fs.writeFileSync(join(stage, "receipt"), `${version}:${digest(fs.readFileSync(exe))}\n`, { flag: "wx" });
		fs.unlinkSync(join(stage, "job.cs"));
		fs.unlinkSync(join(stage, "entry.cs"));
		contents(stage);
		verify(stage, version);
		fs.renameSync(stage, dir);
		published = true;
	} finally {
		if (!published) {
			checkStage();
			for (const name of ["job.cs", "entry.cs", "supervisor.exe", "receipt"]) {
				const file = join(stage, name);
				try {
					regular(file, maxExeBytes);
					fs.unlinkSync(file);
				} catch { /* Not created, locked, or not a private file. */ }
			}
			removeEmpty(stage);
		}
	}
}

export async function prepareWindowsSupervisor(
	christinaRoot: string, signal: AbortSignal, source = supervisorSource, entry = entrySource,
): Promise<WindowsSupervisor> {
	signal.throwIfAborted();
	const sources = await Promise.all([fs.promises.readFile(source), fs.promises.readFile(entry)]);
	const inputs = [build, process.arch, ...sources.map(digest)];
	const version = `v1-${digest(Buffer.from(JSON.stringify(inputs)))}`;
	const root = resolve(christinaRoot, "windows-supervisor");
	const dir = join(root, version);
	signal.throwIfAborted();
	checkDirectory(root, true);
	const failure = join(root, `.failed-${version}`);
	const generation = failureGeneration(failure);
	const lock = await acquire(dir, signal);
	try {
		signal.throwIfAborted();
		checkDirectory(root);
		regular(lock.token, 0);
		let hash: string | undefined;
		if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
			const pins = contents(dir);
			try { hash = verify(dir, version); }
			catch (error) {
				if (!discardIdle(dir, pins)) throw error;
			}
		}
		if (!hash) {
			if (failureGeneration(failure) !== generation) throw new Error("Concurrent Windows supervisor build failed.");
			try {
				await compile(dir, version, lock.token, sources);
				contents(dir);
				hash = verify(dir, version);
			} catch (error) {
				publishFailure(failure, generation, lock.token);
				throw error;
			}
			if (generation && failureGeneration(failure) === generation) fs.unlinkSync(failure);
		}
		signal.throwIfAborted();
		const pin = join(dir, `use-${process.pid}-${randomUUID()}`);
		fs.writeFileSync(pin, "", { flag: "wx" });
		try { prune(root, version); } catch { /* Housekeeping is optional. */ }
		let released = false;
		return {
			executable() {
				if (released) throw new Error("Windows supervisor version already released.");
				contents(dir);
				regular(pin, 0);
				verify(dir, version, hash);
				return join(dir, "supervisor.exe");
			},
			executableForQuery() {
				if (released) throw new Error("Windows supervisor version already released.");
				// Losing cache metadata cannot invalidate the already admitted image.
				checkDirectory(dir);
				if (imageDigest(dir) !== hash) throw new Error("Windows supervisor integrity check failed.");
				return join(dir, "supervisor.exe");
			},
			release() {
				if (!released) unlinkToken(pin);
				released = true;
			},
		};
	} finally { lock.release(); }
}
