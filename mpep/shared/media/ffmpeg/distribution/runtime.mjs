import { isReady } from "./cache.mjs";
import { distributionFor, manualInstructions } from "./release.mjs";

// Runtime has no dependency on the installer. Recheck on every request so a
// manual repair works in the same session, without relying on an npm marker.
export async function resolvePair(distribution, signal) {
	if (!await isReady(distribution, { signal })) throw new Error(manualInstructions(distribution));
	const [ffmpeg, ffprobe] = distribution.files;
	return { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path };
}

export function resolveMediaBinaries(cacheDir) {
	return resolvePair(distributionFor(cacheDir));
}
