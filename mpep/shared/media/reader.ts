import { decodeAudio, decodePreparedAudio, planAudio, prepareAudio } from "./audio/read.ts";
import { localMediaFile } from "./ffmpeg/input.ts";
import { probeFile, type SourceInfo } from "./ffmpeg/probe.ts";
import { checkAbort, waitForSetup, withMediaSlot } from "./ffmpeg/process.ts";
import type { MediaFileVersion, MediaReader, TrackReader, VideoReader } from "./types.ts";
import { decodeFrames } from "./video/read.ts";
import { checkFrameSource, planFrames } from "./video/sampling.ts";

type ResolveBinaries = (signal?: AbortSignal) => Promise<{ ffmpeg: string; ffprobe: string }>;

/** Bind the runtime resolver once. No file or pending lookup is shared across reads. */
export function createReader(
	resolveBinaries: ResolveBinaries,
): MediaReader & VideoReader & TrackReader & { readonly fileVersions: true } {
	function read<T>(
		path: string | MediaFileVersion,
		signal: AbortSignal | undefined,
		consume: (
			ffmpeg: string, file: string, source: SourceInfo,
			verify: () => Promise<void>, version: MediaFileVersion,
		) => T | Promise<T>,
	): Promise<T> {
		return withMediaSlot(signal, async () => {
			const { file, version, checkRevision } = await waitForSetup(localMediaFile(path), signal);
			async function verify() {
				checkAbort(signal);
				await waitForSetup(checkRevision(), signal);
				checkAbort(signal);
			}
			checkAbort(signal);
			// Only verified revisions are cached. Let this request's verification
			// unwind before recycling its slot; never forward a private abort reason.
			const { ffmpeg, ffprobe } = await resolveBinaries(signal).catch(error => {
				checkAbort(signal);
				throw error;
			});
			checkAbort(signal);
			// Binary setup can itself await filesystem work. Never give the probe
			// a changed file, or reopen the caller's alias after resolving it.
			if (typeof path !== "string") await verify();
			const source = await probeFile(ffprobe, file, signal);
			checkAbort(signal);
			return consume(ffmpeg, file, source, verify, version);
		});
	}

	return {
		fileVersions: true,
		probe(path, signal, onVerified) {
			return read(path, signal, async (_, __, source, verify, version) => {
				if (onVerified) {
					await verify();
					onVerified(version);
				}
				return source.probe;
			});
		},
		readTracks(path, select, signal) {
			return read(path, signal, async (ffmpeg, file, source, verify, version) => {
				const selection = select(source.probe);
				const framesPlan = selection.frames && planFrames(selection.frames);
				const audioPlan = selection.audio && planAudio(selection.audio);

				await verify();
				const output = audioPlan && prepareAudio(source, audioPlan);
				if (framesPlan && output?.overLimit) {
					// Preserve the frame errors already knowable before decoding.
					checkFrameSource(framesPlan, source);
					throw output.error;
				}
				const frames = framesPlan
					? await decodeFrames(ffmpeg, file, source, framesPlan, signal, selection.checkFrameBytes)
					: [];
				if (framesPlan) {
					selection.validateFrames?.(frames);
					await verify();
				}
				const audio = output && await decodePreparedAudio(ffmpeg, file, output, signal);
				if (audio) await verify();
				const result = { source: source.probe, frames, audio };
				return typeof path === "string" ? result : { ...result, verified: version };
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
