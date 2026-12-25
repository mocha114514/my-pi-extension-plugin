import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { GitChangeFile } from "../../../mpep/shared/git/changes.ts";
import type { GitFileDiff, GitFileSource } from "../../../mpep/shared/git/file-diff.ts";
import type { GitCommit } from "../../../mpep/shared/git/history.ts";
import { MemoryTerminal } from "../../path-links/terminal.ts";

// Keep Pi and the locale resolver away from the installed user's settings.
const root = join(tmpdir(), `mpep-review-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = root;
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { initTheme } = await import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { createFullFileDiff } = await import("../../../mpep/shared/git/file-diff.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");

function file(path: string, ...categories: GitChangeFile["categories"]): GitChangeFile {
	return { path, categories, additions: 1, deletions: 1, kind: "text", deleted: false };
}

const commit: GitCommit = { hash: "a".repeat(40), date: "2026-01-02", subject: "target", parents: [] };
const other = { ...commit, hash: "b".repeat(40), subject: "neighbor" };

interface Read {
	file: GitChangeFile;
	source: GitFileSource;
	signal: AbortSignal;
	resolve: (data: GitFileDiff) => void;
	reject: (reason: Error) => void;
}

/** Only the terminal and Git are synthetic. Pi owns focus, mouse hit testing and composition. */
async function browser(t: TestContext, workspace: GitChangeFile[], history?: GitChangeFile[]) {
	const terminal = new MemoryTerminal(88, 16);
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false, mouse: true });
	const renders = t.mock.method(tui, "requestRender");
	const reads: Read[] = [];
	const opened: GitCommit[] = [];
	const onClose = t.mock.fn();
	let listSignal: AbortSignal | undefined;
	const colors = new Set<string>();
	const paint = (color: string, text: string) => {
		colors.add(color);
		return text;
	};
	const theme = { fg: paint, bg: paint, getBgAnsi: () => "" };
	tui.start();
	const close = showGitPreview({
		tui, root, onClose, theme: () => theme,
		readers: {
			workspace: async (_root, signal) => {
				listSignal = signal;
				return workspace;
			},
			history: async () => ({ commits: history ? [other, commit] : [], hasMore: false }),
			commit: async (_root, item) => {
				opened.push(item);
				return history ?? [];
			},
			// Deliberately ignore aborts: the overlay must also reject late results itself.
			diff: (_root, source, file, signal) => new Promise((resolve, reject) => {
				assert.ok(signal);
				reads.push({ source, file, signal, resolve, reject });
			}),
		},
	});
	t.after(() => {
		close();
		tui.stop();
	});
	await setImmediate();

	function screen() {
		tui.renderNow();
		return tui.getScreenLines().map(line => stripTerminalSequences(line));
	}
	function locate(label: string, last = false) {
		const lines = screen();
		const matches = (line: string) => line.includes(label);
		const y = last ? lines.findLastIndex(matches) : lines.findIndex(matches);
		assert.ok(y >= 0, `Missing ${label}:\n${lines.join("\n")}`);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
		return { x, y };
	}
	function click(label: string, last = false) {
		const { x, y } = locate(label, last);
		terminal.click(x, y);
	}
	function key(data: string) { terminal.input!(data); }
	return {
		terminal, tui, reads, opened, colors, onClose, close, screen, locate, click, key,
		listSignal: listSignal!, renders: () => renders.mock.callCount(),
	};
}

const lines = Array.from({ length: 60 }, (_, i) => `row${i} ${"x".repeat(100)}`);
const original = lines.join("\n");

test("continuous review positions the first edit once and keeps the ruler, scrolling and narrow title", async t => {
	const ui = await browser(t, [file("a.txt", "modified"), file("b.txt", "modified")]);
	ui.click("Modified files");
	assert.equal(ui.reads.length, 0);
	ui.click("a.txt");
	const after = lines.with(22, "replacement").with(45, "later");
	ui.reads[0].resolve(createFullFileDiff(original, after.join("\n")));
	await setImmediate();
	const title = ui.locate("a.txt 1/2");
	const screen = ui.screen();
	assert.match(screen[title.y + 1], /row19 /);
	assert.match(screen[title.y + 4], /- row22 /);
	assert.match(screen[title.y + 5], /\+ replacement/);
	for (const color of ["toolDiffAdded", "toolDiffRemoved", "toolSuccessBg", "toolErrorBg", "selectedBg"]) {
		assert.ok(ui.colors.has(color), color);
	}

	ui.key("\x1b[H");
	ui.tui.getFocusedComponent()!.invalidate();
	assert.match(ui.screen()[title.y + 1], /row0 /);
	const ruler = ui.locate("▐");
	ui.terminal.click(ruler.x, ruler.y);
	assert.match(ui.screen().join("\n"), /- row22 /);
	ui.key("\x1b[H");
	ui.key(`\x1b[<65;${title.x + 1};${title.y + 2}M`);
	assert.match(ui.screen()[title.y + 1], /row1 /);
	ui.key("\x1b[C");
	assert.doesNotMatch(ui.screen()[title.y + 1], /row1 /);
	ui.key("]");
	assert.doesNotMatch(ui.screen().join("\n"), /▐|▌|replacement/);
	ui.reads[1].resolve(createFullFileDiff(original, original));
	await setImmediate();
	assert.match(ui.screen()[title.y + 1], /row0 /);
	ui.terminal.columns = 36;
	const narrow = ui.screen();
	assert.match(narrow[title.y], /b\.txt/);
	assert.doesNotMatch(narrow[title.y], /2\/2/);
	assert.match(narrow[title.y + 1], /row0 x+ +│││/);
	assert.ok(narrow.every(line => visibleWidth(line) <= ui.terminal.columns));
	ui.click("×");
	ui.locate("Modified files");
});

test("workspace review stays in the clicked category, not wrapped rows or another copy of a path", async t => {
	const shared = file("same.txt", "modified", "added");
	const long = file("b".repeat(90) + "-tail.txt", "added");
	const ui = await browser(t, [file("a.txt", "modified"), long, shared, file("z.txt", "deleted")]);
	ui.click("Modified files");
	ui.click("Added files");
	const list = ui.tui.getFocusedComponent();
	const before = ui.screen();
	ui.click("same.txt", true);
	const code = ui.tui.getFocusedComponent();
	assert.notEqual(code, list);
	ui.locate("same.txt 2/2");
	ui.key("]");
	ui.key("[");
	ui.key("[");
	assert.deepEqual(ui.reads.map(read => read.file), [shared, long]);
	assert.ok(ui.reads.every(read => read.source.kind === "workspace"));
	assert.equal(ui.tui.getFocusedComponent(), code);
	ui.key("\x1b");
	assert.equal(ui.tui.getFocusedComponent(), list);
	assert.deepEqual(ui.screen(), before);
	ui.click("-tail.txt");
	ui.key("]");
	ui.key("]");
	assert.deepEqual(ui.reads.slice(2).map(read => read.file), [long, shared]);
	ui.key("\x1b");
	ui.click("same.txt");
	ui.key("[");
	assert.equal(ui.reads.at(-1)?.file.path, "a.txt");
});

test("commit review follows display order across folds and reveals only the destination on return", async t => {
	const removed = file("a.txt", "deleted");
	const added = file("b.txt", "added");
	const modified = file("z.txt", "modified");
	const ui = await browser(t, [file("work.txt", "modified")], [removed, added, modified]);
	ui.click("target");
	ui.click("target");
	await setImmediate();
	ui.click("Modified files");
	ui.click("z.txt");
	ui.key("[");
	ui.key("]");
	ui.locate("aaaaaaaa · b.txt 2/3");
	ui.key("]");
	ui.key("]");
	assert.deepEqual(ui.reads.map(read => read.file), [modified, added, removed]);
	assert.ok(ui.reads.every(read => read.source.kind === "commit" && read.source.commit === commit));
	assert.deepEqual(ui.opened, [commit]);
	ui.key("\x1b");
	ui.locate("a.txt");
	ui.locate("z.txt");
	assert.doesNotMatch(ui.screen().join("\n"), /b\.txt/);
	ui.click("a.txt");
	ui.key("[");
	assert.equal(ui.reads.at(-1)?.file, added);
});

test("Esc restores the same scrolled list and moves just enough for an off-screen selection", async t => {
	const files = Array.from({ length: 22 }, (_, i) => file(`item${i}.txt`, "modified"));
	files[20].path += "w".repeat(85) + "-end";
	const ui = await browser(t, files);
	ui.click("Modified files");
	ui.key("\x1b[6~");
	const scrolled = ui.screen();
	ui.click("item9.txt");
	ui.key("]");
	ui.key("\x1b");
	assert.deepEqual(ui.screen(), scrolled);
	ui.click("item10.txt");
	for (let i = 0; i < 10; i++) ui.key("]");
	ui.key("\x1b");
	assert.equal(ui.locate("-end").y, ui.locate("╰").y - 1);
	ui.click("item20.txt");
	for (let i = 0; i < 12; i++) ui.key("[");
	ui.key("\x1b");
	assert.equal(ui.locate("item8.txt").y, ui.locate("╭").y + 1);
});

test("a short viewport keeps an insertion visible and a failed read does not trap the reviewer", async t => {
	const ui = await browser(t, [file("one.txt", "modified"), file("two.txt", "modified")]);
	ui.click("Modified files");
	ui.click("one.txt");
	ui.reads[0].reject(new Error("synthetic failure"));
	await setImmediate();
	ui.locate("one.txt 1/2");
	ui.key("]");
	ui.terminal.rows = 6;
	const inserted = lines.toSpliced(33, 0, "insertion");
	ui.reads[1].resolve(createFullFileDiff(original, inserted.join("\n")));
	await setImmediate();
	const title = ui.locate("two.txt 2/2");
	const screen = ui.screen();
	assert.match(screen[title.y + 1], /row32 /);
	assert.match(screen[title.y + 2], /\+ insertion/);
	ui.key("[");
	ui.reads[2].resolve({ kind: "binary" });
	await setImmediate();
	assert.doesNotMatch(ui.screen().join("\n"), /insertion|▌|▐/);
});

test("late success, failure and close cannot repaint a reused or dismissed overlay", async t => {
	const ui = await browser(t, [file("one.txt", "modified"), file("two.txt", "modified")]);
	ui.click("Modified files");
	ui.click("one.txt");
	ui.key("]");
	ui.key("[");
	assert.deepEqual(ui.reads.map(read => read.signal.aborted), [true, true, false]);
	ui.reads[2].resolve(createFullFileDiff("", "fresh"));
	await setImmediate();
	ui.locate("fresh");
	const paints = ui.renders();
	ui.reads[0].resolve(createFullFileDiff("", "stale"));
	ui.reads[1].reject(new Error("late failure"));
	await setImmediate();
	assert.equal(ui.renders(), paints);
	ui.locate("fresh");
	ui.key("]");
	ui.key("\x1b");
	assert.ok(ui.reads[3].signal.aborted);
	assert.equal(ui.listSignal.aborted, false);
	ui.click("two.txt");
	await setImmediate();
	ui.close();
	ui.close();
	assert.ok(ui.reads[4].signal.aborted && ui.listSignal.aborted);
	assert.equal(ui.tui.hasOverlay(), false);
	assert.equal(ui.onClose.mock.callCount(), 1);
	const closed = ui.renders();
	ui.reads[3].resolve({ kind: "binary" });
	ui.reads[4].reject(new Error("after close"));
	await setImmediate();
	assert.equal(ui.renders(), closed);
});
