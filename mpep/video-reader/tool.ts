import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MediaFrame, MediaProbe, MediaReader } from "../shared/media/types.ts";
import { MAX_FRAMES, parseRequest, planFrames, videoParameters } from "./request.ts";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** No audio decoder or provider state is needed for this tool. */
export type VideoReader = Pick<MediaReader, "probe" | "readFrames">;

interface VideoDetails extends MediaProbe {
	timestamps: number[];
}

function resultFor(source: MediaProbe, frames: readonly MediaFrame[]): AgentToolResult<VideoDetails> {
	const { durationSeconds, width, height, sourceFps, hasAudio } = source;
	const content: AgentToolResult<VideoDetails>["content"] = [{
		type: "text",
		text: [
			`Duration: ${durationSeconds} s`,
			`Original size: ${width}x${height} px`,
			`Source FPS: ${sourceFps ?? "unknown"}`,
			`Audio track: ${hasAudio ? "present (not included)" : "none"}`,
		].join("\n"),
	}];
	const timestamps: number[] = [];
	let bytes = 0;
	for (const { timestampSeconds, mimeType, data } of frames) {
		if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) {
			throw new Error("A decoded frame is missing a valid source timestamp.");
		}
		if (!mimeType.startsWith("image/") || !Buffer.isBuffer(data) || !data.length) {
			throw new Error("The media reader returned an invalid image.");
		}
		bytes += data.length;
		if (bytes > MAX_IMAGE_BYTES) {
			throw new Error("Images exceed 12 MiB. Request fewer frames or a smaller size.");
		}
		// The decoder's timestamp can differ from both a seek target and index / fps.
		// Keep the original precision and put the label immediately before its image.
		timestamps.push(timestampSeconds);
		content.push(
			{ type: "text", text: `Image ${timestamps.length}/${frames.length} — source timestamp: ${timestampSeconds} s` },
			{ type: "image", mimeType, data: data.toString("base64") },
		);
	}
	return { content, details: { durationSeconds, width, height, sourceFps, hasAudio, timestamps } };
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
		async execute(_id, input, signal, _update, ctx) {
			signal ??= ctx.signal;
			signal?.throwIfAborted();
			const { path, options } = parseRequest(input, ctx.cwd);
			const reader = getReader();
			const source = await reader.probe(path, signal);
			signal?.throwIfAborted();
			if (!source.width || !source.height) throw new Error("This file has no video stream.");
			if (!options) return resultFor(source, []);

			const selection = planFrames(options, source);
			const frames = await reader.readFrames(path, selection, signal);
			signal?.throwIfAborted();
			if (!frames.length) throw new Error("No frames were returned for this selection.");
			if (frames.length > MAX_FRAMES) throw new Error(`The reader exceeded the ${MAX_FRAMES}-frame limit.`);
			// Input limits apply before deduplication; the reader returns each requested index once.
			if ("frameIndices" in selection && frames.length !== new Set(selection.frameIndices).size) {
				throw new Error("Not all exact frame indices were available. Check the requested frame numbers.");
			}
			return resultFor(source, frames);
		},
	};
}
