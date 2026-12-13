import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { MediaInterval } from "../types.ts";

export const MAX_PIXELS = 4096 * 4096;
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Restrict the demuxer too: a local HLS/DASH/concat manifest is not a local
// media file. Never enable nested network protocols, devices or image sequences.
const CONTAINERS = [
	"mov", "matroska", "avi", "mpeg", "mpegts", "flv", "asf", "mxf", "ogg", "nut", "dv", "gif",
	"mp3", "aac", "ac3", "eac3", "flac", "wav", "w64", "aiff", "amr", "ape", "wv", "caf", "au",
];

function isLocal(path: string): boolean {
	if (typeof path !== "string" || !path.trim() || path.includes("\0")) return false;
	const name = path.trimStart();
	if (/^[\\/]{2}/.test(name)) return false;
	return !/^[a-z][a-z\d+.\-]*:/i.test(name) || (process.platform === "win32" && /^[a-z]:[\\/]/i.test(name));
}

export async function localMediaPath(path: string): Promise<string> {
	if (!isLocal(path)) throw new TypeError("Expected a local media file");
	try {
		const file = await realpath(resolve(path));
		if (isLocal(file) && (await stat(file)).isFile()) return file;
	} catch {
		// Filesystem errors include the original path.
	}
	throw new Error("Local media file unavailable");
}

export function inputArgs(file: string): string[] {
	return [
		"-protocol_whitelist", "file",
		"-format_whitelist", CONTAINERS.join(","),
		"-max_streams", "64",
		"-max_pixels", String(MAX_PIXELS),
		"-threads", "2",
		"-i", file,
	];
}

/** Seek on input without rebasing the filtered timestamps to the seek point. */
export function decodeArgs(file: string, index: number, seekSeconds: number, legacyRotation?: number): string[] {
	return [
		"-nostdin", "-nostats", "-v", "quiet", "-xerror",
		"-filter_threads", "1",
		"-copyts", "-start_at_zero",
		// Preserve preroll for VFR sampling. The filters enforce the exact range.
		...(seekSeconds > 0 ? ["-ss", seekSeconds.toFixed(6), "-noaccurate_seek"] : []),
		// FFmpeg applies the display matrix exactly once before the user graph.
		// Supply a matrix only for old files that carry a rotate tag instead.
		...(legacyRotation ? [`-display_rotation:${index}`, String(legacyRotation)] : []),
		...inputArgs(file),
		"-map", `0:${index}`,
		"-map_metadata", "-1", "-map_chapters", "-1",
		"-threads", "1",
	];
}

export function checkInterval(range: MediaInterval): void {
	if (!range || !validSeconds(range.startSeconds) || !validSeconds(range.endSeconds)
		|| Math.round(range.startSeconds * 1e6) >= Math.round(range.endSeconds * 1e6)) {
		throw new RangeError("Expected a non-empty media interval");
	}
}

export function validSeconds(seconds: number): boolean {
	return Number.isFinite(seconds) && seconds >= 0 && seconds <= Number.MAX_SAFE_INTEGER / 1e6;
}
