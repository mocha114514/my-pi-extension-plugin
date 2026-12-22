import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Pi 1.11's readCandidates is internal. Vary only the supplied spelling, never
// the cwd or home we place it in. A leading @ belongs to the name, not the CLI.
function variants(path: string): string[] {
	const decomposed = path.normalize("NFD");
	return [
		path,
		path.replace(/ (AM|PM)\./gi, "\u202f$1."),
		decomposed,
		path.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

function localSpelling(input: string): string {
	if (!input.trim() || input.includes("\0") || /^[\\/]{2}/.test(input.trimStart())) {
		throw new Error("Invalid local video path.");
	}
	if (input.startsWith("file://")) {
		// Decode once, before producing variants. Work with native paths from
		// here on so encoded %, # and ? cannot become URL syntax on a retry.
		try {
			const url = new URL(input);
			if (!url.hostname) {
				const file = fileURLToPath(url);
				if (!file.includes("\0") && !/^[\\/]{2}/.test(file)) return file;
			}
		} catch {
			// URL parsing errors may include the entire input.
		}
		throw new Error("Invalid local video file URL.");
	}
	if (/^[a-z][a-z\d+.-]*:/i.test(input.trimStart()) && !(process.platform === "win32" && /^[a-z]:[\\/]/i.test(input))) {
		throw new Error("read_video requires a local file path, not a URL or stream.");
	}
	return input;
}

function place(path: string, cwd: string): string {
	if (process.platform === "win32" && !path.includes("\\")) {
		path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:/`);
	}
	if (path === "~" || path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
		path = join(homedir(), path.slice(2));
	}
	const file = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
	// Never probe a network share, including one inherited from the cwd.
	if (/^[\\/]{2}/.test(file)) throw new Error("Invalid local video path.");
	return file;
}

export async function resolveVideoPath(
	input: string,
	cwd: string,
	signal?: AbortSignal,
	probe: (file: string) => Promise<unknown> = lstat,
): Promise<string> {
	signal?.throwIfAborted();
	const original = localSpelling(input);
	const plain = original.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	const spellings = plain === original ? variants(original) : [...variants(original), ...variants(plain)];
	const places = [...new Set(spellings)].map(path => place(path, cwd));
	const candidates = new Set(places);
	if (candidates.size === 1) return places[0];

	// lstat sees directories and dangling links. They win over a sibling just
	// like regular files; the media reader decides whether the winner is usable.
	for (const file of candidates) {
		signal?.throwIfAborted();
		try {
			await probe(file);
		} catch (error) {
			signal?.throwIfAborted();
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			throw new Error("Local media file unavailable");
		}
		signal?.throwIfAborted();
		return file;
	}
	throw new Error("Local media file unavailable");
}
