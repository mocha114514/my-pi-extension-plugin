import { decodeAudio, planAudio } from "./audio/read.ts";
import { localMediaFile } from "./ffmpeg/input.ts";
import { probeFile, type SourceInfo } from "./ffmpeg/probe.ts";
import { checkAbort, waitForSetup, withMediaSlot } from "./ffmpeg/process.ts";
import type { MediaReader, TrackReader, VideoReader } from "./types.ts";
import { decodeFrames } from "./video/read.ts";
import { planFrames } from "./video/sampling.ts";

type ResolveBinaries = (signal?: AbortSignal) => Promise<{ ffmpeg: string; ffprobe: string }>;

/** Bind the runtime resolver once. No file or pending lookup is shared across reads. */
export function createReader(resolveBinaries: ResolveBinaries): MediaReader & VideoReader & TrackReader {
	function read<T>(
		path: string,
		signal: AbortSignal | undefined,
		consume: (ffmpeg: string, file: string, source: SourceInfo, checkRevision: () => Promise<void>) => T | Promise<T>,
	): Promise<T> {
		return withMediaSlot(signal, async () => {
			const { file, checkRevision } = await waitForSetup(localMediaFile(path), signal);
			checkAbort(signal);
			// Only verified revisions are cached. Let this request's verification
			// unwind before recycling its slot; never forward a private abort reason.
			const { ffmpeg, ffprobe } = await resolveBinaries(signal).catch(error => {
				checkAbort(signal);
				throw error;
			});
			checkAbort(signal);
			const source = await probeFile(ffprobe, file, signal);
			checkAbort(signal);
			return consume(ffmpeg, file, source, checkRevision);
		});
	}

	return {
		probe(path, signal) {
			return read(path, signal, (_, __, source) => source.probe);
		},
		readTracks(path, select, signal) {
			return read(path, signal, async (ffmpeg, file, source, checkRevision) => {
				const selection = select(source.probe);
				const framesPlan = selection.frames && planFrames(selection.frames);
				const audioPlan = selection.audio && planAudio(selection.audio);
				const verify = async () => {
					checkAbort(signal);
					await waitForSetup(checkRevision(), signal);
					checkAbort(signal);
				};

				await verify();
				const frames = framesPlan ? await decodeFrames(ffmpeg, file, source, framesPlan, signal) : [];
				if (framesPlan) {
					selection.validateFrames?.(frames);
					await verify();
				}
				const audio = audioPlan && await decodeAudio(ffmpeg, file, source, audioPlan, signal);
				if (audio) await verify();
				return { source: source.probe, frames, audio };
			});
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
