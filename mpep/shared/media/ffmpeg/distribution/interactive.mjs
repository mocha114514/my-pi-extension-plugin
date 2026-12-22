import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isReady, matchesBinary } from "./cache.mjs";
import { installDistribution } from "./installer.mjs";
import { distributionFor, hasLocalPaths, manualInstructions, RELEASE } from "./release.mjs";
import { resolvePair } from "./runtime.mjs";

// .notice-shown belongs to the old, text-only warning. An independent claim
// gives those users exactly one interactive offer for this version and CPU.
const volatileClaims = new Set();

async function claimOffer(marker, automatic) {
	try {
		await mkdir(dirname(marker), { recursive: true });
		await writeFile(marker, "", { flag: "wx", mode: 0o600 });
		return { release: () => unlink(marker).catch(() => {}) };
	} catch (error) {
		if (error.code === "EEXIST" || volatileClaims.has(marker)) return automatic ? undefined : {};
		// A read-only cache cannot persist a decision. Still show the instructions.
		volatileClaims.add(marker);
		return { release: () => volatileClaims.delete(marker) };
	}
}

// Only report known categories and numeric HTTP statuses. Network and fs
// messages can contain proxy credentials, signed redirect URLs or local paths.
function failure(error) {
	if (error.code === "INTEGRITY") return { state: "integrity" };
	if (error.name === "TimeoutError" || error.cause?.code === "ETIMEDOUT") return { state: "timeout" };
	if (Number.isInteger(error.status)) return { state: "http", status: error.status };
	if (["EPERM", "EACCES", "ENOSPC", "EROFS", "EISDIR", "ENOTDIR", "EBUSY"].includes(error.code)) {
		return { state: "storage" };
	}
	return { state: "network" };
}

export async function requestRepair(options, distribution = distributionFor(options.cacheDir), request = fetch) {
	const { automatic, signal, locale, warn, confirm, onProgress } = options;
	const manual = manualInstructions(distribution, locale);
	if (!hasLocalPaths(distribution)) {
		// Even looking up the offer marker could contact a network share.
		if (!automatic && !signal.aborted) warn(manual, false);
		return { state: "quiet" };
	}
	const marker = join(distribution.directory, ".download-offered");
	try {
		if (automatic && (volatileClaims.has(marker) || await access(marker).then(() => true, () => false))) {
			return { state: "quiet" };
		}
		if (await isReady(distribution, { forNotice: automatic, signal })) {
			return { state: automatic ? "quiet" : "ready" };
		}
		signal.throwIfAborted();
		const needed = [];
		for (const file of distribution.files) {
			if (!await matchesBinary(file, signal)) needed.push(file);
		}
		signal.throwIfAborted();
		const claim = await claimOffer(marker, automatic);
		if (!claim) return { state: "quiet" };
		let accepted;
		try {
			signal.throwIfAborted();
			warn(manual, distribution.files.length > 0);
			if (!distribution.files.length) return { state: "quiet" };
			accepted = await confirm({
				version: RELEASE, target: distribution.target,
				tools: needed.map(file => file.tool).join(" + "),
				bytes: needed.reduce((sum, file) => sum + file.size, 0),
			});
			signal.throwIfAborted();
		} catch {
			// A closed session or undeliverable dialog is not a user decision.
			await claim.release?.();
			return { state: "quiet" };
		}
		if (accepted !== true) return { state: "quiet" };
		await installDistribution(distribution, request, {
			signal, onProgress, approved: needed.map(file => file.tool),
		});
		// Use the same gate as resolveMediaBinaries, not the startup receipt.
		await resolvePair(distribution, signal).catch(() => {
			throw Object.assign(new Error("Unusable media pair"), { code: "INTEGRITY" });
		});
		return { state: "installed" };
	} catch (error) {
		if (signal.aborted) return { state: "quiet" };
		if (error.code === "INSTALL_BUSY") return { state: "busy" };
		return { ...failure(error), manual };
	}
}
