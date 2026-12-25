/**
 * Read-only full-file diffs for the Git history / worktree preview.
 *
 * Rows cover every line, not a context window: unchanged lines stay in place and
 * removed lines sit where they were. Only the bounded middle needs Pi's
 * context-0 patch helper. Reattach the common edges in full-file coordinates.
 *
 * Nothing here checks out, stages, or writes the worktree. Blobs are read with
 * bounded `cat-file` calls. Worktree bytes are read in place, without following a
 * symlink that is the file itself.
 */
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { GIT_PREVIEW_MAX_BYTES as MAX_BYTES, runGit, resolveGitPath } from "./command.ts";
import type { GitChangeFile } from "./changes.ts";
import type { GitCommit } from "./history.ts";

export type GitFileSource =
	| { kind: "workspace" }
	| { kind: "commit"; commit: GitCommit };

export interface GitDiffRow {
	kind: "context" | "added" | "removed";
	/** 1-based line in the before text. Omitted on a pure addition. */
	oldLine?: number;
	/** 1-based line in the after text. Omitted on a pure removal. */
	newLine?: number;
}

export interface GitTextDiff {
	kind: "text";
	oldLines: string[];
	newLines: string[];
	rows: GitDiffRow[];
}

export type GitFileDiff =
	| GitTextDiff
	| { kind: "binary" | "unavailable" | "tooLarge" };

/** Status entries may carry the HEAD blob recorded by porcelain v2. The public file type does not. */
type IdentityFile = GitChangeFile & { headObject?: string };

interface Hunk {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	body: string[];
}

type LoadState =
	| { state: "text"; text: string }
	| { state: "binary" }
	| { state: "tooLarge" }
	| { state: "unavailable" };

interface DiffRequest {
	root: string;
	signal?: AbortSignal;
}

const MAX_LINES = 100_000;
const BINARY_PROBE_BYTES = 8000;
const MAX_DIFF_CELLS = 4_000_000;
const PATCH_PATH = "file";

class DiffLimitError extends Error {
	constructor() {
		super("Git diff input exceeds the read bound");
		this.name = "DiffLimitError";
	}
}

// A pure insertion/deletion has a zero-sized edit grid. Bound the number of
// row objects separately, before either side allocates an array of lines.
function checkLineCount(text: string): void {
	let lines = text.length && !text.endsWith("\n") ? 1 : 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
		if (++lines > MAX_LINES) throw new DiffLimitError();
	}
}

