import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isReady, matchesBinary, publish, recordInstallation } from "./cache.mjs";
import { distributionFor, hasLocalPaths, isLocalExecutable, manualInstructions } from "./release.mjs";

// npm runs the workspace lifecycle before the root lifecycle. Delegate even on
// a cold cache: a failed request must not start again in the second hook.
// In a standalone copy (including npm --prefix ./mpep), the prefix is cwd.
export function deferToRoot(cwd, env) {
	const prefix = env.npm_config_local_prefix || env.INIT_CWD;
	return env.npm_lifecycle_event === "postinstall"
		&& env.npm_package_name === "mpep-extensions"
		&& Boolean(prefix)
		&& relative(prefix, cwd) === "mpep";
}

// Git installs omit the SDK. Mirror Pi's expansion for absolute profiles only:
// npm's cwd and INIT_CWD can both be the checkout, not the parent Pi's cwd.
// Pi passes --agent-dir as an absolute path; a relative environment override
// must wait for the running extension, which knows the actual profile.
export function installCacheDir(env, home) {
	let agent = env.PI_CODING_AGENT_DIR;
	if (!agent) return resolve(home, ".pi", "agent", "mpep-cache");
	if (process.platform === "win32" && !agent.includes("\\")) {
		const drive = agent.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (drive) agent = `${drive[1].toUpperCase()}:/${drive[2] ?? ""}`;
	}
	if (agent === "~" || agent.startsWith("~/") || (process.platform === "win32" && agent.startsWith("~\\"))) {
		agent = join(home, agent.slice(2));
	} else if (agent.startsWith("file://")) {
		agent = fileURLToPath(agent);
	}
	if (!isLocalExecutable(agent)) return undefined;
	if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(agent)) return undefined;
	return resolve(agent, "mpep-cache");
}

function ownerIsGone(pid) {
	try {
		process.kill(pid, 0); // Existence check only, not a signal.
		return false;
	} catch (error) {
		return error.code === "ESRCH";
	}
}

// Recheck the exact PID-UUID ticket after each wait. An unreadable directory,
// replacement link or second entry is not evidence that we still own the lock.
async function stillOwnsLock(lock, owner) {
	try {
		if (!(await lstat(lock)).isDirectory()) return false;
		const entries = await readdir(lock);
		return entries.length === 1 && join(lock, entries[0]) === owner && (await lstat(owner)).isFile();
	} catch {
		return false;
	}
}

async function releaseInstall(lock, owner) {
	const waits = [25, 75];
	for (let attempt = 0; ; attempt++) {
		try {
			await unlink(owner);
			break;
		} catch (error) {
			// On Windows a sharing conflict can temporarily deny deletion.
			const transient = error.code === "EBUSY" || error.code === "EINTR" ||
				(process.platform === "win32" && error.code === "EPERM");
			if (!transient || attempt >= waits.length) throw error;
			await delay(waits[attempt]);
			if (!await stillOwnsLock(lock, owner)) throw error;
		}
	}
	// Without our ticket the directory has no provable owner. Never retry
	// rmdir by path; leave a failed removal to the existing empty-lock recovery.
	await rmdir(lock);
}

// The lock is shared by npm and all Pi processes using this release/target.
// A unique owner name prevents two stale-lock cleaners from unlinking a new
// owner's file. Never recursively remove the directory or evict a live PID.
async function claimInstall(directory) {
	const lock = join(directory, ".install-lock");
	const busy = () => Object.assign(new Error("FFmpeg installation in progress"), { code: "INSTALL_BUSY" });
	try {
		await mkdir(lock);
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		const info = await lstat(lock);
		if (!info.isDirectory()) throw busy();
		const entries = await readdir(lock);
		if (entries.length === 0) {
			// A hard exit can split mkdir/writeFile or unlink/rmdir.
			if (Date.now() - info.mtimeMs < 60_000) throw busy();
		} else {
			const match = entries.length === 1 && /^(\d+)-[a-f0-9-]{36}$/.exec(entries[0]);
			if (!match || !ownerIsGone(Number(match[1]))) throw busy();
			await unlink(join(lock, entries[0])).catch(() => { throw busy(); });
		}
		// rmdir is nonrecursive: a live owner or unexpected entry blocks takeover.
		await rmdir(lock).catch(() => { throw busy(); });
		await mkdir(lock).catch(() => { throw busy(); });
	}
	const owner = join(lock, `${process.pid}-${randomUUID()}`);
	try {
		await writeFile(owner, "", { flag: "wx" });
	} catch (error) {
		await rmdir(lock).catch(() => {});
		throw error;
	}
	return () => releaseInstall(lock, owner);
}

