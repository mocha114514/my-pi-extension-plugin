import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { MediaFrame, MediaProbe, VideoReader } from "../shared/media/types.ts";
import { resolveVideoPath } from "./path.ts";
import { MAX_FRAMES, parseRequest, planFrames, videoParameters } from "./request.ts";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

// Codemode receives structuredContent, not the ordinary content blocks or
// details. Each frame can go directly to image(frame) without losing its PTS.
const frameOutput = Type.Object({
	type: Type.Literal("image"),
	mimeType: Type.Union([Type.Literal("image/jpeg"), Type.Literal("image/png")]),
	data: Type.String(),
	timestampSeconds: Type.Number(),
});
const videoOutput = Type.Object({
	durationSeconds: Type.Number(),
	width: Type.Integer(),
	height: Type.Integer(),
	sourceFps: Type.Union([Type.Number(), Type.Null()]),
	hasAudio: Type.Boolean(),
	frames: Type.Array(frameOutput, { maxItems: MAX_FRAMES }),
});

interface VideoDetails extends MediaProbe {
	timestamps: number[];
}

function resultFor(source: MediaProbe, frames: readonly MediaFrame[]): AgentToolResult<VideoDetails> {
	const { durationSeconds, width, height, sourceFps, hasAudio } = source;
	const fps = sourceFps > 0 ? sourceFps : null;
	const images: Static<typeof frameOutput>[] = [];
	const content: AgentToolResult<VideoDetails>["content"] = [{
		type: "text",
		text: [
			`Duration: ${durationSeconds} s`,
			`Original size: ${width}x${height} px`,
			`Source FPS: ${fps ?? "unknown"}`,
			`Audio track: ${hasAudio ? "present (not included)" : "none"}`,
		].join("\n"),
	}];
	const timestamps: number[] = [];
	let bytes = 0;
	for (const { timestampSeconds, mimeType, data } of frames) {
		if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) {
			throw new Error("A decoded frame is missing a valid source timestamp.");
		}
		if ((mimeType !== "image/jpeg" && mimeType !== "image/png") || !Buffer.isBuffer(data) || !data.length) {
			throw new Error("The media reader returned an invalid image.");
		}
		bytes += data.length;
		if (bytes > MAX_IMAGE_BYTES) {
			throw new Error("Images exceed 12 MiB. Request fewer frames or a smaller size.");
		}
		// The decoder's timestamp can differ from both a seek target and index / fps.
		// Keep the original precision and put the label immediately before its image.
		const image = { type: "image" as const, mimeType, data: data.toString("base64") };
		images.push({ ...image, timestampSeconds });
		timestamps.push(timestampSeconds);
		content.push(
			{ type: "text", text: `Image ${timestamps.length}/${frames.length} — source timestamp: ${timestampSeconds} s` },
			image,
		);
	}
	return {
		content,
		details: { durationSeconds, width, height, sourceFps, hasAudio, timestamps },
		structuredContent: { durationSeconds, width, height, sourceFps: fps, hasAudio, frames: images },
	};
}

export function createVideoTool(getReader: () => VideoReader): ToolDefinition<typeof videoParameters, VideoDetails> {
	return {
		name: "read_video",
		label: "Read Video",
		description: [
			"Inspect a local video using metadata or timestamped still images.",
			"Pass path alone for duration, original dimensions, source FPS and audio presence. No audio is returned.",
			"For images choose exactly one: timestamps (seconds), frameIndices (exact, zero-based), fps or count.",
			"Only fps and count take [startSeconds, endSeconds); omit bounds to sample the full video.",
			"Use count: 6 for an overview, then target details with timestamps or frameIndices.",
			"Optional crop uses original top-left pixel coordinates, then size resizes the crop.",
			`At most ${MAX_FRAMES} images and 12 MiB per call. Each image follows its original video timestamp, not a relative offset.`,
		].join(" "),
		parameters: videoParameters,
		outputSchema: videoOutput,
		async execute(_id, input, signal, _update, ctx) {
			signal ??= ctx.signal;
			signal?.throwIfAborted();
			const { path, options } = parseRequest(input);
			const file = await resolveVideoPath(path, ctx.cwd, signal);
			signal?.throwIfAborted();
			const { source, frames } = await getReader().readVideo(file, probe => {
				signal?.throwIfAborted();
				if (!probe.width || !probe.height) throw new Error("This file has no video stream.");
				return options && planFrames(options, probe);
			}, signal);
			signal?.throwIfAborted();
			if (!options) return resultFor(source, []);
			if (!frames.length) throw new Error("No frames were returned for this selection.");
			if (frames.length > MAX_FRAMES) throw new Error(`The reader exceeded the ${MAX_FRAMES}-frame limit.`);
			// Input limits apply before deduplication; the reader returns each requested index once.
			if (options.frameIndices && frames.length !== new Set(options.frameIndices).size) {
				throw new Error("Not all exact frame indices were available. Check the requested frame numbers.");
			}
			return resultFor(source, frames);
		},
	};
}
