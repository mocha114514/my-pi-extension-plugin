import { isReady } from "./cache.mjs";
import { distributionFor } from "./release.mjs";

export { isLocalExecutable } from "./release.mjs";

// Runtime has no dependency on the installer. Recheck on every request so a
// manual repair works in the same session, without relying on an npm marker.
export async function resolvePair(distribution, signal) {
	if (!await isReady(distribution, { signal })) {
		signal?.throwIfAborted();
		// Tool errors enter the model transcript. Only the interactive repair UI
		// and installation hook should display URLs and local cache paths.
		throw new Error("FFmpeg/ffprobe unavailable. Run /m-ffmpeg in the Pi TUI for setup instructions.");
	}
	const [ffmpeg, ffprobe] = distribution.files;
	return { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path };
}

export function resolveMediaBinaries(cacheDir, signal) {
	return resolvePair(distributionFor(cacheDir), signal);
}
