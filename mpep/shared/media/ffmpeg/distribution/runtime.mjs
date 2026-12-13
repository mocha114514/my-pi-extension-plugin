import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isReady } from "./cache.mjs";
import { distributionFor, manualInstructions } from "./release.mjs";

// Runtime has no dependency on the installer. Recheck on every request so a
// manual repair works in the same session, without relying on an npm marker.
export async function resolvePair(distribution) {
	if (!await isReady(distribution)) throw new Error(manualInstructions(distribution));
	const [ffmpeg, ffprobe] = distribution.files;
	return { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path };
}

export function resolveMediaBinaries(cacheDir) {
	return resolvePair(distributionFor(cacheDir));
}

// Only used if the target directory cannot store the persistent marker.
const shownInProcess = new Set();

export async function notifyIfMissing(cacheDir, notify, locale) {
	const distribution = distributionFor(cacheDir);
	const marker = join(distribution.directory, ".notice-shown");
	if (shownInProcess.has(marker) || await access(marker).then(() => true, () => false)) return;
	if (await isReady(distribution, { forNotice: true })) return;

	// Claim the notice exclusively so concurrent TUI sessions cannot both
	// consume it. A missing/unwritable cache must not hide the warning.
	let claimed = false;
	try {
		await mkdir(distribution.directory, { recursive: true });
		await writeFile(marker, "", { flag: "wx", mode: 0o600 });
		claimed = true;
	} catch (error) {
		if (error.code === "EEXIST" || shownInProcess.has(marker)) return;
	}
	try {
		notify(manualInstructions(distribution, locale));
		if (!claimed) shownInProcess.add(marker);
	} catch {
		// A dead UI did not deliver the notice. Let the next TUI try again.
		if (claimed) await unlink(marker).catch(() => {});
	}
}
