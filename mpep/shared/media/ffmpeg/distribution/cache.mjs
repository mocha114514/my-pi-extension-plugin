import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { hasLocalPaths } from "./release.mjs";

// A revision can avoid repeat hashing in this process. Never trust a writable
// on-disk receipt to authorize execution or reuse during installation.
const verified = new Map();

async function revision(file) {
	const stat = await lstat(file.path, { bigint: true });
	if (!stat.isFile() || stat.size !== BigInt(file.size)) return undefined;
	return [file.sha256, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export async function matchesBinary(file, signal) {
	signal?.throwIfAborted();
	try {
		const before = await revision(file);
		if (!before) return false;
		if (verified.get(file.path) === before) return true;

		const hash = createHash("sha256");
		for await (const chunk of createReadStream(file.path, { signal })) hash.update(chunk);
		if (hash.digest("hex") !== file.sha256 || await revision(file) !== before) return false;
		verified.set(file.path, before);
		return true;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

// Only the startup notice may use this shortcut. It still checks permissions,
// file type, pinned size and both revisions before skipping the full hashes.
async function pairRevision({ files, windows }) {
	const revisions = [];
	for (const file of files) {
		const current = await revision(file);
		if (!current) return undefined;
		await access(file.path, windows ? constants.R_OK : constants.R_OK | constants.X_OK);
		revisions.push(current);
	}
	return revisions.join("\n");
}

// A receipt is a small ASCII fingerprint. Ignore non-files and unexpected
// sizes instead of reading an arbitrary cache entry on the startup path.
async function hasReceipt(path, stamp) {
	try {
		const info = await lstat(path);
		return info.isFile() && info.size === stamp.length && await readFile(path, "utf8") === stamp;
	} catch {
		return false;
	}
}

export async function isReady(distribution, { forNotice = false, signal } = {}) {
	if (!hasLocalPaths(distribution) || !distribution.files.length) return false;
	try {
		const stamp = await pairRevision(distribution);
		if (!stamp) return false;
		const receipt = join(distribution.directory, ".verified");
		if (forNotice && await hasReceipt(receipt, stamp)) return true;

		for (const file of distribution.files) {
			if (!await matchesBinary(file, signal)) return false;
		}
		if (await pairRevision(distribution) !== stamp) return false;
		if (forNotice) await saveReceipt(receipt, stamp);
		return true;
	} catch {
		// Inaccessible files need the same repair instructions as missing files.
		return false;
	}
}

// Called only after both pinned downloads (or existing binaries) passed SHA-256.
export async function recordInstallation(distribution) {
	const stamp = await pairRevision(distribution);
	if (!stamp) throw new Error("Incomplete FFmpeg installation");
	const path = join(distribution.directory, ".verified");
	if (!await hasReceipt(path, stamp)) await saveReceipt(path, stamp);
}

async function saveReceipt(path, stamp) {
	// A read-only cache can still contain a perfectly usable pair.
	await publish(path, stamp, 0o600).catch(() => {});
}

// The caller has already authenticated the bytes. Keep the staging file on
// the same filesystem and only clean up a path exclusively created by us.
export async function publish(path, data, mode, signal) {
	const temp = `${path}.${randomUUID()}.tmp`;
	const handle = await open(temp, "wx", mode);
	try {
		try {
			await handle.writeFile(data, { signal });
		} finally {
			await handle.close();
		}
		signal?.throwIfAborted();
		await rename(temp, path);
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}
