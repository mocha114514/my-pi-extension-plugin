import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { MediaProbe, ReadFramesOptions } from "../shared/media/types.ts";

export const MAX_FRAMES = 16;
const MAX_EDGE = 2048;
const seconds = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const index = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const length = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const edge = Type.Integer({ minimum: 1, maximum: MAX_EDGE });

export const videoParameters = Type.Object({
	path: Type.String({
		minLength: 1,
		description: "One local video file. Absolute or relative to Pi's current working directory. No remote URLs.",
	}),
	timestamps: Type.Optional(Type.Array(seconds, {
		minItems: 1, maxItems: MAX_FRAMES,
		description: "Positions in seconds from the start of the original video, each strictly before its end. Fractions allowed.",
	})),
	frameIndices: Type.Optional(Type.Array(index, {
		minItems: 1, maxItems: MAX_FRAMES,
		description: "Exact zero-based frame numbers, not seconds. Use for frame-accurate reads, including variable frame rates.",
	})),
	startSeconds: Type.Optional(Type.Number({
		minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
		description: "Inclusive start for fps or count only. Defaults to 0.",
	})),
	endSeconds: Type.Optional(Type.Number({
		exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER,
		description: "Exclusive end for fps or count only. Defaults to the video duration.",
	})),
	fps: Type.Optional(Type.Number({
		exclusiveMinimum: 0, maximum: 120,
		description: "Samples per second in [startSeconds, endSeconds). Use a fraction for sparse sampling.",
	})),
	count: Type.Optional(Type.Integer({
		minimum: 1, maximum: MAX_FRAMES,
		description: "Number of evenly spaced samples in [startSeconds, endSeconds). Omit both bounds to cover the whole video.",
	})),
	crop: Type.Optional(Type.Object({ x: index, y: index, width: length, height: length }, {
		additionalProperties: false,
		description: "Rectangle in original frame pixels, (0,0) at top left. Must fit the source. Applied before size.",
	})),
	size: Type.Optional(Type.Object({ width: edge, height: edge }, {
		additionalProperties: false,
		description: `Output pixel dimensions after cropping, up to ${MAX_EDGE} per side. Omit to preserve aspect ratio.`,
	})),
}, { additionalProperties: false });

export type VideoInput = Static<typeof videoParameters>;
type FrameOptions = Omit<VideoInput, "path">;
const validator = Compile(videoParameters);

// Pi's read tool normalizes @file, Unicode spaces, shell drive paths, ~ and file URLs.
// Resolve just the requested path, relative to the current session rather than the process.
function localPath(input: string, cwd: string): string {
	let path = input.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	if (path.startsWith("file://")) {
		const url = new URL(path);
		if (url.hostname) throw new Error("read_video requires a local file, not a remote URL.");
		path = fileURLToPath(url);
	} else if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) {
		throw new Error("read_video requires a local file path, not a URL or stream.");
	}
	if (!path.trim() || path.includes("\0") || /^[\\/]{2}/.test(path)) {
		throw new Error("Invalid local video path.");
	}
	if (process.platform === "win32" && !path.includes("\\")) {
		path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:/`);
	}
	if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
		path = join(homedir(), path.slice(2));
	}
	return resolve(cwd, path);
}

// Pi validates before tool_call handlers, which may then edit the arguments. Validate
// the final input and keep the selection stable while awaiting the metadata probe.
export function parseRequest(input: VideoInput, cwd: string): { path: string; options?: FrameOptions } {
	if (!validator.Check(input)) {
		const [problem] = validator.Errors(input);
		throw new Error(`Invalid read_video arguments at ${problem.instancePath || "/"}: ${problem.message}`);
	}
	const { path: rawPath, ...options } = structuredClone(input);
	const path = localPath(rawPath, cwd);
	const { timestamps, frameIndices, fps, count, startSeconds, endSeconds, crop, size } = options;
	const selectors = [timestamps, frameIndices, fps, count].filter(value => value !== undefined);
	if (selectors.length > 1) throw new Error("Choose only one of timestamps, frameIndices, fps or count.");
	if ((startSeconds !== undefined || endSeconds !== undefined) && fps === undefined && count === undefined) {
		throw new Error("startSeconds and endSeconds require fps or count.");
	}
	if (endSeconds !== undefined && endSeconds <= (startSeconds ?? 0)) {
		throw new Error("endSeconds must be greater than startSeconds.");
	}
	if (selectors.length === 0) {
		if (crop || size) throw new Error("crop and size require a frame selection.");
		return { path };
	}
	return { path, options };
}

/** Validate source-dependent limits without guessing a frame count from average FPS. */
export function planFrames(options: FrameOptions, source: MediaProbe): ReadFramesOptions {
	const { timestamps, frameIndices, fps, count, crop } = options;
	if (crop && (crop.x + crop.width > source.width || crop.y + crop.height > source.height)) {
		throw new Error(`crop must fit within the original ${source.width}x${source.height} pixels.`);
	}
	const { width, height } = crop ?? source;
	const scale = MAX_EDGE / Math.max(width, height);
	const transforms: Pick<ReadFramesOptions, "crop" | "size"> = {};
	if (crop) transforms.crop = crop;
	if (options.size) transforms.size = options.size;
	else if (scale < 1) {
		transforms.size = {
			width: Math.max(1, Math.round(width * scale)),
			height: Math.max(1, Math.round(height * scale)),
		};
	}

	if (frameIndices) return { frameIndices, ...transforms };
	if (timestamps) {
		if (timestamps.some(time => time >= source.durationSeconds)) {
			throw new Error(`Each timestamp must be in [0, ${source.durationSeconds}) seconds.`);
		}
		return { timestamps, ...transforms };
	}
	const startSeconds = options.startSeconds ?? 0;
	const endSeconds = options.endSeconds ?? source.durationSeconds;
	if (startSeconds >= endSeconds || endSeconds > source.durationSeconds) {
		throw new Error(`Expected 0 <= startSeconds < endSeconds <= ${source.durationSeconds}.`);
	}
	const range = { startSeconds, endSeconds, ...transforms };
	if (count !== undefined) return { ...range, count };
	if (fps === undefined) throw new Error("A frame selection is required.");
	// Half-open sampling needs ceil(duration * fps) slots. Ignore floating-point
	// roundoff at the exact upper boundary, not a genuine extra sample.
	const total = (endSeconds - startSeconds) * fps;
	if (Math.ceil(total - 8 * Number.EPSILON * total) > MAX_FRAMES) {
		throw new Error(`At most ${MAX_FRAMES} frames. Shorten the interval, lower fps or use count.`);
	}
	return { ...range, fps };
}
