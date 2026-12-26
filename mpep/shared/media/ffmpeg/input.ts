import fs from "node:fs/promises";
import { resolve } from "node:path";
import type { MediaFileVersion, MediaInterval } from "../types.ts";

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

// FFmpeg opens by name. This detects ordinary replacements and writes between
// stages, but is not an atomic snapshot or a guarantee against transient swaps.
async function fileRevision(file: string): Promise<string | undefined> {
	try {
		const info = await fs.lstat(file, { bigint: true });
		if (!info.isFile()) return;
		const fields = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs];
		if (fields.every(value => value != null)) return fields.join(":");
	} catch {
		// Do not include the canonical path in errors sent to the model.
	}
}

export async function localMediaFile(input: string | MediaFileVersion) {
	const path = typeof input === "string" ? input : input.path;
	const expected = typeof input === "string" ? undefined : input;
	if (!isLocal(path)) throw new TypeError("Expected a local media file");

	// Once a difference has been observed, even restoring a link must not
	// revive the old grant. Decoder failures and cancellation do not expire it.
	function unavailable(): never {
		if (expected) expected.expired = true;
		throw new Error("Local media file unavailable");
	}
	if (expected?.expired) return unavailable();
	let file: string;
	try {
		file = await fs.realpath(resolve(path));
	} catch {
		// Filesystem errors include the original path.
		return unavailable();
	}
	if (!isLocal(file) || (expected && expected.file !== file)) return unavailable();
	const revision = await fileRevision(file);
	if (!revision || (expected && expected.revision !== revision)) return unavailable();
	return {
		file,
		version: expected ?? { path, file, revision },
		async checkRevision() {
			if (expected?.expired || await fileRevision(file) !== revision) unavailable();
		},
	};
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