/** Normalize CRLF storage differences; standalone carriage returns remain source data. */
function normalizeNewlines(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

/** Keep the line terminator in the comparison key, just as Pi's patch helper does. */
function lineTokens(text: string): string[] {
	return text ? text.split(/(?<=\n)/) : [];
}

function displayLine(token: string): string {
	return token.endsWith("\n") ? token.slice(0, -1) : token;
}

function parseHunkHeader(line: string): Omit<Hunk, "body"> | undefined {
	const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
	if (!match) return undefined;
	return {
		oldStart: Number(match[1]),
		oldCount: match[2] === undefined ? 1 : Number(match[2]),
		newStart: Number(match[3]),
		newCount: match[4] === undefined ? 1 : Number(match[4]),
	};
}

function parseHunks(patch: string): Hunk[] {
	const lines = patch.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	let index = 0;
	while (index < lines.length && !lines[index].startsWith("@@ ")) index++;
	const hunks: Hunk[] = [];
	while (index < lines.length) {
		const header = parseHunkHeader(lines[index]);
		if (!header) throw new Error("Could not align the full-file diff");
		index++;
		const body: string[] = [];
		while (index < lines.length && !lines[index].startsWith("@@ ")) {
			body.push(lines[index]);
			index++;
		}
		hunks.push({ ...header, body });
	}
	return hunks;
}

/**
 * Build one row per before-line and after-line.
 * A zero-length hunk range is the unified-diff quirk: the start was already
 * decremented, so that start is the last line *before* the insertion or deletion.
 */
function rowsFromPatch(patch: string, offset: number, oldEnd: number, newEnd: number): GitDiffRow[] {
	const hunks = parseHunks(patch);
	const rows: GitDiffRow[] = [];
	let oldLine = 1;
	let newLine = 1;
	const pushContext = (throughOld: number, throughNew: number) => {
		if (throughOld < oldLine - 1 || throughNew < newLine - 1) {
			throw new Error("Could not align the full-file diff");
		}
		while (oldLine <= throughOld || newLine <= throughNew) {
			if (oldLine > throughOld || newLine > throughNew) {
				throw new Error("Could not align the full-file diff");
			}
			rows.push({ kind: "context", oldLine, newLine });
			oldLine++;
			newLine++;
		}
	};
	for (const hunk of hunks) {
		pushContext(
			offset + hunk.oldStart - (hunk.oldCount === 0 ? 0 : 1),
			offset + hunk.newStart - (hunk.newCount === 0 ? 0 : 1),
		);
		for (const line of hunk.body) {
			// The marker belongs to the previous line; it is not content and has no line number.
			if (line.startsWith("\\")) continue;
			const prefix = line[0];
			if (prefix === " ") {
				rows.push({ kind: "context", oldLine, newLine });
				oldLine++;
				newLine++;
			} else if (prefix === "-") {
				rows.push({ kind: "removed", oldLine });
				oldLine++;
			} else if (prefix === "+") {
				rows.push({ kind: "added", newLine });
				newLine++;
			} else {
				throw new Error("Could not align the full-file diff");
			}
		}
	}
	pushContext(oldEnd, newEnd);
	if (oldLine !== oldEnd + 1 || newLine !== newEnd + 1) {
		throw new Error("Could not align the full-file diff");
	}
	return rows;
}

/**
 * A repeated line can move the first match of the common suffix into either
 * middle. Find the shortest prefix on each side that still achieves the full
 * longest common subsequence length. Keep just one row of lengths, not a second
 * edit script. The caller has already checked the product of the two spans.
 */
function earliestMatchEnds(before: string[], after: string[]) {
	const lengths = new Uint32Array(after.length + 1);
	let oldEnd = 0;
	for (let i = 0; i < before.length; i++) {
		const previousBest = lengths[after.length];
		let diagonal = 0;
		for (let j = 0; j < after.length; j++) {
			const above = lengths[j + 1];
			lengths[j + 1] = before[i] === after[j] ? diagonal + 1 : Math.max(above, lengths[j]);
			diagonal = above;
		}
		if (lengths[after.length] > previousBest) oldEnd = i + 1;
	}
	return { oldEnd, newEnd: lengths.indexOf(lengths[after.length]) };
}

/** How far can this side match the suffix before its last extra line? */
function suffixReach(lines: string[], from: number, end: number): number {
	let matched = 0;
	while (from < end + matched && end + matched < lines.length) {
		if (lines[from++] === lines[end + matched]) matched++;
	}
	return matched;
}

function patchWindow(before: string[], after: string[]) {
	let prefix = 0;
	while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
	let oldEnd = before.length;
	let newEnd = after.length;
	while (oldEnd > prefix && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	if ((oldEnd - prefix) * (newEnd - prefix) > MAX_DIFF_CELLS) throw new DiffLimitError();

	// For a pure insertion or deletion, the shorter remainder is a subsequence
	// of the longer one. Match forwards, not backwards: a -> b,a,a keeps the first a.
	if (oldEnd === prefix || newEnd === prefix) return { prefix, oldEnd: prefix, newEnd: prefix };
	if (oldEnd === before.length) return { prefix, oldEnd, newEnd };

	const first = before[oldEnd];
	if (before.indexOf(first, prefix) === oldEnd && after.indexOf(first, prefix) === newEnd) {
		return { prefix, oldEnd, newEnd };
	}

	// In a shortest edit script, once one side reaches the suffix, every
	// remaining line on that side must match. Pi's Myers search takes the
	// furthest-reaching last edit, preferring an insertion on equal reach.
	// Hand that one-sided tail to the linear pass, never back to the patcher.
	const ends = earliestMatchEnds(before.slice(prefix, oldEnd), after.slice(prefix, newEnd));
	const removed = suffixReach(before, prefix + ends.oldEnd, oldEnd);
	const added = suffixReach(after, prefix + ends.newEnd, newEnd);
	if (removed > added) oldEnd = before.indexOf(first, prefix + ends.oldEnd);
	else if (added > 0) newEnd = after.indexOf(first, prefix + ends.newEnd);
	return { prefix, oldEnd, newEnd };
}

/** Build the full-file view without asking Pi to search outside the checked window. */
export function createFullFileDiff(
	before: string,
	after: string,
	makePatch = generateUnifiedPatch,
): GitTextDiff {
	checkLineCount(before);
	checkLineCount(after);
	const oldText = normalizeNewlines(before);
	const newText = normalizeNewlines(after);
	if (oldText === newText) {
		const lines = oldText.split("\n");
		if (lines.at(-1) === "") lines.pop();
		return {
			kind: "text",
			oldLines: lines,
			newLines: lines.slice(),
			rows: lines.map((_, index) => ({
				kind: "context",
				oldLine: index + 1,
				newLine: index + 1,
			})),
		};
	}

	const oldLines = lineTokens(oldText);
	const newLines = lineTokens(newText);
	const { prefix, oldEnd, newEnd } = patchWindow(oldLines, newLines);
	const patch = oldEnd === prefix && newEnd === prefix ? "" : makePatch(
		PATCH_PATH,
		oldLines.slice(prefix, oldEnd).join(""),
		newLines.slice(prefix, newEnd).join(""),
		0,
	);
	const rows = rowsFromPatch(patch, prefix, oldEnd, newEnd);
	for (const row of rows) {
		if (row.kind !== "context") continue;
		if (oldLines[row.oldLine! - 1] !== newLines[row.newLine! - 1]) {
			throw new Error("Could not align the full-file diff");
		}
	}

	let i = oldEnd;
	let j = newEnd;
	while (i < oldLines.length || j < newLines.length) {
		if (oldLines[i] === newLines[j]) {
			rows.push({ kind: "context", oldLine: ++i, newLine: ++j });
		} else if (oldLines.length - i > newLines.length - j) {
			rows.push({ kind: "removed", oldLine: ++i });
		} else if (oldLines.length - i < newLines.length - j) {
			rows.push({ kind: "added", newLine: ++j });
		} else {
			throw new Error("Could not align the full-file diff");
		}
	}
	return {
		kind: "text",
		oldLines: oldLines.map(displayLine),
		newLines: newLines.map(displayLine),
		rows,
	};
}

function isOid(value: string): boolean {
	return /^[0-9a-f]{4,64}$/i.test(value);
}

function limitError(error: unknown): boolean {
	if (error instanceof DiffLimitError) return true;
	const code = (error as { code?: string }).code;
	return code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

function contained(rootReal: string, candidateReal: string): boolean {
	const suffix = relative(rootReal, candidateReal);
	return suffix === "" || (
		!isAbsolute(suffix) &&
		suffix !== ".." &&
		!suffix.startsWith(`..${sep}`) &&
		!suffix.startsWith("../")
	);
}

/**
 * HEAD blob recorded for a rename or a type change.
 * Porcelain's hH field is that blob, which stays valid when the worktree path
 * is not the path stored in HEAD (a staged rename).
 */
function recordedHeadBlob(file: GitChangeFile): string | undefined {
	const object = (file as IdentityFile).headObject;
	if (typeof object !== "string" || !isOid(object) || /^0+$/.test(object)) return undefined;
	if (!file.categories.includes("renamed") && !file.categories.includes("typeChanged")) return undefined;
	return object.toLowerCase();
}

function looksBinary(buffer: Buffer): boolean {
	const length = Math.min(buffer.length, BINARY_PROBE_BYTES);
	for (let index = 0; index < length; index++) {
		const byte = buffer[index];
		if (byte === 0 || byte === 127) return true;
		if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) return true;
	}
	return false;
}

function decodeText(buffer: Buffer): string | undefined {
	if (looksBinary(buffer)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		return undefined;
	}
}

async function gitOutput(request: DiffRequest, args: string[], input?: Buffer): Promise<Buffer | undefined> {
	try {
		const output = await runGit(request.root, args, { input, signal: request.signal });
		request.signal?.throwIfAborted();
		return output;
	} catch (error) {
		request.signal?.throwIfAborted();
		if (limitError(error)) throw new DiffLimitError();
		return undefined;
	}
}

interface ObjectInfo {
	type: string;
	size: number;
}

/** `missing` is a successful answer that the name is absent. A thrown Git command is not. */
async function describeObject(request: DiffRequest, object: string): Promise<ObjectInfo | "missing" | undefined> {
	const output = await gitOutput(request, ["cat-file", "--batch-check", "-Z"], Buffer.from(`${object}\0`));
	if (!output) return undefined;
	const end = output.indexOf(0);
	if (end < 0) return undefined;
	const header = output.toString("utf8", 0, end);
	if (header.endsWith(" missing")) return "missing";
	const match = /^[0-9a-f]+ (blob|commit|tree|tag) (\d+)$/i.exec(header);
	if (!match) return undefined;
	return { type: match[1].toLowerCase(), size: Number(match[2]) };
}

async function readBlob(request: DiffRequest, object: string, allowMissing = false): Promise<LoadState> {
	const info = await describeObject(request, object);
	if (info === undefined) return { state: "unavailable" };
	if (info === "missing") return allowMissing ? { state: "text", text: "" } : { state: "unavailable" };
	// A gitlink is a commit, and a directory is a tree. Neither has text lines.
	if (info.type !== "blob") return { state: "unavailable" };
	if (info.size > MAX_BYTES) return { state: "tooLarge" };
	const output = await gitOutput(request, ["cat-file", "--batch", "-Z"], Buffer.from(`${object}\0`));
	if (!output) return { state: "unavailable" };
	const headerEnd = output.indexOf(0);
	if (headerEnd < 0 || output.length < headerEnd + 1 + info.size + 1) return { state: "unavailable" };
	const data = output.subarray(headerEnd + 1, headerEnd + 1 + info.size);
	const text = decodeText(data);
	if (text === undefined) return { state: "binary" };
	return { state: "text", text };
}

async function declaredBinary(request: DiffRequest, path: string, source?: string): Promise<boolean | undefined> {
	const args = ["check-attr", "-z", "--stdin", "diff"];
	if (source) args.splice(1, 0, "--source", source);
	const output = await gitOutput(request, args, Buffer.from(`${path}\0`));
	if (!output) return undefined;
	const fields = output.toString("utf8").split("\0");
	// path, attribute, value, trailing empty field.
	return fields[2] === "unset";
}

function relativeParts(path: string): string[] | undefined {
	if (!path || path.includes("\0")) return undefined;
	// Git's separator is '/'; a backslash is a literal filename character on POSIX.
	const parts = sep === "\\" ? path.split(/[/\\]/) : path.split("/");
	if (parts.some(part => part === "" || part === "." || part === "..")) return undefined;
	return parts;
}

async function readWorktreeFile({ root, signal }: DiffRequest, path: string): Promise<LoadState | "absent"> {
	signal?.throwIfAborted();
	if (!resolveGitPath(root, path)) return { state: "unavailable" };
	const parts = relativeParts(path);
	if (!parts) return { state: "unavailable" };
	let rootReal: string;
	try {
		rootReal = await realpath(root);
	} catch {
		return { state: "unavailable" };
	}
	let current = root;
	for (let index = 0; index < parts.length; index++) {
		signal?.throwIfAborted();
		const next = join(current, parts[index]);
		const last = index === parts.length - 1;
		let stat: Awaited<ReturnType<typeof lstat>>;
		try {
			stat = await lstat(next);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
			return { state: "unavailable" };
		}
		signal?.throwIfAborted();
		if (stat.isSymbolicLink()) {
			if (last) {
				// The file *is* the symlink. Its preview is the link text, never the target bytes.
				try {
					const link = await readlink(next);
					return { state: "text", text: link };
				} catch {
					return { state: "unavailable" };
				}
			}
			let linked: string;
			try {
				linked = await realpath(next);
			} catch {
				return { state: "unavailable" };
			}
			if (!contained(rootReal, linked)) return { state: "unavailable" };
			current = linked;
			continue;
		}
		if (!last) {
			if (!stat.isDirectory()) return { state: "unavailable" };
			current = next;
			continue;
		}
		if (stat.isDirectory()) return { state: "unavailable" };
		if (!stat.isFile()) return { state: "unavailable" };
		let parentReal: string;
		try {
			parentReal = await realpath(current);
		} catch {
			return { state: "unavailable" };
		}
		if (!contained(rootReal, parentReal)) return { state: "unavailable" };
		if (stat.size > MAX_BYTES) return { state: "tooLarge" };
		signal?.throwIfAborted();
		return readRegularFile(next, stat.size, signal);
	}
	return { state: "unavailable" };
}

/** `O_NOFOLLOW` closes the race where the path becomes a symlink after lstat. */
async function readRegularFile(path: string, size: number, signal?: AbortSignal): Promise<LoadState> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, flags);
	} catch {
		return { state: "unavailable" };
	}
	try {
		signal?.throwIfAborted();
		const stat = await handle.stat();
		signal?.throwIfAborted();
		if (!stat.isFile()) return { state: "unavailable" };
		if (stat.size > MAX_BYTES) return { state: "tooLarge" };
		if (stat.size !== size) return { state: "unavailable" };
		const data = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
			signal?.throwIfAborted();
			if (bytesRead === 0) return { state: "unavailable" };
			offset += bytesRead;
		}
		const text = decodeText(data);
		if (text === undefined) return { state: "binary" };
		return { state: "text", text };
	} catch (error) {
		signal?.throwIfAborted();
		if (limitError(error)) return { state: "tooLarge" };
		return { state: "unavailable" };
	} finally {
		await handle.close();
	}
}

