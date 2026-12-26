import { Buffer } from "node:buffer";
import {
    frameSlotCount,
    type MediaAudio,
    type MediaFileVersion,
    type MediaFrame,
    type MediaProbe,
    type MediaReader,
    type TrackReader,
    type TrackSelection,
} from "../../shared/media/index.ts";
import {
    parseVideoCall,
    type VideoCall,
    type VideoCallOutput,
    type VideoMetadataOutput,
    type VideoReadCall,
    type VideoReadOutput,
} from "./protocol.ts";

/** A request-scoped allowlist supplied by the owner of the local file grants. */
export type AuthorizedVideos = ReadonlyMap<string, { readonly path: string | MediaFileVersion }>;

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
const blocked = "Video frames disabled by images.blockImages.";

export type VideoCallReader = MediaReader & Partial<TrackReader>;

// Only local validation messages may become protocol diagnostics. Access
// revoked after decoding started must stop the continuation, not issue a result.
class ReadDiagnostic extends Error {}
class FrameAccessRevoked extends Error {}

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

function frameBytes(
    frames: readonly MediaFrame[],
    start: number,
    end: number,
    limit: number,
): number {
    if (!frames.length || frames.length > limit) throw new ReadDiagnostic(cannotRead);
    let previous = -1;
    let total = 0;
    for (const { timestampSeconds, mimeType, data } of frames) {
        if (!Number.isFinite(timestampSeconds) || timestampSeconds < start || timestampSeconds >= end ||
            timestampSeconds <= previous || !Buffer.isBuffer(data) || !data.length ||
            (mimeType !== "image/jpeg" && mimeType !== "image/png")) throw new ReadDiagnostic(cannotRead);
        previous = timestampSeconds;
        total += inlineLength(mimeType, data.length);
        if (total > MAX_INLINE_BYTES) throw new ReadDiagnostic(smallerRead);
    }
    return total;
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

interface IntervalPlan {
    tracks: TrackSelection;
    end: number;
    frameLimit: number;
}

function planInterval(call: VideoReadCall, info: VideoMetadataOutput["output"]): IntervalPlan {
    const start = call.start_seconds;
    const end = Math.min(call.end_seconds, info.duration_seconds);
    const seconds = end - start;
    if (seconds <= 0) throw new ReadDiagnostic("Requested interval is outside the video.");
    if (seconds > MAX_SECONDS) throw new ReadDiagnostic(smallerRead);
    const audio = call.modalities.some(modality => modality === "audio") && info.has_audio;
    if (!call.frames && !audio) throw new ReadDiagnostic("Video has no audio track.");
    // Subtracting large timestamps can round an exactly 12.5 ms span down.
    if (audio && end < start + MIN_AUDIO_SECONDS) throw new ReadDiagnostic("Request at least 12.5 ms of audio.");

    const interval = { startSeconds: start, endSeconds: end };
    const tracks: TrackSelection = {};
    if (audio) tracks.audio = interval;
    let frameLimit = 0;
    if (call.frames) {
        const { fps, crop, size } = call.frames;
        if (crop && (crop.x + crop.width > info.width || crop.y + crop.height > info.height)) {
            throw new ReadDiagnostic("Crop is outside the video frame.");
        }
        const { width, height } = size ?? crop ?? info;
        frameLimit = frameSlotCount(interval, fps);
        if (fps > MAX_FPS || frameLimit > MAX_FRAMES || width > MAX_EDGE || height > MAX_EDGE ||
            width * height * frameLimit > MAX_TOTAL_PIXELS) throw new ReadDiagnostic(smallerRead);
        tracks.frames = { ...interval, ...call.frames };
    }
    return { tracks, end, frameLimit };
}

async function readSelected(
    reader: VideoCallReader,
    path: string | MediaFileVersion,
    select: (source: MediaProbe) => TrackSelection,
    signal?: AbortSignal,
) {
    if (typeof path !== "string") {
        // The session guard forwards this exact object and the reader's receipt.
        // A stripped argument or a legacy reader cannot satisfy a bound grant.
        if (path.expired || !reader.readTracks) throw new ReadDiagnostic(unavailable);
        const result = await reader.readTracks(path, select, signal);
        if (path.expired || result.verified !== path) throw new ReadDiagnostic(unavailable);
        return result;
    }
    // Never fall back after a readTracks failure: it may be a revision mismatch.
    if (reader.readTracks) return reader.readTracks(path, select, signal);

    // Original injected readers have separate methods and no revision contract.
    const source = await reader.probe(path, signal);
    const tracks = select(source);
    const frames = tracks.frames ? await reader.readFrames(path, tracks.frames, signal) : [];
    if (tracks.frames) tracks.validateFrames?.(frames);
    const audio = tracks.audio && await reader.readAudio(path, tracks.audio, signal);
    return { source, frames, audio };
}

async function readInterval(
    call: VideoReadCall,
    path: string | MediaFileVersion,
    reader: VideoCallReader,
    signal?: AbortSignal,
    imagesBlocked?: () => boolean,
): Promise<VideoReadOutput["output"]> {
    const start = call.start_seconds;
    let plan: IntervalPlan | undefined;
    function checkAccess() {
        signal?.throwIfAborted();
        if (call.frames && imagesBlocked?.()) throw new FrameAccessRevoked(blocked);
    }

    const { frames: images, audio: clip } = await readSelected(reader, path, source => {
        signal?.throwIfAborted();
        if (call.frames && imagesBlocked?.()) throw new ReadDiagnostic(blocked);
        const selected = planInterval(call, videoMetadata(source));
        plan = selected;
        if (selected.tracks.frames) {
            selected.tracks.validateFrames = frames => {
                checkAccess();
                // Reject invalid or over-budget frames before starting the audio decoder.
                frameBytes(frames, start, selected.end, selected.frameLimit);
            };
        }
        return selected.tracks;
    }, signal);
    checkAccess();
    if (!plan || !!plan.tracks.audio !== !!clip || (!call.frames && images.length)) return cannotRead;

    // Validate the actual returned buffers even for injected readers that skip
    // the checkpoint. Encode only after the last revision and combined size check.
    const bytes = call.frames ? frameBytes(images, start, plan.end, plan.frameLimit) : 0;
    if (clip) {
        if (bytes + inlineLength("audio/wav", clip.data.length) > MAX_INLINE_BYTES) return smallerRead;
        if (!validWav(clip, start, plan.end)) return cannotRead;
    }
    const frames = call.frames && images.map(({ timestampSeconds, mimeType, data }) => ({
        timestamp_seconds: timestampSeconds,
        image_url: `data:${mimeType};base64,${data.toString("base64")}`,
    }));
    if (!clip) return frames ? { frames } : cannotRead;
    const audio = { start_seconds: start, audio_url: `data:audio/wav;base64,${clip.data.toString("base64")}` };
    return frames ? { frames, audio } : { audio };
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
    reader: VideoCallReader,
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

    // This lookup is the only resolution step. No path fallback, even for
    // IDs resembling filenames, absolute paths, URLs or object properties.
    const path = sources.get(call.video_id)?.path;
    try {
        if (!path) {
            if (call.type === "video_read_call") return readResult(unavailable);
            throw new Error(unavailable);
        }
        if (call.type === "video_metadata_call") {
            // An empty track selection still runs the guarded probe and its
            // final revision check, without starting either decoder.
            const source = typeof path === "string"
                ? await reader.probe(path, signal)
                : (await readSelected(reader, path, () => ({}), signal)).source;
            const info = videoMetadata(source);
            signal?.throwIfAborted();
            return { type: "video_metadata_call_output", execution: "client", call_id: call.call_id, output: info };
        }
        // A denied mixed read must not silently turn into an audio-only result.
        if (call.frames && imagesBlocked?.()) return readResult(blocked);
        const output = await readInterval(call, path, reader, signal, imagesBlocked);
        signal?.throwIfAborted();
        return readResult(output);
    } catch (error) {
        // Cancellation is control flow, never an instruction to send a diagnostic.
        // Do not propagate decoder errors (including their cause, path or stderr).
        signal?.throwIfAborted();
        if (call.type === "video_metadata_call") throw new Error(unavailable);
        if (error instanceof FrameAccessRevoked) throw error;
        if (path && typeof path !== "string" && path.expired) return readResult("Video unavailable. Attach the video again.");
        return readResult(error instanceof ReadDiagnostic ? error.message : cannotRead);
    }
}
