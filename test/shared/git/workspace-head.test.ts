import assert from "node:assert/strict";
import childProcess, { type ExecFileOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { type GitChangeFile, readGitChanges } from "../../../mpep/shared/git/changes.ts";
import type { GitFileDiff } from "../../../mpep/shared/git/file-diff.ts";
import { MemoryTerminal } from "../../path-links/terminal.ts";

process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `mpep-head-${randomUUID()}`);
const { initTheme } = await import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { readGitFileDiff } = await import("../../../mpep/shared/git/file-diff.ts");
const { reloadLanguageSettings } = await import("../../../mpep/shared/i18n/index.ts");
const { showGitCodePreview } = await import("../../../mpep/statusline/git/code-preview.ts");

const workspace = { kind: "workspace" } as const;
const initial = "a".repeat(40);
const next = "b".repeat(40);
const blob = "1".repeat(40);
const index = "2".repeat(40);
const status = [
	`1 MM N... 100644 100644 100644 ${blob} ${index} demo.txt`,
	`2 RM N... 100644 100644 100644 ${blob} ${index} R075 renamed.txt\0old.txt`,
	`1 .M N... 100644 100644 100644 ${blob} ${blob} image.bin`,
	"? new.txt",
	"",
].join("\0");

/** Use real file reads but no repository. HEAD, the index and the original blob are distinct. */
function fixture(t: TestContext, unborn = false) {
	const root = mkdtempSync(join(tmpdir(), "mpep-workspace-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const write = (path: string, text: string) => writeFileSync(join(root, path), text);
	write("demo.txt", "banner\nrate=7\n");
	write("renamed.txt", "rate=8\n");
	write("new.txt", "new\n");
	write("image.bin", "\0");

	const git = { root, write, calls: mockGit(t, root, reply), head: (unborn ? null : initial) as string | null | Error };
	function reply(args: string[], input: string): string | Error {
		if (args.includes("rev-parse")) return git.head ?? Object.assign(new Error("unborn"), { code: 1 });
		if (args.includes("status")) return unborn ? "? new.txt\0" : status;
		if (args.includes("check-attr")) return input.replaceAll("\0", "\0diff\0unspecified\0");
		if (args.includes("--numstat")) {
			return ["2\t1\tdemo.txt", "1\t1\t", "old.txt", "renamed.txt", "-\t-\timage.bin", ""].join("\0");
		}
		if (args.includes("cat-file")) {
			if (input === `${initial}\0`) return `${initial} commit 100\0`;
			if (input !== `${initial}:demo.txt\0` && input !== `${blob}\0`) return `${input.slice(0, -1)} missing\0`;
			const data = "rate=1\n";
			const header = `${blob} blob ${Buffer.byteLength(data)}\0`;
			return args.includes("--batch-check") ? header : `${header}${data}\0`;
		}
		return new Error(`Unexpected Git command: ${args.join(" ")}`);
	}
	return git;
}

function mockGit(t: TestContext, root: string, reply: (args: string[], input: string) => string | Error) {
	const calls: { args: string[]; input: string }[] = [];
	t.mock.method(childProcess, "execFile", (
		command: string,
		args: string[],
		options: ExecFileOptions,
		done: (error: Error | null, stdout: Buffer) => void,
	) => {
		assert.equal(command, "git");
		assert.equal(options.cwd, root);
		assert.equal(args[0], "--no-optional-locks");
		return {
			stdin: {
				on() {},
				end(bytes?: Buffer) {
					const input = bytes?.toString() ?? "";
					calls.push({ args, input });
					const result = reply(args, input);
					if (result instanceof Error) done(result, Buffer.alloc(0));
					else done(null, Buffer.from(result));
				},
			},
		};
	});
	return calls;
}

test("workspace counts and previews share a commit, not the index or recorded rename blob", async t => {
	const git = fixture(t);
	const files = await readGitChanges(git.root);
	assert.deepEqual(files.map(file => file.path), ["demo.txt", "image.bin", "new.txt", "renamed.txt"]);
	const [demo, binary, added, renamed] = files;
	assert.deepEqual([demo.additions, demo.deletions], [2, 1]);
	assert.equal(binary.kind, "binary");
	assert.equal(renamed.originalPath, "old.txt");
	assert.equal(git.calls.filter(call => call.args.includes("rev-parse")).length, 1);
	const stats = git.calls.find(call => call.args.includes("--numstat"))!;
	assert.equal(stats.args.at(-2), initial);
	assert.ok(files.every(file => file.workspaceHead === initial));

	git.write(demo.path, "rate=9\n");
	const updated = await readGitFileDiff(git.root, workspace, demo);
	assert.ok(updated.kind === "text");
	assert.deepEqual(updated.oldLines, ["rate=1"]);
	assert.deepEqual(updated.newLines, ["rate=9"]);
	const moved = await readGitFileDiff(git.root, workspace, renamed);
	assert.ok(moved.kind === "text");
	assert.deepEqual(moved.oldLines, ["rate=1"]);
	assert.deepEqual(moved.newLines, ["rate=8"]);
	const untracked = await readGitFileDiff(git.root, workspace, added);
	assert.ok(untracked.kind === "text");
	assert.deepEqual(untracked.oldLines, []);
	assert.deepEqual(untracked.newLines, ["new"]);

	git.head = next;
	for (const file of files) {
		const start = git.calls.length;
		assert.deepEqual(await readGitFileDiff(git.root, workspace, file), { kind: "stale" });
		assert.equal(git.calls.length, start + 1);
		assert.ok(git.calls[start].args.includes("rev-parse"));
	}
});

test("a first commit invalidates an unborn workspace list, but a fresh list uses the full new ID", async t => {
	const git = fixture(t, true);
	const [file] = await readGitChanges(git.root);
	assert.equal(file.workspaceHead, null);
	assert.ok(!git.calls.some(call => call.args.includes("--numstat")));
	const diff = await readGitFileDiff(git.root, workspace, file);
	assert.ok(diff.kind === "text");
	assert.deepEqual(diff.newLines, ["new"]);
	git.head = "c".repeat(64);
	assert.deepEqual(await readGitFileDiff(git.root, workspace, file), { kind: "stale" });
	const [fresh] = await readGitChanges(git.root);
	assert.equal(fresh.workspaceHead, git.head);
	assert.equal((await readGitFileDiff(git.root, workspace, fresh)).kind, "text");
});

test("failed and malformed HEAD probes are neither an unborn branch nor a changed commit", async t => {
	const git = fixture(t);
	const [file] = await readGitChanges(git.root);
	const failure = Object.assign(new Error("HEAD read failed"), { code: 128 });
	for (const invalid of [failure, "\n", "deadbeef", "z".repeat(40), "0".repeat(40)]) {
		git.head = invalid;
		await assert.rejects(readGitChanges(git.root));
		assert.deepEqual(await readGitFileDiff(git.root, workspace, file), { kind: "unavailable" });
	}
	git.head = next;
	const controller = new AbortController();
	const pending = readGitFileDiff(git.root, workspace, file, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	git.head = initial;
	assert.equal((await readGitFileDiff(git.root, workspace, file)).kind, "text");
});

test("a missing historical parent remains unavailable without consulting workspace HEAD", async t => {
	const git = fixture(t);
	const [file] = await readGitChanges(git.root);
	git.head = next;
	const start = git.calls.length;
	const commit = { hash: initial, parents: ["f".repeat(40)], subject: "archive", date: "2026-01-01" };
	const diff = await readGitFileDiff(git.root, { kind: "commit", commit }, file);
	assert.deepEqual(diff, { kind: "unavailable" });
	assert.deepEqual(git.calls.slice(start).map(call => call.input), [initial + "\0", commit.parents[0] + "\0"]);
});

/** Exercise the production reader on every navigation, including its cancellation signal. */
async function preview(t: TestContext, locale: string, changeBeforeOpen = false) {
	process.env.LANGUAGE = locale;
	process.env.LC_ALL = locale;
	reloadLanguageSettings();
	const git = fixture(t);
	const files = await readGitChanges(git.root);
	const group = files.filter(file => file.categories.includes("modified") && file.kind === "text");
	assert.deepEqual(group.map(file => file.path), ["demo.txt", "renamed.txt"]);
	if (changeBeforeOpen) git.head = next;
	return { git, ...openPreview(t, git.root, group) };
}

function openPreview(t: TestContext, root: string, group: GitChangeFile[]) {
	const terminal = new MemoryTerminal(104, 18);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
	const paint = (_color: string, text: string) => text;
	const references: string[] = [];
	const reads: Promise<GitFileDiff>[] = [];
	tui.start();
	const close = showGitCodePreview({
		tui, root, source: workspace, group, file: group[0],
		theme: () => ({ fg: paint, bg: paint, getBgAnsi: () => "" }),
		onClose() {},
		onReference: reference => references.push(reference),
		readDiff(...args) {
			const read = readGitFileDiff(...args);
			reads.push(read);
			return read;
		},
	});
	t.after(() => {
		close();
		tui.stop();
	});
	async function render(key?: string) {
		if (key) {
			const before = reads.length;
			terminal.input!(key);
			assert.equal(reads.length, before + 1);
		}
		await reads.at(-1);
		await setImmediate();
		tui.renderNow();
		return tui.getScreenLines().map(line => stripTerminalSequences(line)).join("\n");
	}
	function ctrlClick(label: string) {
		const lines = tui.getScreenLines().map(line => stripTerminalSequences(line));
		const y = lines.findIndex(line => line.includes(label));
		assert.ok(y >= 0, label);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
		const event = `\x1b[<16;${x + 1};${y + 1}`;
		terminal.input!(event + "M");
		terminal.input!(event + "m");
	}
	return { reads, references, render, ctrlClick };
}

/** Only regular worktree files are needed here. No paths or Git objects are created on disk. */
function memoryWorktree(t: TestContext, contents: Record<string, string>) {
	const root = join(tmpdir(), `mpep-virtual-${randomUUID()}`);
	const files = new Map(Object.entries(contents).map(([name, text]) => [join(root, name), Buffer.from(text)]));
	function read(path: string) {
		const data = files.get(path);
		assert.ok(data, path);
		return data;
	}
	const stat = (data: Buffer) => ({
		size: data.length,
		isFile: () => true,
		isDirectory: () => false,
		isSymbolicLink: () => false,
	});
	t.mock.method(fs, "createReadStream", async function* (path: string) { yield read(path); });
	t.mock.method(fs.promises, "realpath", async (path: string) => {
		assert.equal(path, root);
		return root;
	});
	t.mock.method(fs.promises, "lstat", async (path: string) => stat(read(path)));
	t.mock.method(fs.promises, "open", async (path: string) => {
		const data = read(path);
		return {
			async stat() { return stat(data); },
			async read(target: Buffer, offset: number, length: number, position: number) {
				return { bytesRead: data.copy(target, offset, position, position + length) };
			},
			async close() {},
		};
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return root;
}

for (const changed of [false, true]) {
	test(`recreated paths with ${changed ? "edited" : "identical"} bytes keep counts, preview and Ctrl-click aligned`, async t => {
		const original = "first\nmiddle\nlast\n";
		const middle = changed ? "edited" : "middle";
		const current = `first\n${middle}\nlast\n`;
		const root = memoryWorktree(t, {
			"old.txt": current,
			"renamed.txt": original,
			"restored.txt": current,
			"fresh.txt": current,
		});
		const zero = "0".repeat(40);
		// Only the destination owns the rename's hH. A staged deletion, in contrast,
		// contributes a tracked record at the same path as the untracked file.
		const records = [
			`2 R. N... 100644 100644 100644 ${blob} ${blob} R100 renamed.txt\0old.txt`,
			`1 D. N... 100644 000000 000000 ${blob} ${zero} restored.txt`,
			"? old.txt", "? restored.txt", "? fresh.txt", "",
		];
		mockGit(t, root, (args, input) => {
			if (args.includes("rev-parse")) return initial;
			if (args.includes("status")) return records.join("\0");
			if (args.includes("check-attr")) return input.replaceAll("\0", "\0diff\0unspecified\0");
			if (args.includes("--no-index")) {
				assert.equal(input, original);
				assert.equal(args.at(-1), join(root, "restored.txt"));
				return changed ? "1\t1\trestored.txt\0" : "";
			}
			if (args.includes("--numstat")) {
				return ["0\t0\t", "old.txt", "renamed.txt", "0\t3\trestored.txt", ""].join("\0");
			}
			if (args.includes("cat-file")) {
				if (args.includes("blob") && args.at(-1) === blob) return original;
				const object = input.slice(0, -1);
				if (![blob, initial + ":old.txt", initial + ":restored.txt"].includes(object)) return object + " missing\0";
				const header = `${blob} blob ${Buffer.byteLength(original)}\0`;
				return args.includes("--batch-check") ? header : header + original + "\0";
			}
			return new Error(`Unexpected Git command: ${args.join(" ")}`);
		});

		const files = await readGitChanges(root);
		const moved = files.find(file => file.path === "renamed.txt")!;
		assert.deepEqual([moved.originalPath, moved.additions, moved.deletions], ["old.txt", 0, 0]);
		const destination = await readGitFileDiff(root, workspace, moved);
		assert.ok(destination.kind === "text" && destination.rows.every(row => row.kind === "context"));

		const group = files.filter(file => file.categories.includes("untracked"));
		assert.deepEqual(group.map(file => file.path), ["fresh.txt", "old.txt", "restored.txt"]);
		const ui = openPreview(t, root, group);
		const added = {
			counts: [3, 0],
			click: "+ first",
			block: `@@ -0,0 +1,3 @@\n+1 | first\n+2 | ${middle}\n+3 | last`,
		};
		const restored = changed
			? { counts: [1, 1], click: "+ edited", block: "@@ -2,1 +2,1 @@\n-2 | middle\n+2 | edited" }
			: { counts: [0, 0], click: "middle", block: undefined };

		// Click different rows across files: Pi coalesces rapid clicks on the same cell.
		const expected = [{ ...added, click: "+ last" }, added, restored];
		for (const [index, file] of group.entries()) {
			await ui.render(index ? "]" : undefined);
			const diff = await ui.reads.at(-1);
			assert.ok(diff?.kind === "text");
			const { counts, click, block } = expected[index];
			assert.deepEqual([file.additions, file.deletions], counts, file.path);
			assert.deepEqual([
				diff.rows.filter(row => row.kind === "added").length,
				diff.rows.filter(row => row.kind === "removed").length,
			], counts, file.path);
			const before = ui.references.length;
			ui.ctrlClick(click);
			assert.deepEqual(ui.references.slice(before), block ? [`diff "${file.path}"\n${block}`] : []);
		}
	});
}

test("a stale first open shows refresh instructions instead of an empty or failed file", async t => {
	const ui = await preview(t, "zh-CN", true);
	const screen = await ui.render();
	assert.match(screen, /当前提交已变，请刷新后再查看/);
	assert.match(screen, /按两次 Esc .*双击状态栏的 Git 区域/);
	assert.doesNotMatch(screen, /空文件|读取文件失败|rate=/);
	ui.ctrlClick("当前提交已变");
	assert.deepEqual(ui.references, []);
});

test("Ctrl-click uses painted lines, but switching in either direction rechecks the workspace commit", async t => {
	const ui = await preview(t, "en");
	assert.match(await ui.render(), /\+ rate=7/);
	ui.git.head = next;
	ui.git.write("demo.txt", "rate=9\n");
	const before = ui.git.calls.length;
	ui.ctrlClick("+ rate=7");
	assert.equal(ui.git.calls.length, before);
	assert.equal(ui.references.length, 1);
	assert.match(ui.references[0], /rate=7/);
	for (const key of ["]", "["]) {
		const screen = await ui.render(key);
		assert.match(screen, /The current commit has changed/);
		assert.match(screen, /refresh the list, press Esc twice, then double-click/);
		assert.doesNotMatch(screen, /Empty file|Could not read|rate=/);
		ui.ctrlClick("current commit");
		assert.equal(ui.references.length, 1);
	}
});
