import { decodeAudio, planAudio } from "./audio/read.ts";
import { resolveMediaBinaries } from "./ffmpeg/distribution/index.ts";
import { localMediaPath } from "./ffmpeg/input.ts";
import { probeFile, type SourceInfo } from "./ffmpeg/probe.ts";
import { checkAbort, waitForSetup, withMediaSlot } from "./ffmpeg/process.ts";
import type { MediaReader, VideoReader } from "./types.ts";
import { decodeFrames } from "./video/read.ts";
import { planFrames } from "./video/sampling.ts";

export type * from "./types.ts";

/** cacheDir is the MPEP cache root. Construction performs no I/O or installation. */
export function createMediaReader(cacheDir: string): MediaReader & VideoReader {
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
		readVideo(path, select, signal) {
			return read(path, signal, async (ffmpeg, file, source) => {
				const selection = select(source.probe);
				const frames = selection
					? await decodeFrames(ffmpeg, file, source, planFrames(selection), signal)
					: [];
				return { source: source.probe, frames };
			});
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
