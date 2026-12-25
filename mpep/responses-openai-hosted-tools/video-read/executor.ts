import { Buffer } from "node:buffer";
import {
    frameSlotCount,
    type MediaAudio,
    type MediaFrame,
    type MediaProbe,
    type MediaReader,
} from "../../shared/media/index.ts";
import {
    parseVideoCall,
    type VideoCall,
    type VideoCallOutput,
    type VideoFrameOutput,
    type VideoMetadataOutput,
    type VideoReadCall,
    type VideoReadOutput,
} from "./protocol.ts";

/** A request-scoped allowlist supplied by the owner of the local file grants. */
export type AuthorizedVideos = ReadonlyMap<string, { readonly path: string }>;

// These are per-call safeguards, not the API's cumulative request/replay limits.
// Bound work before decoding and count the encoded URLs before allocating base64.
const MAX_SECONDS = 300;
const MAX_FRAMES = 128;
const MAX_FPS = 120;
const MAX_EDGE = 4096;
const MAX_TOTAL_PIXELS = 128 * 1024 * 1024;
const MAX_INLINE_BYTES = 24 * 1024 * 1024;
const MIN_AUDIO_SECONDS = 0.0125;

const unavailable = "Video unavailable.";
const smallerRead = "Video read too large. Request a shorter interval, fewer frames or a smaller size.";
const cannotRead = "Cannot read the requested video interval.";

export function videoMetadata(info: MediaProbe): VideoMetadataOutput["output"] {
    const { durationSeconds, width, height, sourceFps, hasAudio } = info;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 ||
        !Number.isInteger(width) || width <= 0 || width > 0xffff_ffff ||
        !Number.isInteger(height) || height <= 0 || height > 0xffff_ffff ||
        !Number.isFinite(sourceFps) || sourceFps <= 0 || typeof hasAudio !== "boolean") {
        throw new Error(unavailable);
    }
    return { duration_seconds: durationSeconds, width, height, source_fps: sourceFps, has_audio: hasAudio };
}

function inlineLength(mime: string, bytes: number): number {
    return `data:${mime};base64,`.length + 4 * Math.ceil(bytes / 3);
}

function encodeFrames(
    frames: readonly MediaFrame[],
    start: number,
    end: number,
    limit: number,
): VideoFrameOutput[] | string {
    if (!frames.length || frames.length > limit) return cannotRead;
    let previous = -1;
    let total = 0;
    for (const { timestampSeconds, mimeType, data } of frames) {
        if (!Number.isFinite(timestampSeconds) || timestampSeconds < start || timestampSeconds >= end ||
            timestampSeconds <= previous || !Buffer.isBuffer(data) || !data.length ||
            (mimeType !== "image/jpeg" && mimeType !== "image/png")) return cannotRead;
        previous = timestampSeconds;
        total += inlineLength(mimeType, data.length);
        if (total > MAX_INLINE_BYTES) return smallerRead;
    }
    return frames.map(({ timestampSeconds, mimeType, data }) => ({
        timestamp_seconds: timestampSeconds,
        image_url: `data:${mimeType};base64,${data.toString("base64")}`,
    }));
}

/**
 * Validate the shared reader's PCM WAV, not just its MIME type or RIFF signature.
 * Scan chunks rather than assuming a 44-byte header. Chunk padding and container
 * metadata do not count toward the 12.5 ms minimum or the requested time span.
 */
function validWav(clip: MediaAudio, start: number, end: number): boolean {
    const { data, mimeType, startSeconds } = clip;
    if (startSeconds !== start || mimeType !== "audio/wav" || !Buffer.isBuffer(data) || data.length < 44 ||
        data.toString("latin1", 0, 4) !== "RIFF" || data.readUInt32LE(4) !== data.length - 8 ||
        data.toString("latin1", 8, 12) !== "WAVE") return false;

    let rate = 0;
    let alignment = 0;
    let samples = 0;
    let offset = 12;
    while (offset < data.length) {
        if (offset + 8 > data.length) return false;
        const tag = data.toString("latin1", offset, offset + 4);
        const length = data.readUInt32LE(offset + 4);
        offset += 8;
        if (length > data.length - offset) return false;
        if (tag === "fmt ") {
            if (rate || length < 16 || data.readUInt16LE(offset) !== 1) return false;
            const channels = data.readUInt16LE(offset + 2);
            rate = data.readUInt32LE(offset + 4);
            const byteRate = data.readUInt32LE(offset + 8);
            alignment = data.readUInt16LE(offset + 12);
            const bits = data.readUInt16LE(offset + 14);
            if (!channels || !rate || ![8, 16, 24, 32].includes(bits) ||
                alignment !== channels * bits / 8 || byteRate !== rate * alignment) return false;
        } else if (tag === "data") {
            if (!alignment || samples || !length || length % alignment !== 0) return false;
            samples = length / alignment;
        }
        offset += length + (length % 2);
    }
    return offset === data.length && samples > 0 && samples / rate >= MIN_AUDIO_SECONDS &&
        samples <= Math.ceil((end - start) * rate);
}

