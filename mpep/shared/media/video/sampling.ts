import { checkInterval, MAX_PIXELS, validSeconds } from "../ffmpeg/input.ts";
import type { SourceInfo } from "../ffmpeg/probe.ts";
import type { FrameSize, MediaInterval, ReadFramesOptions } from "../types.ts";

const MAX_FRAMES = 128;
// Amortize decoder startup and GOP preroll for neighboring samples, but don't
// decode minutes of intervening video for a few widely separated timestamps.
const SEEK_GAP_SECONDS = 15;

export interface FramePlan {
	mode: "index" | "time";
	points: number[];
	interval?: MediaInterval;
	crop?: ReadFramesOptions["crop"];
	size?: FrameSize;
}

function checkSize(size: FrameSize): void {
	if (!size || !Number.isInteger(size.width) || !Number.isInteger(size.height)
		|| size.width < 1 || size.height < 1 || size.width > 16384 || size.height > 16384
		|| size.width * size.height > MAX_PIXELS) throw new RangeError("Invalid frame dimensions");
}

function checkCount(count: number): void {
	if (!Number.isInteger(count) || count < 1 || count > MAX_FRAMES) {
		throw new RangeError(`Expected between 1 and ${MAX_FRAMES} frames`);
	}
}

function microseconds(time: number): number {
	return Math.round(time * 1e6);
}

function sampleTime(start: number, step: number, index: number): number {
	return index === 0 ? start : start + index * step;
}

/** The first excluded slot is the count. Compare absolute sample timestamps
 * on the filter clock: rounding a duration before multiplying by FPS can add
 * a slot whose own timestamp rounds to the exclusive end. */
export function frameSlotCount({ startSeconds, endSeconds }: MediaInterval, fps: number): number {
	const end = microseconds(endSeconds);
	const step = 1 / fps;
	const included = (index: number) => microseconds(sampleTime(startSeconds, step, index)) < end;

	// Valid plans take at most eight bisections. Keep the public count accurate
	// for oversized requests too, without walking or allocating their slots.
	let low = 0;
	let high = MAX_FRAMES;
	if (included(high)) {
		low = high + 1;
		high = Number.MAX_SAFE_INTEGER;
		if (included(high)) return Infinity;
	}
	while (low < high) {
		const mid = low + Math.floor((high - low) / 2);
		if (included(mid)) low = mid + 1;
		else high = mid;
	}
	return low;
}

/** Validate and snapshot all filter inputs before queuing or opening a file. */
export function planFrames(options: ReadFramesOptions): FramePlan {
	if (!options || typeof options !== "object") throw new TypeError("Expected frame options");
	const modes = ["timestamps", "frameIndices", "fps", "count"].filter((key) => key in options);
	if (modes.length !== 1) throw new TypeError("Expected exactly one frame sampling mode");

	const { crop, size } = options;
	if (crop !== undefined) {
		checkSize(crop);
		if (!Number.isSafeInteger(crop.x) || crop.x < 0 || !Number.isSafeInteger(crop.y) || crop.y < 0) {
			throw new RangeError("Invalid crop origin");
		}
	}
	if (size !== undefined) checkSize(size);
	const geometry = { crop: crop && { ...crop }, size: size && { ...size } };

	if ("timestamps" in options || "frameIndices" in options) {
		if ("startSeconds" in options || "endSeconds" in options) throw new TypeError("Unexpected frame interval");
		const byIndex = "frameIndices" in options;
		const values = byIndex ? options.frameIndices : options.timestamps;
		if (!Array.isArray(values)) throw new TypeError("Expected a frame request array");
		checkCount(values.length);
		const points = [...values];
		for (const point of points) {
			if (byIndex ? !Number.isSafeInteger(point) || point < 0 : !validSeconds(point)) {
				throw new RangeError("Invalid frame position");
			}
		}
		return { ...geometry, mode: byIndex ? "index" : "time", points: [...new Set(points)].sort((a, b) => a - b) };
	}

	const { startSeconds, endSeconds } = options;
	const interval = { startSeconds, endSeconds };
	checkInterval(interval);
	const duration = endSeconds - startSeconds;
	let count: number;
	let step: number;
	if ("fps" in options) {
		if (!Number.isFinite(options.fps) || options.fps <= 0) throw new RangeError("Invalid sampling rate");
		count = frameSlotCount(interval, options.fps);
		step = 1 / options.fps;
	} else {
		count = options.count;
		step = duration / count;
	}
	checkCount(count);
	const points = Array.from({ length: count }, (_, i) => sampleTime(startSeconds, step, i));
	return { ...geometry, mode: "time", points, interval };
}

export function checkFrameSource(plan: FramePlan, { probe, video }: SourceInfo) {
	if (!video) throw new Error("Media has no video track");
	const { crop, interval, points } = plan;
	if (crop && (crop.x + crop.width > probe.width || crop.y + crop.height > probe.height)) {
		throw new RangeError("Crop exceeds source dimensions");
	}
	const last = points[points.length - 1];
	if (plan.mode === "index") {
		if (video.frameCount !== undefined && last >= video.frameCount) throw new RangeError("Frame index out of range");
	} else if (last >= probe.durationSeconds || (interval && interval.endSeconds > probe.durationSeconds)) {
		throw new RangeError("Frame time out of range");
	}
	return video;
}

export function frameBatches(plan: FramePlan): number[][] {
	if (plan.mode === "index") return [plan.points];
	const result: number[][] = [];
	for (const point of plan.points) {
		const last = result.at(-1);
		if (!last || point - last[last.length - 1] > SEEK_GAP_SECONDS) result.push([point]);
		else last.push(point);
	}
	return result;
}

function timeFilters(points: number[], interval?: MediaInterval): string[] {
	const start = microseconds(interval?.startSeconds ?? 0);
	const last = microseconds(points[points.length - 1]);
	const end = Math.min(last + 1_000_000, interval ? microseconds(interval.endSeconds) : Infinity);

	// Map each decoded frame to the first sample slot at or after its PTS.
	// Example: requests [0, .4, .9], frames [0, .1, .3, .7] -> slots [0, 1, 1, 2].
	// fps keeps the last frame in each slot (the displayed frame at that instant)
	// and holds it across empty slots. Only the sampling clock changes; the image
	// packets carry the decoder's original ptsi/tbi for the returned timestamps.
	const slot = points.map((time) => `gt(PTS,${microseconds(time)})`).join("+");
	return [
		"settb=AVTB",
		`trim=start_pts=${start}:end_pts=${end}`,
		`setpts='1000000*(${slot})'`,
		"fps=1:start_time=0",
	];
}

export function frameFilters(plan: FramePlan, batch: number[]): string {
	// A zero-based frame ordinal is only meaningful from the beginning. Decode
	// once through the largest ordinal, never seek to an estimated index / FPS.
	const filters = plan.mode === "index" ? [
		`trim=end_frame=${batch[batch.length - 1] + 1}`,
		`select='${batch.map((index) => `eq(n,${index})`).join("+")}'`,
	] : timeFilters(batch, plan.interval);

	const { crop, size } = plan;
	if (crop) {
		// RGB avoids rounding odd crop offsets to a chroma subsampling grid.
		filters.push("format=rgb24", `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`);
	}
	if (size) filters.push(`scale=${size.width}:${size.height}`);
	filters.push("setsar=1", "sidedata=mode=delete");
	return filters.join(",");
}
