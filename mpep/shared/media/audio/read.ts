import { checkInterval, decodeArgs, MAX_OUTPUT_BYTES } from "../ffmpeg/input.ts";
import type { SourceInfo } from "../ffmpeg/probe.ts";
import { runMediaProcess } from "../ffmpeg/process.ts";
import type { MediaAudio, ReadAudioOptions } from "../types.ts";

const HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

function rateError(rate: number): RangeError | undefined {
	if (!Number.isInteger(rate) || rate < 1 || rate > 384000) return new RangeError("Invalid audio sample rate");
}

export function planAudio(options: ReadAudioOptions): ReadAudioOptions {
	checkInterval(options);
	const { startSeconds, endSeconds, sampleRate } = options;
	const error = sampleRate === undefined ? undefined : rateError(sampleRate);
	if (error) throw error;
	return { startSeconds, endSeconds, sampleRate };
}

/** A non-seekable WAV muxer cannot backpatch the two RIFF lengths. Wrap the
 * actual PCM payload ourselves, including when a track ends before the video. */
export function wavFromPcm(pcm: Buffer, rate: number, channels: number): Buffer {
	const blockAlign = channels * BYTES_PER_SAMPLE;
	if (!pcm.length || pcm.length % blockAlign) throw new Error("Incomplete PCM audio");
	const header = Buffer.alloc(HEADER_BYTES);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // WAVE_FORMAT_PCM
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * blockAlign, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

export async function decodeAudio(
	ffmpeg: string,
	file: string,
	source: SourceInfo,
	options: ReadAudioOptions,
	signal?: AbortSignal,
): Promise<MediaAudio> {
	return decodePreparedAudio(ffmpeg, file, prepareAudio(source, options), signal);
}

/** Plan once from the existing probe. Only a definite capacity failure may
 * preempt frame decoding; other audio errors wait for the normal audio stage. */
export function prepareAudio({ audio, probe }: SourceInfo, options: ReadAudioOptions) {
	if (!audio) return { error: new Error("Media has no audio track") };
	const { startSeconds, endSeconds } = options;
	if (endSeconds > probe.durationSeconds) return { error: new RangeError("Audio time out of range") };
	const rate = options.sampleRate ?? audio.sampleRate;
	const error = rateError(rate);
	if (error) return { error };
	if (!Number.isInteger(audio.channels) || audio.channels < 1) return { error: new Error("Invalid audio channels") };
	// A classic PCM header is widely playable for mono and stereo.
	const channels = Math.min(audio.channels, 2);
	const blockAlign = channels * BYTES_PER_SAMPLE;
	const maxSamples = Math.floor((MAX_OUTPUT_BYTES - HEADER_BYTES) / blockAlign);
	// A short track can end well before the video. Count from the requested
	// start (including any leading silence), not from the first audio packet.
	const trackEnd = audio.endSeconds ?? probe.durationSeconds;
	const estimatedEnd = Math.min(endSeconds, trackEnd);
	const capacityEnd = startSeconds + maxSamples / rate;
	// A six-decimal probe endpoint can round up by half a microsecond.
	// Compare endpoints instead of rounding a fractional sample up to a whole
	// block. Only a metadata boundary gets this allowance, never a user cut.
	const rounding = estimatedEnd === trackEnd ? 0.5e-6 : 0;
	if (estimatedEnd > capacityEnd + rounding) {
		return { overLimit: true, error: new RangeError("Audio output limit exceeded") };
	}
	return { index: audio.index, startSeconds, endSeconds, rate, channels, blockAlign, maxSamples };
}

export async function decodePreparedAudio(
	ffmpeg: string,
	file: string,
	plan: ReturnType<typeof prepareAudio>,
	signal?: AbortSignal,
): Promise<MediaAudio> {
	if (plan.error) throw plan.error;
	const { index, startSeconds, endSeconds, rate, channels, blockAlign, maxSamples } = plan;
	// Metadata can understate the audio length. Trim only to the requested
	// interval and reject oversized PCM at the pipe, not by truncating it.
	const samples = Math.ceil((endSeconds - startSeconds) * rate);
	// Anchor sample zero to the requested time, not to the first decoded
	// sample. Preserve a delayed track's leading silence and cap any resampler
	// rounding at the number of samples that fit the half-open interval.
	const filters = [
		`atrim=start=${startSeconds.toFixed(6)}:end=${endSeconds.toFixed(6)}`,
		`asetpts=PTS-${startSeconds.toFixed(6)}/TB`,
		`aresample=${rate}:first_pts=0`,
		`atrim=end_sample=${samples}`,
	];
	const { data } = await runMediaProcess(ffmpeg, [
		...decodeArgs(file, index, startSeconds),
		"-af", filters.join(","),
		"-ar", String(rate), "-ac", String(channels),
		"-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
	], Math.min(samples, maxSamples) * blockAlign, signal);
	const wav = wavFromPcm(data, rate, channels);
	// Count complete output frames, including any leading silence inserted by
	// first_pts. Neither the probe nor the requested cut proves how much arrived.
	const frames = data.byteLength / blockAlign;
	return { startSeconds, pcmDurationSeconds: frames / rate, mimeType: "audio/wav", data: wav };
}
