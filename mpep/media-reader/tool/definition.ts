import type { Tool } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { MediaAccess, MediaMode } from "../../shared/media/access.ts";
import type {
	MediaAudio, MediaFrame, MediaInterval, MediaProbe, MediaReader, TrackReader, TrackSelection, VideoReader,
} from "../../shared/media/types.ts";
import type { ToolAudioRef, ToolAudioStore } from "../../shared/tool-audio.ts";
import { resolveMediaPath } from "./path.ts";
import { MAX_FRAMES, mediaParameters, parseRequest, planFrames, planInterval } from "./request.ts";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

// Codemode receives structuredContent, not the ordinary content blocks or
// details. Each frame can go directly to image(frame) without losing its PTS.
const frameOutput = Type.Object({
	type: Type.Literal("image"),
	mimeType: Type.Union([Type.Literal("image/jpeg"), Type.Literal("image/png")]),
	data: Type.String(),
	timestampSeconds: Type.Number(),
});
const mediaOutput = Type.Object({
	durationSeconds: Type.Number(),
	width: Type.Integer(),
	height: Type.Integer(),
	sourceFps: Type.Union([Type.Number(), Type.Null()]),
	hasAudio: Type.Boolean(),
	frames: Type.Array(frameOutput, { maxItems: MAX_FRAMES }),
});

interface MediaDetails extends MediaProbe {
	timestamps: number[];
	mpepAudio?: ToolAudioRef[];
}

interface MediaToolDeps {
	getReader(): MediaReader & VideoReader & Partial<TrackReader>;
	requireAccess(toolCallId: string, ctx: ExtensionContext): MediaAccess;
	stageAudio: ToolAudioStore["register"];
}

function hasVideo(source: MediaProbe): boolean {
	return source.width > 0 && source.height > 0;
}

