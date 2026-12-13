import { decodeAudio, planAudio } from "./audio/read.ts";
import { resolveMediaBinaries } from "./ffmpeg/distribution/index.ts";
import { localMediaPath } from "./ffmpeg/input.ts";
import { probeFile, type SourceInfo } from "./ffmpeg/probe.ts";
import { checkAbort, waitForSetup, withMediaSlot } from "./ffmpeg/process.ts";
import type { MediaReader } from "./types.ts";
import { decodeFrames } from "./video/read.ts";
import { planFrames } from "./video/sampling.ts";

export type * from "./types.ts";

/** cacheDir is the MPEP cache root. Construction performs no I/O or installation. */
export function createMediaReader(cacheDir: string): MediaReader {
	function read<T>(
		path: string,
		signal: AbortSignal | undefined,
		consume: (ffmpeg: string, file: string, source: SourceInfo) => T | Promise<T>,
	): Promise<T> {
		return withMediaSlot(signal, async () => {
			const file = await waitForSetup(localMediaPath(path), signal);
			checkAbort(signal);
			const { ffmpeg, ffprobe } = await waitForSetup(resolveMediaBinaries(cacheDir), signal);
			const source = await probeFile(ffprobe, file, signal);
			checkAbort(signal);
			return consume(ffmpeg, file, source);
		});
	}

	return {
		probe(path, signal) {
			return read(path, signal, (_, __, source) => source.probe);
		},
		async readFrames(path, options, signal) {
			checkAbort(signal);
			const plan = planFrames(options);
			return read(path, signal, (ffmpeg, file, source) => decodeFrames(ffmpeg, file, source, plan, signal));
		},
		async readAudio(path, options, signal) {
			checkAbort(signal);
			const plan = planAudio(options);
			return read(path, signal, (ffmpeg, file, source) => decodeAudio(ffmpeg, file, source, plan, signal));
		},
	};
}