async function readInterval(
    call: VideoReadCall,
    path: string,
    info: VideoMetadataOutput["output"],
    reader: MediaReader,
    signal?: AbortSignal,
): Promise<VideoReadOutput["output"]> {
    const start = call.start_seconds;
    const end = Math.min(call.end_seconds, info.duration_seconds);
    const seconds = end - start;
    if (seconds <= 0) return "Requested interval is outside the video.";
    if (seconds > MAX_SECONDS) return smallerRead;
    const wantsAudio = call.modalities.some(modality => modality === "audio");
    const audio = wantsAudio && info.has_audio;
    if (!call.frames && !audio) return "Video has no audio track.";
    // Subtracting large timestamps can round an exactly 12.5 ms span down.
    if (audio && end < start + MIN_AUDIO_SECONDS) return "Request at least 12.5 ms of audio.";

    const interval = { startSeconds: start, endSeconds: end };
    let frames: VideoFrameOutput[] | undefined;
    if (call.frames) {
        const { fps, crop, size } = call.frames;
        if (crop && (crop.x + crop.width > info.width || crop.y + crop.height > info.height)) {
            return "Crop is outside the video frame.";
        }
        const { width, height } = size ?? crop ?? info;
        const count = frameSlotCount(interval, fps);
        if (fps > MAX_FPS || count > MAX_FRAMES || width > MAX_EDGE || height > MAX_EDGE ||
            width * height * count > MAX_TOTAL_PIXELS) return smallerRead;

        // The reader crops in source pixels before resizing. Compression belongs
        // to the original response item, not the decoder or the image encoder.
        const images = await reader.readFrames(path, { ...interval, ...call.frames }, signal);
        signal?.throwIfAborted();
        const encoded = encodeFrames(images, start, end, count);
        if (typeof encoded === "string") return encoded;
        frames = encoded;
    }
    if (!audio) return frames ? { frames } : cannotRead;

    const clip = await reader.readAudio(path, interval, signal);
    signal?.throwIfAborted();
    const frameBytes = frames?.reduce((total, frame) => total + frame.image_url.length, 0) ?? 0;
    if (frameBytes + inlineLength("audio/wav", clip.data.length) > MAX_INLINE_BYTES) return smallerRead;
    if (!validWav(clip, start, end)) return cannotRead;
    const result = { start_seconds: start, audio_url: `data:audio/wav;base64,${clip.data.toString("base64")}` };
    return frames ? { frames, audio: result } : { audio: result };
}

/**
 * Execute one final client item. The host injects its createMediaReader(cacheDir)
 * instance; this module never opens a path, initializes a decoder or owns grants.
 * A metadata failure must stop the caller: a client metadata output requires real
 * properties, unlike a read output which may carry a short diagnostic string.
 */
export async function executeVideoCall(
    item: VideoCall,
    sources: AuthorizedVideos,
    reader: MediaReader,
    signal?: AbortSignal,
    imagesBlocked?: () => boolean,
): Promise<VideoCallOutput> {
    signal?.throwIfAborted();
    const call = parseVideoCall(item);
    if (!call) throw new Error("Invalid client video call.");

    const readResult = (output: VideoReadOutput["output"]): VideoReadOutput => ({
        type: "video_read_call_output",
        execution: "client",
        status: "completed",
        call_id: call.call_id,
        output,
    });

    try {
        // This lookup is the only resolution step. No path fallback, even for
        // IDs resembling filenames, absolute paths, URLs or object properties.
        const path = sources.get(call.video_id)?.path;
        if (!path) {
            if (call.type === "video_read_call") return readResult(unavailable);
            throw new Error(unavailable);
        }
        // A read may return a diagnostic, but never substitute audio for a mixed
        // request. The effective setting can also change while probing the file.
        const denyFrames = () => call.type === "video_read_call" && call.frames && imagesBlocked?.();
        const blocked = "Video frames disabled by images.blockImages.";
        if (denyFrames()) return readResult(blocked);
        const info = videoMetadata(await reader.probe(path, signal));
        signal?.throwIfAborted();
        if (call.type === "video_metadata_call") {
            return { type: "video_metadata_call_output", execution: "client", call_id: call.call_id, output: info };
        }
        if (denyFrames()) return readResult(blocked);
        const output = await readInterval(call, path, info, reader, signal);
        signal?.throwIfAborted();
        return readResult(output);
    } catch {
        // Cancellation is control flow, never an instruction to send a diagnostic.
        // Do not propagate decoder errors (including their cause, path or stderr).
        signal?.throwIfAborted();
        if (call.type === "video_metadata_call") throw new Error(unavailable);
        return readResult(cannotRead);
    }
}