async function readHead({ root, signal }: DiffRequest): Promise<string | null | undefined> {
	let output: Buffer | undefined;
	try {
		output = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { signal });
	} catch (error) {
		if (limitError(error)) throw new DiffLimitError();
		signal?.throwIfAborted();
		// A quiet missing HEAD is exit 1. Any other failure is not an empty history.
		if ((error as { code?: number | string }).code === 1) return null;
		return undefined;
	}
	if (!Buffer.isBuffer(output)) return undefined;
	const hash = output.toString("utf8").trim();
	if (!hash) return null;
	return isOid(hash) ? hash.toLowerCase() : undefined;
}

async function revisionReady(request: DiffRequest, hash: string): Promise<boolean | undefined> {
	const info = await describeObject(request, hash);
	if (info === undefined) return undefined;
	if (info === "missing") return false;
	return info.type === "commit";
}

function combine(before: LoadState, after: LoadState): GitFileDiff {
	if (before.state === "unavailable" || after.state === "unavailable") return { kind: "unavailable" };
	if (before.state === "tooLarge" || after.state === "tooLarge") return { kind: "tooLarge" };
	if (before.state === "binary" || after.state === "binary") return { kind: "binary" };
	return createFullFileDiff(before.text, after.text);
}

async function applyBinaryAttribute(request: DiffRequest, path: string, loaded: LoadState, source?: string): Promise<LoadState> {
	if (loaded.state === "tooLarge" || loaded.state === "unavailable" || (loaded.state === "text" && loaded.text === "")) return loaded;
	const binary = await declaredBinary(request, path, source);
	// A failed attribute lookup must not hide text that we already decoded.
	if (binary) return { state: "binary" };
	return loaded;
}

