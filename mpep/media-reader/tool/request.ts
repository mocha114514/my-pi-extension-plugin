import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { MediaMode } from "../../shared/media/access.ts";
import { frameSlotCount, type MediaInterval, type MediaProbe, type ReadFramesOptions } from "../../shared/media/index.ts";

export const MAX_FRAMES = 16;
const MAX_EDGE = 2048;
const seconds = Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const index = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const length = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const edge = Type.Integer({ minimum: 1, maximum: MAX_EDGE });

function localPath(kind: string) {
	return Type.String({
		minLength: 1,
		description: `One local ${kind} file. Absolute or relative to Pi's current working directory. No remote URLs.`,
	});
}

function intervalFields(target: string) {
	return {
		startSeconds: Type.Optional(Type.Number({
			minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
			description: `Inclusive start for ${target}. Defaults to 0.`,
		})),
		endSeconds: Type.Optional(Type.Number({
			exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER,
			description: `Exclusive end for ${target}. Defaults to the file duration.`,
		})),
	};
}

const audio = Type.Optional(Type.Boolean({
	description: "Set true to include WAV audio for the requested interval. Omit or set false to skip audio decoding.",
}));

const frameFields = {
	timestamps: Type.Optional(Type.Array(seconds, {
		minItems: 1, maxItems: MAX_FRAMES,
		description: "Positions in seconds from the start of the original video, each strictly before its end. Fractions allowed.",
	})),
	frameIndices: Type.Optional(Type.Array(index, {
		minItems: 1, maxItems: MAX_FRAMES,
		description: "Exact zero-based frame numbers, not seconds. Use for frame-accurate reads, including variable frame rates.",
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
};

// The registered tool accepts the superset. The same narrower schemas are used
// for model declarations and for revalidating inputs at the execution boundary.
export const mediaParameters = {
	basic: Type.Object({
		path: localPath("audio or video"),
		...frameFields,
		...intervalFields("fps or count only"),
	}, { additionalProperties: false }),
	full: Type.Object({
		path: localPath("audio or video"),
		audio,
		...frameFields,
		...intervalFields("audio:true, fps or count"),
	}, { additionalProperties: false }),
	"audio-only": Type.Object({
		path: localPath("audio-only"),
		audio,
		...intervalFields("audio:true"),
	}, { additionalProperties: false }),
};

export type MediaInput = Static<typeof mediaParameters.full>;
type FrameOptions = Omit<MediaInput, "path" | "audio">;
interface MediaRequest {
	path: string;
	audio?: Partial<MediaInterval>;
	frames?: FrameOptions;
}

const validators = {
	basic: Compile(mediaParameters.basic),
	full: Compile(mediaParameters.full),
	"audio-only": Compile(mediaParameters["audio-only"]),
};

// Pi validates before tool_call handlers, which may then edit the arguments. Validate
// the final input and keep the selection stable while awaiting the metadata probe.
export function parseRequest(input: MediaInput, mode: MediaMode): MediaRequest {
	if (mode === "hidden") throw new Error("read_media is unavailable for this model.");
	const validator = validators[mode];
	if (!validator.Check(input)) {
		const [problem] = validator.Errors(input);
		throw new Error(`Invalid read_media arguments at ${problem.instancePath || "/"}: ${problem.message}`);
	}
	const { path, audio, ...options } = structuredClone(input);
	const { timestamps, frameIndices, fps, count, startSeconds, endSeconds, crop, size } = options;
	const selectors = [timestamps, frameIndices, fps, count].filter(value => value !== undefined);
	if (selectors.length > 1) throw new Error("Choose only one of timestamps, frameIndices, fps or count.");
	const bounded = startSeconds !== undefined || endSeconds !== undefined;
	if (bounded && fps === undefined && count === undefined && audio !== true) {
		const required = {
			basic: "fps or count",
			full: "audio:true, fps or count",
			"audio-only": "audio:true",
		};
		throw new Error(`startSeconds and endSeconds require ${required[mode]}.`);
	}
	if (endSeconds !== undefined && endSeconds <= (startSeconds ?? 0)) {
		throw new Error("endSeconds must be greater than startSeconds.");
	}
	if (!selectors.length && (crop || size)) throw new Error("crop and size require a frame selection.");
	return {
		path,
		audio: audio === true ? { startSeconds, endSeconds } : undefined,
		frames: selectors.length ? options : undefined,
	};
}

// Both tracks use the same half-open interval on the source playback timeline.
export function planInterval(bounds: Partial<MediaInterval>, source: MediaProbe): MediaInterval {
	const startSeconds = bounds.startSeconds ?? 0;
	const endSeconds = bounds.endSeconds ?? source.durationSeconds;
	if (startSeconds >= endSeconds || endSeconds > source.durationSeconds) {
		throw new Error(`Expected 0 <= startSeconds < endSeconds <= ${source.durationSeconds}.`);
	}
	return { startSeconds, endSeconds };
}

/** Validate source-dependent limits without guessing a frame count from average FPS. */
export function planFrames(options: FrameOptions, source: MediaProbe): ReadFramesOptions {
	const { timestamps, frameIndices, fps, count, crop } = options;
	if (crop && (crop.x + crop.width > source.width || crop.y + crop.height > source.height)) {
		throw new Error(`crop must fit within the original ${source.width}x${source.height} pixels.`);
	}
	const transforms: Pick<ReadFramesOptions, "crop" | "size"> = {};
	if (crop) transforms.crop = crop;
	if (options.size) transforms.size = options.size;
	else {
		// Keep the full crop on the rotated pixel grid. Fit its display ratio
		// inside the old default bounds: wide pixels shrink height, tall pixels
		// shrink width. Round only after applying both scale factors.
		const { width, height } = crop ?? source;
		const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
		const ratio = source.sampleAspectRatio;
		const sar = ratio && Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
		const w = Math.max(1, Math.round(width * scale * Math.min(1, sar)));
		const h = Math.max(1, Math.round(height * scale / Math.max(1, sar)));
		if (w !== width || h !== height) transforms.size = { width: w, height: h };
	}

	if (frameIndices) return { frameIndices, ...transforms };
	if (timestamps) {
		if (timestamps.some(time => time >= source.durationSeconds)) {
			throw new Error(`Each timestamp must be in [0, ${source.durationSeconds}) seconds.`);
		}
		return { timestamps, ...transforms };
	}
	const { startSeconds, endSeconds } = planInterval(options, source);
	const range = { startSeconds, endSeconds, ...transforms };
	if (count !== undefined) return { ...range, count };
	if (fps === undefined) throw new Error("A frame selection is required.");
	if (frameSlotCount(range, fps) > MAX_FRAMES) {
		throw new Error(`At most ${MAX_FRAMES} frames. Shorten the interval, lower fps or use count.`);
	}
	return { ...range, fps };
}
