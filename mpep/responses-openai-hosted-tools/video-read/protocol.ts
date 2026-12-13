import { Buffer } from "node:buffer";

/** Only client-executed items belong here. Keep the original response items for replay. */
export interface InputVideoReference {
    type: "input_video_reference";
    execution: "client";
    video_id: string;
}

interface ClientCall {
    id: string;
    call_id: string;
    execution: "client";
    video_id: string;
}

export interface VideoMetadataCall extends ClientCall {
    type: "video_metadata_call";
}

interface FrameSize {
    width: number;
    height: number;
}

export interface VideoFrameOptions {
    fps: number;
    crop?: FrameSize & { x: number; y: number };
    size?: FrameSize;
}

/** Normalized executable reads, not partial stream events or server-side reads. */
export type VideoReadCall = ClientCall & {
    type: "video_read_call";
    status: "completed";
    start_seconds: number;
    end_seconds: number;
    compression?: number | null;
} & (
    | { modalities: ["audio"]; frames?: never }
    | { modalities: ["frames"] | ["frames", "audio"] | ["audio", "frames"]; frames: VideoFrameOptions }
);

export type VideoCall = VideoMetadataCall | VideoReadCall;

export interface VideoMetadataOutput {
    type: "video_metadata_call_output";
    execution: "client";
    call_id: string;
    output: {
        duration_seconds: number;
        width: number;
        height: number;
        source_fps: number;
        has_audio: boolean;
    };
}

export interface VideoFrameOutput {
    timestamp_seconds: number;
    image_url: string;
}

interface VideoAudioOutput {
    start_seconds: number;
    audio_url: string;
}

export interface VideoReadOutput {
    type: "video_read_call_output";
    execution: "client";
    call_id: string;
    status: "completed";
    output: string
        | { frames: VideoFrameOutput[]; audio?: VideoAudioOutput }
        | { audio: VideoAudioOutput; frames?: never };
}

export type VideoCallOutput = VideoMetadataOutput | VideoReadOutput;

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVideoId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 64 &&
        value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 64;
}

/** The caller supplies an opaque ID created locally, never a filename or file_id. */
export function videoReference(videoId: string): InputVideoReference {
    if (!isVideoId(videoId)) throw new Error("Invalid video identifier.");
    return { type: "input_video_reference", execution: "client", video_id: videoId };
}

function positive(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function pixel(value: unknown, min: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= 0xffff_ffff;
}

function frameOptions(value: unknown): VideoFrameOptions | undefined {
    if (!record(value) || !positive(value.fps)) return undefined;
    const result: VideoFrameOptions = { fps: value.fps };
    const { crop, size } = value;
    if (crop != null) {
        if (!record(crop) || !pixel(crop.x, 0) || !pixel(crop.y, 0) ||
            !pixel(crop.width, 1) || !pixel(crop.height, 1)) return undefined;
        result.crop = { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
    }
    if (size != null) {
        if (!record(size) || !pixel(size.width, 1) || !pixel(size.height, 1)) return undefined;
        result.size = { width: size.width, height: size.height };
    }
    return result;
}

/**
 * Parse a single output item, not a stream envelope. Copy only wire fields needed
 * for execution: in particular, never spread untrusted decoder options or paths.
 * The caller must wait for a final item; metadata has no read-style status.
 */
export function parseVideoCall(item: unknown): VideoCall | undefined {
    if (!record(item) || item.execution !== "client" || item.file_id != null ||
        !isVideoId(item.video_id) || typeof item.id !== "string" || !item.id ||
        typeof item.call_id !== "string" || !item.call_id || item.call_id.length > 64) return undefined;

    const base: ClientCall = {
        execution: "client",
        id: item.id,
        call_id: item.call_id,
        video_id: item.video_id,
    };
    if (item.type === "video_metadata_call") {
        return item.status === undefined ? { ...base, type: item.type } : undefined;
    }
    if (item.type !== "video_read_call" || item.status !== "completed") return undefined;

    const { start_seconds, end_seconds, modalities, compression } = item;
    if (typeof start_seconds !== "number" || !Number.isFinite(start_seconds) || start_seconds < 0 ||
        !positive(end_seconds) || end_seconds <= start_seconds || !Array.isArray(modalities) ||
        (compression != null && (typeof compression !== "number" || !Number.isFinite(compression) ||
            compression < 0 || compression > 1))) return undefined;

    const read = {
        ...base,
        type: "video_read_call" as const,
        status: "completed" as const,
        start_seconds,
        end_seconds,
        ...(compression === undefined ? {} : { compression }),
    };
    if (modalities.length === 1 && modalities[0] === "audio" && item.frames == null) {
        return { ...read, modalities: ["audio"] };
    }
    const frames = frameOptions(item.frames);
    if (!frames) return undefined;
    if (modalities.length === 1 && modalities[0] === "frames") {
        return { ...read, modalities: ["frames"], frames };
    }
    if (modalities.length === 2) {
        if (modalities[0] === "frames" && modalities[1] === "audio") {
            return { ...read, modalities: ["frames", "audio"], frames };
        }
        if (modalities[0] === "audio" && modalities[1] === "frames") {
            return { ...read, modalities: ["audio", "frames"], frames };
        }
    }
    return undefined;
}