async function readWorkspaceSide(request: DiffRequest, file: GitChangeFile, head: string | null): Promise<{ before: LoadState; after: LoadState }> {
	const headBlob = recordedHeadBlob(file);
	let before: LoadState;
	if (headBlob) {
		// readBlob already checks the recorded object type and size. Unlike a new
		// path, a missing recorded blob cannot be treated as an empty file.
		before = await readBlob(request, headBlob);
	} else if (head) {
		const beforePath = file.originalPath ?? file.path;
		if (!resolveGitPath(request.root, beforePath)) before = { state: "unavailable" };
		else before = await readBlob(request, `${head}:${beforePath}`, true);
	} else {
		before = { state: "text", text: "" };
	}
	const disk = await readWorktreeFile(request, file.path);
	let after: LoadState;
	if (disk === "absent") after = file.deleted ? { state: "text", text: "" } : { state: "unavailable" };
	else after = disk;
	const attributePath = file.path;
	before = await applyBinaryAttribute(request, file.originalPath ?? attributePath, before, head ?? undefined);
	after = await applyBinaryAttribute(request, attributePath, after);
	return { before, after };
}

async function readCommitSide(request: DiffRequest, commit: GitCommit, file: GitChangeFile): Promise<{ before: LoadState; after: LoadState } | undefined> {
	if (!isOid(commit.hash)) return undefined;
	const hash = commit.hash.toLowerCase();
	const ready = await revisionReady(request, hash);
	if (ready !== true) return undefined;
	const parents = Array.isArray(commit.parents) ? commit.parents : undefined;
	if (!parents || parents.some(parent => !isOid(parent))) return undefined;
	const parent = parents[0]?.toLowerCase();
	if (parent) {
		const parentReady = await revisionReady(request, parent);
		if (parentReady !== true) return undefined;
	}
	const beforePath = file.originalPath ?? file.path;
	const afterPath = file.path;
	if (!resolveGitPath(request.root, beforePath) || !resolveGitPath(request.root, afterPath)) return undefined;
	const before = parent
		? await readBlob(request, `${parent}:${beforePath}`, file.categories.includes("added"))
		: { state: "text", text: "" } satisfies LoadState;
	const after = await readBlob(request, `${hash}:${afterPath}`, file.deleted);
	return {
		before: await applyBinaryAttribute(request, beforePath, before, parent),
		after: await applyBinaryAttribute(request, afterPath, after, hash),
	};
}

