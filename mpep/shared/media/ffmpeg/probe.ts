import type { MediaProbe } from "../types.ts";
import { inputArgs, MAX_PIXELS, validSeconds } from "./input.ts";
import { runMediaProcess } from "./process.ts";

interface Stream {
	index: number;
	codec_type: string;
	width?: number;
	height?: number;
	avg_frame_rate?: string;
	r_frame_rate?: string;
	nb_frames?: string;
	side_data_list?: Array<{ rotation?: number }>;
	tags?: { rotate?: string };
	disposition?: { attached_pic?: number; timed_thumbnails?: number; still_image?: number };
	start_time?: string;
	duration?: string;
	sample_rate?: string;
	channels?: number;
}

interface ProbeOutput {
	streams: Stream[];
	format?: { duration?: string; start_time?: string; format_name?: string };
}

export interface SourceInfo {
	probe: MediaProbe;
	video?: { index: number; frameCount?: number; legacyRotation?: number };
	audio?: {
		index: number;
		sampleRate: number;
		channels: number;
		/** Optional playback-relative end for size preflight, never a decode cutoff. */
		endSeconds?: number;
	};
}

function frameRate(value?: string): number {
	if (!value) return 0;
	const [num, den = 1] = value.split("/").map(Number);
	const rate = num / den;
	return rate > 0 && Number.isFinite(rate) ? rate : 0;
}

function durationOf(format: ProbeOutput["format"], streams: Stream[]): number {
	const origin = Number(format?.start_time) || 0;
	const ends = streams.map((stream) => {
		const start = Number(stream.start_time);
		return (Number.isFinite(start) ? start - origin : 0) + Number(stream.duration);
	});
	// Track durations are lengths. Keep any delay relative to the container,
	// not its absolute start (which may be large, negative, or unrelated to FPS).
	if (ends.every((end) => end > 0 && validSeconds(end))) return Math.max(...ends);

	let duration = Number(format?.duration);
	// Matroska's segment duration can be the final packet's end timestamp.
	if (format?.format_name?.includes("matroska") && origin > 0 && duration > origin) duration -= origin;
	return validSeconds(duration) && duration > 0 ? duration : Math.max(...ends.filter(validSeconds));
}

/** Unlike the overall duration fallback, a shorter audio estimate requires
 * both explicit origins and a positive length on the selected stream. */
function audioEnd(format: ProbeOutput["format"], stream: Stream, durationSeconds: number): number | undefined {
	const origin = format?.start_time;
	if (![origin, stream.start_time, stream.duration].every(value => typeof value === "string" && value.trim())) return;
	const start = Number(stream.start_time) - Number(origin);
	const length = Number(stream.duration);
	const end = start + length;
	if (validSeconds(start) && length > 0 && end > start && end <= durationSeconds) return end;
}

export function parseProbe(data: Buffer): SourceInfo {
	try {
		const { streams, format } = JSON.parse(data.toString("utf8")) as ProbeOutput;
		const video = streams.find(({ codec_type, disposition }) => codec_type === "video"
			&& !disposition?.attached_pic && !disposition?.timed_thumbnails && !disposition?.still_image);
		const audio = streams.find((stream) => stream.codec_type === "audio");
		const tracks = [video, audio].filter((track): track is Stream => track !== undefined);
		if (!tracks.length || tracks.some(({ index }) => !Number.isSafeInteger(index) || index < 0)) throw new Error();

		const durationSeconds = durationOf(format, tracks);
		if (!validSeconds(durationSeconds) || durationSeconds <= 0) throw new Error();
		// Mirror the input autorotation applied before the crop filter. Prefer
		// the matrix even if the file also carries an obsolete rotate tag.
		const matrix = video?.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation;
		const legacyRotation = matrix === undefined && video?.tags?.rotate ? -Number(video.tags.rotate) : undefined;
		const rotation = matrix ?? legacyRotation ?? 0;
		if (!Number.isFinite(rotation)) throw new Error();
		const swap = Math.abs(rotation % 180) === 90;
		const width = (swap ? video?.height : video?.width) ?? 0;
		const height = (swap ? video?.width : video?.height) ?? 0;
		if (video && (!Number.isInteger(width) || !Number.isInteger(height)
			|| width <= 0 || height <= 0 || width * height > MAX_PIXELS)) throw new Error();

		const frameCount = Number(video?.nb_frames);
		return {
			probe: {
				durationSeconds,
				width,
				height,
				sourceFps: frameRate(video?.avg_frame_rate) || frameRate(video?.r_frame_rate),
				hasAudio: !!audio,
			},
			video: video && {
				index: video.index,
				legacyRotation,
				frameCount: Number.isSafeInteger(frameCount) && frameCount > 0 ? frameCount : undefined,
			},
			audio: audio && {
				index: audio.index,
				sampleRate: Number(audio.sample_rate),
				channels: audio.channels ?? 0,
				endSeconds: audioEnd(format, audio, durationSeconds),
			},
		};
	} catch {
		// Do not expose a JSON excerpt or any user-controlled metadata.
		throw new Error("Invalid or unsupported media metadata");
	}
}

export async function probeFile(ffprobe: string, file: string, signal?: AbortSignal): Promise<SourceInfo> {
	const entries = [
		"format=duration,start_time,format_name",
		"stream=index,codec_type,width,height,avg_frame_rate,r_frame_rate,nb_frames,start_time,duration,sample_rate,channels",
		"stream_disposition=attached_pic,timed_thumbnails,still_image",
		"stream_side_data=rotation", "stream_tags=rotate",
	];
	const { data } = await runMediaProcess(ffprobe, [
		"-v", "quiet", "-of", "json", "-show_entries", entries.join(":"),
		...inputArgs(file),
	], 256 * 1024, signal);
	return parseProbe(data);
}