function resultFor(
	source: MediaProbe,
	frames: readonly MediaFrame[],
	audio?: MediaInterval,
): AgentToolResult<MediaDetails> {
	const { durationSeconds, width, height, sourceFps, hasAudio } = source;
	const fps = sourceFps > 0 ? sourceFps : null;
	const images: Static<typeof frameOutput>[] = [];
	const summary = [`Duration: ${durationSeconds} s`];
	if (hasVideo(source)) {
		summary.push(`Original size: ${width}x${height} px`, `Source FPS: ${fps ?? "unknown"}`);
	} else {
		summary.push("Video track: none");
	}
	summary.push(audio
		? `Audio track: WAV for [${audio.startSeconds}, ${audio.endSeconds}) s`
		: `Audio track: ${hasAudio ? "present (not included)" : "none"}`);
	const content: AgentToolResult<MediaDetails>["content"] = [{ type: "text", text: summary.join("\n") }];
	const timestamps: number[] = [];
	for (const { timestampSeconds, mimeType, data } of frames) {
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

const frameHelp = [
	"For images choose exactly one: timestamps (seconds), frameIndices (exact, zero-based), fps or count.",
	"Use count: 6 for an overview, then target details with timestamps or frameIndices.",
	"Optional crop uses original top-left pixel coordinates, then size resizes the crop.",
	`At most ${MAX_FRAMES} images and 12 MiB per call. Each image follows its original video timestamp, not a relative offset.`,
].join(" ");
const audioHelp = "Use audio:true for WAV audio. Omit bounds for the whole file, or select [startSeconds, endSeconds).";
const descriptions = {
	basic: [
		"Pass path alone for metadata of a local audio or video file. Only video files support image extraction.",
		"Only fps and count take [startSeconds, endSeconds); omit bounds to sample the full video.",
		frameHelp,
	].join(" "),
	full: [
		"Inspect a local audio or video file. Pass path alone for metadata without decoding frames or sound.",
		audioHelp,
		"For video, request audio alone or alongside images. Bounds also control fps and count sampling.",
		"With timestamps or frameIndices, bounds require audio:true and apply only to audio; frames stay source-relative.",
		frameHelp,
	].join(" "),
	"audio-only": `Inspect a local audio-only file, not a video. Pass path alone for metadata. ${audioHelp}`,
};

export function getMediaDeclaration(mode: Exclude<MediaMode, "hidden">): Tool {
	return { name: "read_media", description: descriptions[mode], parameters: mediaParameters[mode] };
}

function checkFrameBytes(bytes: number): void {
	if (bytes > MAX_IMAGE_BYTES) {
		throw new Error("Images exceed 12 MiB. Request fewer frames or a smaller size.");
	}
}

function checkFrames(frames: readonly MediaFrame[], indices?: readonly number[]): void {
	if (!frames.length) throw new Error("No frames were returned for this selection.");
	if (frames.length > MAX_FRAMES) throw new Error(`The reader exceeded the ${MAX_FRAMES}-frame limit.`);
	// Input limits apply before deduplication; the reader returns each requested index once.
	if (indices && frames.length !== new Set(indices).size) {
		throw new Error("Not all exact frame indices were available. Check the requested frame numbers.");
	}
	let bytes = 0;
	for (const { timestampSeconds, mimeType, data } of frames) {
		if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) {
			throw new Error("A decoded frame is missing a valid source timestamp.");
		}
		if ((mimeType !== "image/jpeg" && mimeType !== "image/png") || !Buffer.isBuffer(data) || !data.length) {
			throw new Error("The media reader returned an invalid image.");
		}
		bytes += data.length;
		checkFrameBytes(bytes);
	}
}

export function createMediaTool(deps: MediaToolDeps): ToolDefinition<typeof mediaParameters.full, MediaDetails> {
	return {
		name: "read_media",
		label: "Read Media",
		description: descriptions.full,
		parameters: mediaParameters.full,
		outputSchema: mediaOutput,
		async execute(id, input, signal, _update, ctx) {
			// Pi's context signal is a live getter. Capture the issuing run before
			// the first await; a nested call may have a shorter-lived signal.
			const runSignal = ctx.signal;
			signal ??= runSignal;
			signal?.throwIfAborted();
			const { mode } = deps.requireAccess(id, ctx);
			const request = parseRequest(input, mode);
			const file = await resolveMediaPath(request.path, ctx.cwd, signal);
			signal?.throwIfAborted();
			const reader = deps.getReader();
			let interval: MediaInterval | undefined;

			// Authorize by the selected source, never by the extension or requested output.
			function select(probe: MediaProbe): TrackSelection {
				signal?.throwIfAborted();
				if (mode === "audio-only" && hasVideo(probe)) {
					throw new Error("read_media accepts only audio-only files for this model, not video files.");
				}
				if (request.frames && !hasVideo(probe)) {
					throw new Error("This file has no video stream.");
				}
				if (request.audio) {
					if (!probe.hasAudio) throw new Error("This file has no audio track.");
					interval = planInterval(request.audio, probe);
				}
				return {
					frames: request.frames && planFrames(request.frames, probe),
					audio: interval,
					checkFrameBytes,
					validateFrames: frames => checkFrames(frames, request.frames?.frameIndices),
				};
			}

			let source: MediaProbe;
			let frames: MediaFrame[] = [];
			let clip: MediaAudio | undefined;
			if (reader.readTracks) {
				({ source, frames, audio: clip } = await reader.readTracks(file, select, signal));
			} else {
				// Compatibility for injected readers implementing only the original interfaces.
				if (request.frames) {
					({ source, frames } = await reader.readVideo(file, probe => select(probe).frames, signal));
					signal?.throwIfAborted();
					checkFrames(frames, request.frames.frameIndices);
				} else {
					source = await reader.probe(file, signal);
					select(source);
				}
				if (interval) clip = await reader.readAudio(file, interval, signal);
			}
			signal?.throwIfAborted();
			// Only the text label describes the delivered PCM. Keep the original
			// selection intact and cap a partial final sample at the requested cut.
			const reported = interval && clip?.pcmDurationSeconds !== undefined ? {
				startSeconds: interval.startSeconds,
				endSeconds: Math.min(interval.endSeconds, interval.startSeconds + clip.pcmDurationSeconds),
			} : interval;
			const result = resultFor(source, frames, reported);
			if (interval) {
				if (!clip || clip.mimeType !== "audio/wav" || !Buffer.isBuffer(clip.data) || !clip.data.length
					|| clip.startSeconds !== interval.startSeconds) {
					throw new Error("The media reader returned invalid WAV audio.");
				}
				const ref = deps.stageAudio(id, clip, hasVideo(source) ? "video" : "audio", {
					input, signal: runSignal, childSignal: signal,
				});
				result.details.mpepAudio = [ref];
			}
			return result;
		},
	};
}
