import { decodeArgs, MAX_OUTPUT_BYTES } from "../ffmpeg/input.ts";
import { packets } from "../ffmpeg/packets.ts";
import type { SourceInfo } from "../ffmpeg/probe.ts";
import { checkAbort, runMediaProcess, type ProcessOutput } from "../ffmpeg/process.ts";
import type { MediaFrame, TrackSelection } from "../types.ts";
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

const MIN_JPEG_BYTES = 4; // Start and end markers.

export function collectFrames(output: ProcessOutput, plan: FramePlan, frames: Map<number, MediaFrame>): void {
	let count = 0;
	for (const { timestampSeconds, data } of packets(output)) {
		count++;
		if (data.length < MIN_JPEG_BYTES || data.readUInt16BE(0) !== 0xffd8
			|| data.readUInt16BE(data.length - 2) !== 0xffd9) {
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

function minimumFrameBytes(frames: Map<number, MediaFrame>, pendingSlots: number): number {
	// A later time sample can overwrite any earlier PTS, but cannot remove it.
	// -frames:v bounds each batch to one packet per slot. Give every remaining
	// slot the best possible saving: replace a largest image with a minimal JPEG.
	const sizes = Array.from(frames.values(), frame => frame.data.length).sort((a, b) => b - a);
	const replacements = Math.min(pendingSlots, sizes.length);
	let bytes = replacements * MIN_JPEG_BYTES;
	for (let i = replacements; i < sizes.length; i++) bytes += sizes[i];
	return bytes;
}

export async function decodeFrames(
	ffmpeg: string,
	file: string,
	source: SourceInfo,
	plan: FramePlan,
	signal?: AbortSignal,
	checkFrameBytes?: TrackSelection["checkFrameBytes"],
): Promise<MediaFrame[]> {
	const video = checkFrameSource(plan, source);
	const frames = new Map<number, MediaFrame>();
	let remaining = MAX_OUTPUT_BYTES;
	let pendingSlots = plan.points.length;
	for (const batch of frameBatches(plan)) {
		// Leave an exhausted pipe budget to the existing process preflight.
		if (checkFrameBytes && frames.size && remaining > 0) {
			checkAbort(signal);
			checkFrameBytes(minimumFrameBytes(frames, pendingSlots));
		}
		pendingSlots -= batch.length;
		const args = frameArgs(file, video, plan, batch);
		const output = await runMediaProcess(ffmpeg, args, remaining, signal);
		remaining -= output.data.length;
		collectFrames(output, plan, frames);
	}
	if (!frames.size) throw new Error("No frames in the requested range");
	return [...frames.values()].sort((a, b) => a.timestampSeconds - b.timestampSeconds);
}
