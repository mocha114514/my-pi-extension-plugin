import { decodeArgs, MAX_OUTPUT_BYTES } from "../ffmpeg/input.ts";
import { packets } from "../ffmpeg/packets.ts";
import type { SourceInfo } from "../ffmpeg/probe.ts";
import { runMediaProcess, type ProcessOutput } from "../ffmpeg/process.ts";
import type { MediaFrame } from "../types.ts";
import { checkFrameSource, frameBatches, frameFilters, type FramePlan } from "./sampling.ts";

export function frameArgs(
	file: string,
	video: NonNullable<SourceInfo["video"]>,
	plan: FramePlan,
	batch: number[],
): string[] {
	const seek = plan.mode === "time" ? batch[0] : 0;
	return [
		...decodeArgs(file, video.index, seek, video.legacyRotation),
		"-vf", frameFilters(plan, batch),
		"-frames:v", String(batch.length),
		"-fps_mode", "passthrough", "-enc_time_base", "filter",
		// The sampling graph may change the output clock. Retain the input
		// decoder timestamp and its own time base alongside each image size.
		"-stats_mux_pre", "pipe:2", "-stats_mux_pre_fmt", "{ptsi} {tbi} {size}",
		"-c:v", "mjpeg", "-pix_fmt", "yuvj444p", "-q:v", "3",
		"-f", "image2pipe", "pipe:1",
	];
}

export function collectFrames(output: ProcessOutput, plan: FramePlan, frames: Map<number, MediaFrame>): void {
	let count = 0;
	for (const { timestampSeconds, data } of packets(output)) {
		count++;
		if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) {
			throw new Error("Incomplete frame image");
		}
		const range = plan.interval;
		if (range && (timestampSeconds < range.startSeconds || timestampSeconds >= range.endSeconds)) continue;
		// Time samples can share a presentation interval, but distinct requested
		// ordinals can also carry identical PTS. Index mode decodes one sorted,
		// deduplicated batch, so its packet order identifies the requested indices.
		const key = plan.mode === "index" ? plan.points[count - 1] : timestampSeconds;
		frames.set(key, { timestampSeconds, mimeType: "image/jpeg", data });
	}
	if (plan.mode === "index" && count !== plan.points.length) throw new RangeError("Frame index out of range");
}

export async function decodeFrames(
	ffmpeg: string,
	file: string,
	source: SourceInfo,
	plan: FramePlan,
	signal?: AbortSignal,
): Promise<MediaFrame[]> {
	const video = checkFrameSource(plan, source);
	const frames = new Map<number, MediaFrame>();
	let remaining = MAX_OUTPUT_BYTES;
	for (const batch of frameBatches(plan)) {
		const args = frameArgs(file, video, plan, batch);
		const output = await runMediaProcess(ffmpeg, args, remaining, signal);
		remaining -= output.data.length;
		collectFrames(output, plan, frames);
	}
	if (!frames.size) throw new Error("No frames in the requested range");
	return [...frames.values()].sort((a, b) => a.timestampSeconds - b.timestampSeconds);
}
