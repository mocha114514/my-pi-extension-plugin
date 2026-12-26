import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { TUI } from "@earendil-works/pi-tui";
import { type GitChangeFile, readGitChanges } from "../../../mpep/shared/git/changes.ts";
import { readGitStatus, resolveGitRoot } from "../../../mpep/shared/git/status.ts";

// Isolate Pi before loading the preview modules. Neither overlay is rendered.
const root = join(tmpdir(), `mpep-git-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = root;
const { createFullFileDiff, readGitFileDiff } = await import("../../../mpep/shared/git/file-diff.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");
const { showGitCodePreview } = await import("../../../mpep/statusline/git/code-preview.ts");

const file: GitChangeFile = {
	path: "new.ts", originalPath: "old.ts", categories: ["renamed"],
	kind: "text", deleted: false, additions: 1, deletions: 1,
};

test("the per-side diff limit counts blank lines but not a phantom row after the final newline", () => {
	const limit = "\n".repeat(100_000);
	assert.equal(createFullFileDiff(limit, limit).rows.length, 100_000);
	const over = limit + "x";
	const error = { name: "DiffLimitError" };
	assert.throws(() => createFullFileDiff("", over), error);
	assert.throws(() => createFullFileDiff(over, ""), error);
	assert.throws(() => createFullFileDiff(over, over), error);
	assert.throws(() => createFullFileDiff("a\n".repeat(2001), "b\n".repeat(2001)), error);
});

test("the patch search only receives the budgeted line ranges", async t => {
	const { generateUnifiedPatch } = await import("@earendil-works/pi-coding-agent");
	const patch = t.mock.fn(generateUnifiedPatch);
	const tail = "a\n".repeat(32);
	const block = "b\n".repeat(32);
	const inserted = createFullFileDiff(tail, block + tail, patch);
	const deleted = createFullFileDiff(block + tail, tail, patch);
	assert.equal(patch.mock.callCount(), 0);
	assert.deepEqual(inserted.rows[32], { kind: "context", oldLine: 1, newLine: 33 });
	assert.deepEqual(deleted.rows[32], { kind: "context", oldLine: 33, newLine: 1 });

	createFullFileDiff("top\nold\n" + tail, "top\nnew\n" + tail, patch);
	assert.deepEqual(patch.mock.calls.map(call => call.arguments), [["file", "old\n", "new\n", 0]]);
});

test("zero-length hunk ranges and unchanged gaps use full-file coordinates", () => {
	const diff = createFullFileDiff("head\nold\nmid\nlast\nend", "head\nmid\nnew\nlast\nmore\nend");
	assert.deepEqual(diff.rows, [
		{ kind: "context", oldLine: 1, newLine: 1 },
		{ kind: "removed", oldLine: 2 },
		{ kind: "context", oldLine: 3, newLine: 2 },
		{ kind: "added", newLine: 3 },
		{ kind: "context", oldLine: 4, newLine: 4 },
		{ kind: "added", newLine: 5 },
		{ kind: "context", oldLine: 5, newLine: 6 },
	]);
});

test("line endings participate in alignment but not display", () => {
	const bare = "head\nx";
	const terminated = "head\r\nx\r\n";
	for (const [before, after] of [[bare, terminated], [terminated, bare]]) {
		const diff = createFullFileDiff(before, after);
		assert.deepEqual(diff.oldLines, ["head", "x"]);
		assert.deepEqual(diff.newLines, diff.oldLines);
		assert.deepEqual(diff.rows, [
			{ kind: "context", oldLine: 1, newLine: 1 },
			{ kind: "removed", oldLine: 2 },
			{ kind: "added", newLine: 2 },
		]);
	}
	assert.deepEqual(createFullFileDiff("x\r\n", "x\n").rows, [{ kind: "context", oldLine: 1, newLine: 1 }]);
	assert.deepEqual(createFullFileDiff("", "").rows, []);
	assert.deepEqual(createFullFileDiff("", "\n").rows, [{ kind: "added", newLine: 1 }]);
	assert.deepEqual(createFullFileDiff("\n", "").rows, [{ kind: "removed", oldLine: 1 }]);
	const blanks = createFullFileDiff("x\r", "x\n\n");
	assert.deepEqual(blanks.oldLines, ["x\r"]);
	assert.deepEqual(blanks.newLines, ["x", ""]);
});

test("repeated lines keep Pi's choice of context on either side of a shared tail", () => {
	const alignment = (before: string, after: string) => createFullFileDiff(
		before.replace(/./g, "$&\n"),
		after.replace(/./g, "$&\n"),
	).rows.map(row => row.kind === "context" ? "=" : row.kind === "added" ? "+" : "-").join("");

	assert.equal(alignment("a", "baa"), "+=+");
	assert.equal(alignment("baa", "a"), "-=-");
	assert.equal(alignment("aa", "ba"), "+=-");
	assert.equal(alignment("ba", "aa"), "-=+");
	assert.equal(alignment("abbab", "babab"), "+==-==");
	assert.equal(alignment("aaabab", "bbbaab"), "+++==-=--");
});

/** A command stays pending until the test supplies output or its owner cancels. */
function pendingGit(t: TestContext) {
	const calls: {
		args: string[];
		options: ExecFileOptions;
		input?: string;
		reply: (output: string) => void;
	}[] = [];
	t.mock.method(childProcess, "execFile", (
		command: string,
		args: string[],
		options: ExecFileOptions,
		done: (error: Error | null, stdout: Buffer) => void,
	) => {
		assert.equal(command, "git");
		const { signal } = options;
		const cancel = () => done(new Error("cancelled"), Buffer.alloc(0));
		signal?.addEventListener("abort", cancel, { once: true });
		return {
			stdin: {
				on() {},
				end(input?: Buffer) {
					calls.push({
						args, options, input: input?.toString(),
						reply(output) {
							signal?.removeEventListener("abort", cancel);
							done(null, Buffer.from(output));
						},
					});
				},
			},
		};
	});
	return calls;
}

test("untracked counts span chunks without extending the binary probe or adding a phantom line", async t => {
	const calls = pendingGit(t);
	const { signal } = new AbortController();
	const samples: [name: string, chunks: string[], additions: number | null][] = [
		["empty", [], 0],
		["short", ["x"], 1],
		["terminated", ["a\r", "\n\n"], 2],
		["partial", ["a\n", "ta", "il"], 2],
		["binary", ["x".repeat(7999), "\0\n"], null],
		["outside", ["x".repeat(8000), "\0\nend"], 2],
		["forced", ["\0", "\n"], 1],
	];
	const files = new Map(samples.map(([name, chunks]) => [join(root, name), chunks]));
	t.mock.method(fs.promises, "lstat", async () => ({ isFile: () => true, isSymbolicLink: () => false }));
	t.mock.method(fs, "createReadStream", async function* (path: string, options: { signal: AbortSignal }) {
		assert.equal(options.signal, signal);
		for (const chunk of files.get(path)!) yield Buffer.from(chunk);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const pending = readGitChanges(root, signal);
	calls[0].reply(samples.map(([name]) => "? " + name + "\0").join(""));
	calls[1].reply("a".repeat(40));
	await setImmediate();
	calls[2].reply(""); // No tracked changes in numstat.
	calls[3].reply("forced\0diff\0set\0");
	const changes = await pending;
	for (const [name, , count] of samples) {
		const entry = changes.find(change => change.path === name)!;
		const expected = count === null ? ["binary", null, null] : ["text", count, 0];
		assert.deepEqual([entry.kind, entry.additions, entry.deletions], expected, name);
	}
});

test("footer commands share the preview bounds and never spawn for an already cancelled probe", async t => {
	const calls = pendingGit(t);
	const controller = new AbortController();
	const { signal } = controller;
	const status = readGitStatus(root, signal);
	const repo = resolveGitRoot(root, signal);
	assert.equal(calls.length, 2);
	for (const { args, options } of calls) {
		assert.equal(args[0], "--no-optional-locks");
		assert.equal(options.signal, signal);
		assert.equal(options.timeout, 15_000);
		assert.equal(options.maxBuffer, 16 * 1024 * 1024);
		assert.equal(options.env?.GIT_TERMINAL_PROMPT, "0");
		assert.equal(options.env?.GIT_NO_LAZY_FETCH, "1");
	}
	calls[0]!.reply("# branch.head main\n");
	calls[1]!.reply(`${root} \r\n`);
	assert.equal((await status).branch, "main");
	assert.equal(await repo, `${root} `);
	controller.abort();
	await assert.rejects(readGitStatus(root, signal), { name: "AbortError" });
	assert.equal(calls.length, 2);
});

test("closing each overlay aborts only its own Git commands and prevents late repaints", async t => {
	const calls = pendingGit(t);
	const requestRender = t.mock.fn();
	const tui = { showOverlay: () => ({ hide() {} }), requestRender } as unknown as TUI;
	const options = { tui, root, theme: () => assert.fail("unexpected render"), onClose() {} };
	const closeList = showGitPreview(options);
	const list = calls.slice();
	assert.equal(list.length, 3, "history HEAD, workspace status and workspace HEAD");
	const closeFile = showGitCodePreview({ ...options, source: { kind: "workspace" }, file });
	const renderCount = requestRender.mock.callCount();
	closeFile();
	assert.equal(calls[3]?.options.signal?.aborted, true);
	assert.ok(list.every(call => call.options.signal?.aborted === false));
	closeList();
	await setImmediate();
	assert.ok(list.every(call => call.options.signal?.aborted));
	assert.equal(requestRender.mock.callCount(), renderCount);
	assert.equal(calls.length, 4);
});

test("a recorded rename blob is described once and cancellation stops before the disk read", async t => {
	const calls = pendingGit(t);
	const controller = new AbortController();
	const headObject = "b".repeat(40);
	const renamed = { ...file, headObject };
	const result = readGitFileDiff(root, { kind: "workspace" }, renamed, controller.signal);
	calls[0]!.reply("a".repeat(40));
	await setImmediate();
	assert.ok(calls[1]?.args.includes("--batch-check"));
	assert.equal(calls[1].input, `${headObject}\0`);
	calls[1].reply(`${headObject} blob 1\0`);
	await setImmediate();
	assert.ok(calls[2]?.args.includes("--batch"));
	assert.equal(calls[2].input, `${headObject}\0`);
	controller.abort();
	await assert.rejects(result, { name: "AbortError" });
	assert.equal(calls.length, 3);
});