// Hold one pinned asset at a time. Only authenticated bytes reach disk.
async function download(file, windows, request, { signal, onProgress }) {
	const timeout = AbortSignal.timeout(180_000);
	const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
	onProgress?.(file.tool, 0);
	const response = await request(file.url, { signal: abort });
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw Object.assign(new Error(`${file.tool}: HTTP ${response.status}`), { status: response.status });
	}

	const data = Buffer.alloc(file.size);
	const hash = createHash("sha256");
	let size = 0;
	let percent = 0;
	for await (const chunk of response.body) {
		abort.throwIfAborted();
		if (size + chunk.byteLength > file.size) {
			throw Object.assign(new Error(`${file.tool}: download exceeds pinned size`), { code: "INTEGRITY" });
		}
		data.set(chunk, size);
		hash.update(chunk);
		size += chunk.byteLength;
		const next = Math.floor(100 * size / file.size);
		if (next >= percent + 5 || next === 100) {
			percent = next;
			onProgress?.(file.tool, percent);
		}
	}
	abort.throwIfAborted();
	if (size !== file.size || hash.digest("hex") !== file.sha256) {
		throw Object.assign(new Error(`${file.tool}: size or SHA-256 mismatch`), { code: "INTEGRITY" });
	}
	await publish(file.path, data, windows ? 0o600 : 0o700, signal);
}

export async function installDistribution(distribution, request = fetch, options = {}) {
	const { directory, files, windows, target } = distribution;
	const { signal, approved } = options;
	if (!hasLocalPaths(distribution)) throw new Error("FFmpeg requires a local cache");
	if (!files.length) throw new Error(`Unsupported platform: ${target}`);
	signal?.throwIfAborted();
	// A valid, read-only installation needs no lock. Only the postinstall path
	// needs this fast path: the interactive caller already checked readiness.
	if (!approved && await isReady(distribution, { signal })) return recordInstallation(distribution);
	await mkdir(directory, { recursive: true });
	const release = await claimInstall(directory);
	try {
		for (const file of files) {
			const valid = await matchesBinary(file, signal);
			signal?.throwIfAborted();
			if (!valid) {
				// A sibling may have repaired a file during confirmation, or a new
				// one may have become corrupt. Never exceed the approved set.
				if (approved && !approved.includes(file.tool)) {
					throw Object.assign(new Error("FFmpeg cache changed"), { code: "INTEGRITY" });
				}
				await download(file, windows, request, options);
			} else if (!windows) {
				await access(file.path, constants.X_OK).catch(() => chmod(file.path, 0o700));
			}
		}
		signal?.throwIfAborted();
		await recordInstallation(distribution);
	} catch (error) {
		// A secondary cleanup failure must not mask the original installation error.
		await release().catch(() => {});
		throw error;
	}
	await release();
}

// Only report known categories and numeric HTTP statuses. Network and fs
// messages can contain proxy credentials, signed redirect URLs or local paths.
export function failure(error) {
	if (!error) return { state: "network" };
	if (error.code === "INTEGRITY") return { state: "integrity" };
	if (error.name === "TimeoutError" || error.cause?.code === "ETIMEDOUT") return { state: "timeout" };
	if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
		return { state: "http", status: error.status };
	}
	if (["EPERM", "EACCES", "ENOSPC", "EROFS", "EISDIR", "ENOTDIR", "EBUSY"].includes(error.code)) {
		return { state: "storage" };
	}
	return { state: "network" };
}

export async function postinstall({ cwd, env, home, request, warn }) {
	if (deferToRoot(cwd, env)) return;
	const cacheDir = installCacheDir(env, home);
	if (!cacheDir) {
		warn("MPEP: FFmpeg setup needs an absolute local agent directory. Run /m-ffmpeg in the Pi TUI.");
		return;
	}
	const distribution = distributionFor(cacheDir);
	if (!hasLocalPaths(distribution) || !distribution.files.length) {
		warn(manualInstructions(distribution));
		return;
	}
	try {
		await installDistribution(distribution, request);
	} catch (error) {
		// This warning may be hidden. The TUI independently detects an incomplete
		// pair, even if the script never ran or the cache could not be written.
		// Lifecycle warnings may persist in npm logs. Never relay arbitrary exception text.
		const result = failure(error);
		let reason = result.state;
		if (result.state === "http") reason = `HTTP ${result.status}`;
		else if (result.state === "storage" || error?.code === "INSTALL_BUSY") reason = error.code;
		warn(`${reason}\n${manualInstructions(distribution)}`);
	}
}