export async function readGitFileDiff(
	root: string,
	source: GitFileSource,
	file: GitChangeFile,
	signal?: AbortSignal,
): Promise<GitFileDiff> {
	const request = { root, signal };
	try {
		signal?.throwIfAborted();
		if (!file?.path || !resolveGitPath(root, file.path)) return { kind: "unavailable" };
		if (file.originalPath && !resolveGitPath(root, file.originalPath)) return { kind: "unavailable" };
		// The change list already asked Git, which classified this path as binary.
		if (file.kind === "binary") return { kind: "binary" };
		if (source.kind === "workspace") {
			const head = await readHead(request);
			signal?.throwIfAborted();
			if (head === undefined) return { kind: "unavailable" };
			const sides = await readWorkspaceSide(request, file, head);
			signal?.throwIfAborted();
			return combine(sides.before, sides.after);
		}
		if (source.kind === "commit") {
			const sides = await readCommitSide(request, source.commit, file);
			if (!sides) return { kind: "unavailable" };
			signal?.throwIfAborted();
			return combine(sides.before, sides.after);
		}
		return { kind: "unavailable" };
	} catch (error) {
		signal?.throwIfAborted();
		if (limitError(error)) return { kind: "tooLarge" };
		return { kind: "unavailable" };
	}
}
