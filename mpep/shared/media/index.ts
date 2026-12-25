import { resolveMediaBinaries } from "./ffmpeg/distribution/index.ts";
import { createReader } from "./reader.ts";
import type { MediaReader, TrackReader, VideoReader } from "./types.ts";

export type * from "./types.ts";
export { frameSlotCount } from "./video/sampling.ts";

/** cacheDir is the MPEP cache root. Construction performs no I/O or installation. */
export function createMediaReader(cacheDir: string): MediaReader & VideoReader & TrackReader {
	return createReader(signal => resolveMediaBinaries(cacheDir, signal));
}
