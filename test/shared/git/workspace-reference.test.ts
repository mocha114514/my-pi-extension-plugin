import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { GitChangeFile } from "../../../mpep/shared/git/changes.ts";
import type { GitFileDiff, GitFileSource } from "../../../mpep/shared/git/file-diff.ts";
import { MemoryTerminal, editorTheme } from "../../path-links/terminal.ts";

const root = join(tmpdir(), `mpep-reference-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = root;
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { CustomEditor, initTheme } = await import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { createFullFileDiff } = await import("../../../mpep/shared/git/file-diff.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");
const { GitCodePreviewPanel } = await import("../../../mpep/statusline/git/code-preview.ts");
const { StylizedDesignEditor } = await import("../../../mpep/terminal-interaction/terminal-editor-enhancer.ts");

const path = "src/中文 目录/示例.txt";
const commit = { hash: "a".repeat(40), date: "2026-04-05", subject: "archive", parents: [] };
const ctrl = 16;
interface Point { x: number; y: number }
interface Read extends PromiseWithResolvers<GitFileDiff> {
	file: GitChangeFile;
	source: GitFileSource;
	signal: AbortSignal;
}

/** A mounted, focused Pi editor under both production overlays. Only Git and the device are fake. */
async function browser(t: TestContext, name = path, EditorClass = CustomEditor) {
	const terminal = new MemoryTerminal(90, 20);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
	const editor = new EditorClass(tui, editorTheme, { matches: () => false } as unknown as KeybindingsManager);
	const dock = new Container();
	dock.addChild(editor);
	tui.addChild(dock);
	tui.setFocus(editor);
	const submit = t.mock.fn();
	editor.onSubmit = submit;
	tui.start();
	const reads: Read[] = [];
	const onClose = t.mock.fn();
	const paint = (_color: string, text: string) => text;
	const theme = { fg: paint, bg: paint, getBgAnsi: () => "" };
	const files: GitChangeFile[] = [name, "second.txt"].map(path => ({
		path, categories: ["modified"], additions: 1, deletions: 1, deleted: false, kind: "text",
	}));
	let close: (() => void) | undefined;
	t.after(() => {
		close?.();
		tui.stop();
	});
	async function open(history = false) {
		close = showGitPreview({
			tui, root, theme: () => theme, onClose,
			readers: {
				workspace: async () => files,
				history: async () => ({ commits: [commit], hasMore: false }),
				commit: async () => files,
				diff: (_root, source, file, signal) => {
					assert.ok(signal);
					const pending = Promise.withResolvers<GitFileDiff>();
					reads.push({ ...pending, source, file, signal });
					return pending.promise;
				},
			},
		});
		await setImmediate();
		if (history) {
			key("/", "archive", "\r");
			await setImmediate();
		}
		click(point("Modified files"));
		click(point(name));
		await setImmediate();
		assert.equal(reads.at(-1)?.source.kind, history ? "commit" : "workspace");
	}
	function key(...keys: string[]) {
		for (const data of keys) terminal.input!(data);
	}
	function point(label: string): Point {
		tui.renderNow();
		const lines = tui.getScreenLines().map(line => stripTerminalSequences(line));
		const y = lines.findIndex(line => line.includes(label));
		assert.ok(y >= 0, `Missing ${label}:\n${lines.join("\n")}`);
		return { x: visibleWidth(lines[y].slice(0, lines[y].indexOf(label))), y };
	}
	function mouse({ x, y }: Point, button: number, release = false) {
		key(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
	}
	function click(at: Point, button = 0) {
		mouse(at, button);
		mouse(at, button, true);
	}
	async function show(diff: GitFileDiff) {
		reads.at(-1)!.resolve(diff);
		await setImmediate();
		tui.renderNow();
	}
	return { tui, editor, dock, submit, onClose, reads, open, show, point, mouse, click, key };
}

test("Ctrl-click appends one whole replacement to the live draft without interpreting paste markers", async t => {
	const ui = await browser(t);
	const paste = "原始粘贴\n".repeat(14);
	ui.key("起草 ", `\x1b[200~${paste}\x1b[201~`, " 后文  ", "\x1b[H");
	const raw = ui.editor.getText();
	const expanded = ui.editor.getExpandedText();
	assert.match(raw, /\[paste #1 /);
	assert.equal(expanded, `起草 ${paste} 后文  `);
	assert.equal(ui.editor.getCursor().col, 0);
	await ui.open();
	await ui.show(createFullFileDiff("head\nold A\nold B\nmid\nother", "head\nnew [paste #1]\nmid\nunrelated"));
	const panel = ui.tui.getFocusedComponent();
	assert.ok(panel instanceof GitCodePreviewPanel);
	const events = t.mock.method(panel, "handleMouse");
	ui.click(ui.point("new [paste"), ctrl);
	assert.deepEqual(events.mock.calls.map(({ arguments: [event] }) => [event.type, event.button, event.ctrl]), [
		["press", "left", true], ["release", "left", true], ["click", "left", true],
	]);
	assert.equal(ui.submit.mock.callCount(), 0);
	assert.equal(ui.reads.length, 1);
	assert.equal(ui.tui.hasOverlay(), false);
	assert.equal(ui.tui.getFocusedComponent(), ui.editor);
	assert.equal(ui.onClose.mock.callCount(), 1);
	const reference = ui.editor.getText().slice(raw.length);
	assert.ok(reference.startsWith("\n\n"));
	assert.ok(reference.includes(path));
	assert.match(reference, /@@ -2,2 \+2,1 @@/);
	assert.match(reference, /old A.*\n.*old B.*\n.*new /);
	assert.doesNotMatch(reference, /\[paste #|other|unrelated|head|mid/);
	assert.equal(JSON.parse(reference.split("+2 | ")[1]), "new [paste #1]");
	assert.equal(ui.editor.getText(), raw + reference);
	assert.equal(ui.editor.getExpandedText(), expanded + reference);
	ui.key("\x1f");
	assert.equal(ui.editor.getText(), raw);
	assert.equal(ui.editor.getExpandedText(), expanded);
});

test("pure additions keep the path and raw text safe alongside a selected multi-line draft", async t => {
	const name = "文件 [paste #1 +15 lines].txt";
	const ui = await browser(t, name, StylizedDesignEditor);
	const content = "first\n".repeat(14);
	ui.key("\x1b[200~" + content + "\x1b[201~", "\x1b[200~second\nthird\x1b[201~", "\x01");
	const raw = ui.editor.getText();
	const expanded = ui.editor.getExpandedText();
	assert.equal(expanded, content + "second\nthird");
	await ui.open();
	const code = "\t[paste #1 +15 lines] [paste #2 1234 chars] \x1b[201~\rEND";
	await ui.show(createFullFileDiff("one\ntwo", "one\n" + code + "\ntwo"));
	ui.click(ui.point("+ "), ctrl);
	const suffix = ui.editor.getText().slice(raw.length);
	assert.equal(ui.editor.getExpandedText(), expanded + suffix);
	assert.doesNotMatch(suffix, /\[paste #|[\t\r\x1b]/);
	const [header, range, row] = suffix.slice(2).split("\n");
	assert.equal(JSON.parse(header.slice(5)), name);
	assert.equal(range, "@@ -1,0 +2,1 @@");
	assert.equal(JSON.parse(row.slice(5)), code);
	ui.key("续");
	assert.equal(ui.editor.getText(), raw + suffix + "续");
	assert.equal(ui.submit.mock.callCount(), 0);
});

test("a long deletion keeps the clicked neighborhood, original numbers and both omission counts", async t => {
	const ui = await browser(t);
	const lines = Array.from({ length: 61 }, (_, i) => "delete-" + i);
	await ui.open();
	await ui.show(createFullFileDiff(lines.join("\n"), ""));
	ui.key("\x1b[6~", "\x1b[6~");
	ui.click(ui.point("delete-30"), ctrl);
	const result = ui.editor.getText();
	assert.ok(result.startsWith(`diff "${path}"\n@@ -1,61 +0,0 @@\n… × 20 …\n`));
	assert.match(result, /-31 \| delete-30/);
	assert.ok(result.endsWith("-41 | delete-40\n… × 20 …"));
	assert.equal(result.split("\n").length, 25);
	assert.equal(ui.submit.mock.callCount(), 0);
});

test("horizontal scrolling keeps a short source intact and centers a bounded excerpt on a long line", async t => {
	const ui = await browser(t);
	await ui.open();
	const prefix = "字".repeat(208);
	const long = prefix + "needle" + "z".repeat(20_000);
	const normal = "original " + "j".repeat(120);
	await ui.show(createFullFileDiff(normal, long));
	for (let i = 0; i < 100; i++) ui.key("\x1b[C");
	ui.click(ui.point("needle"), ctrl);
	const result = ui.editor.getText();
	assert.ok(result.includes("-1 | " + normal));
	assert.match(result, /\+1 \| … 字+needlez+ …$/);
	assert.ok(result.length < 600);
	assert.equal(ui.reads.length, 1);
});

test("plain clicks, context, extra modifiers, ruler and drags never append; history stays read-only", async t => {
	const ui = await browser(t);
	ui.key("draft");
	const diff = createFullFileDiff("first\nold\ntail", "first\nnew\ntail");
	await ui.open();
	await ui.show(diff);
	const changed = ui.point("- old");
	ui.click(changed);
	ui.click(ui.point("first"), ctrl);
	ui.click(changed, ctrl | 4);
	ui.click(ui.point("+ new"), ctrl | 8);
	ui.mouse(changed, ctrl);
	ui.mouse({ ...changed, x: changed.x + 3 }, ctrl | 32);
	ui.mouse(changed, ctrl, true);
	ui.click(ui.point("▐"), ctrl);
	assert.equal(ui.editor.getText(), "draft");
	assert.ok(ui.tui.hasOverlay());
	ui.key("\x1b", "\x1b");
	await ui.open(true);
	await ui.show(diff);
	ui.click(ui.point("- old"), ctrl);
	assert.equal(ui.editor.getText(), "draft");
	assert.ok(ui.tui.getFocusedComponent() instanceof GitCodePreviewPanel);
	assert.equal(ui.submit.mock.callCount(), 0);
});

test("switching cancels an old press and ignores both pending and loaded but unpainted files", async t => {
	const ui = await browser(t);
	await ui.open();
	const first = createFullFileDiff("", "previous");
	const next = createFullFileDiff("", "current");
	await ui.show(first);
	const old = ui.point("previous");
	ui.mouse(old, ctrl);
	ui.key("]");
	await ui.show(next);
	ui.mouse(old, ctrl, true);
	assert.ok(ui.tui.hasOverlay());
	ui.key("[");
	ui.click({ ...old, x: old.x + 1 }, ctrl);
	ui.key("]");
	assert.ok(ui.reads[2].signal.aborted);
	ui.reads[3].resolve(next);
	await Promise.resolve();
	ui.click({ ...old, x: old.x + 2 }, ctrl);
	assert.equal(ui.editor.getText(), "");
	ui.reads[2].resolve(first);
	await setImmediate();
	ui.editor.insertTextAtCursor("live edit");
	ui.click(ui.point("current"), ctrl);
	assert.equal(ui.editor.getText(), 'live edit\n\ndiff "second.txt"\n@@ -0,0 +1,1 @@\n+1 | current');
	assert.equal(ui.reads.length, 4);
	assert.equal(ui.tui.getFocusedComponent(), ui.editor);
	assert.equal(ui.submit.mock.callCount(), 0);
});

test("an unmounted editor cannot receive a reference or dismiss the preview", async t => {
	const ui = await browser(t);
	ui.key("original");
	await ui.open();
	await ui.show(createFullFileDiff("gone", ""));
	ui.dock.removeChild(ui.editor);
	ui.click(ui.point("- gone"), ctrl);
	assert.equal(ui.editor.getText(), "original");
	assert.ok(ui.tui.hasOverlay());
	assert.equal(ui.onClose.mock.callCount(), 0);
});
