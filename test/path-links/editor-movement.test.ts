import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { installEditorPathChips } from "../../mpep/path-links/editor.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "./terminal.ts";

const image = process.platform === "win32" ? "C:\\images\\project\\sample.png" : "/images/project/sample.png";
const up = "\x1b[A";
const down = "\x1b[B";
const left = "\x1b[D";
const right = "\x1b[C";

function fixture(t: TestContext, input: string, { width = 64, hyperlinks = true, main = true } = {}) {
	setCapabilities({ images: null, trueColor: true, hyperlinks });
	t.after(resetCapabilitiesCache);
	t.after(installEditorPathChips(pathTheme));
	const terminal = new MemoryTerminal(width, 24);
	const tui = new TuiAltScreen(terminal, true, undefined, {
		copyOnSelect: false,
		copySelection: async () => true,
	});
	const editor = main
		? new CustomEditor(tui, editorTheme, getKeybindings() as KeybindingsManager, { embedWorkingStatus: true })
		: new Editor(tui, editorTheme);
	editor.setText(input);
	tui.setLayoutRoot(editor);
	tui.setFocus(editor);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	tui.renderNow();
	const row = (index: number) => stripTerminalSequences(tui.getScreenLines()[index + 1]!).trimEnd();
	const press = (key: string) => {
		terminal.input!(key);
		tui.renderNow();
		return editor.getCursor();
	};
	return { editor, press, row };
}

for (const picture of [false, true]) {
	test(`editor-movement: a four-cell column survives both directions, unrelated chip=${picture}`, t => {
		const { press, row } = fixture(t, (picture ? image + "\n" : "") + "abcdef\n中文");
		const first = picture ? 1 : 0;
		if (picture) assert.equal(row(0), "sample.png");
		assert.deepEqual(press(up), { line: first, col: 4 });
		assert.deepEqual(press(down), { line: first + 1, col: 2 });
		// Right at the buffer end records a preferred column without moving.
		press(right);
		assert.deepEqual(press(up), { line: first, col: 4 });
	});
}

test("editor-movement: entering the only chip and folding it again preserves the desired cell", t => {
	const { press, row } = fixture(t, `abcdef\n${image}\n中文`);
	assert.equal(row(1), "sample.png");
	assert.equal(press(up).line, 1);
	assert.equal(row(1), image);
	assert.deepEqual(press(up), { line: 0, col: 4 });
	assert.equal(row(1), "sample.png");
	assert.equal(press(down).line, 1);
	assert.deepEqual(press(down), { line: 2, col: 2 });
	assert.equal(row(1), "sample.png");
});

test("editor-movement: short rows retain the goal until a horizontal move, even without hyperlinks", t => {
	const { press } = fixture(t, "abcdef\nx\n中文", { hyperlinks: false });
	press(right);
	assert.deepEqual(press(up), { line: 1, col: 1 });
	assert.deepEqual(press(up), { line: 0, col: 4 });
	assert.deepEqual(press(down), { line: 1, col: 1 });
	assert.deepEqual(press(left), { line: 1, col: 0 });
	assert.deepEqual(press(down), { line: 2, col: 0 });
});

test("editor-movement: a cell inside a wide glyph snaps left without splitting the next combined glyph", t => {
	const { press } = fixture(t, "e\u0301b\n中z\na");
	assert.deepEqual(press(up), { line: 1, col: 0 });
	assert.deepEqual(press(up), { line: 0, col: 2 });
	assert.deepEqual(press(down), { line: 1, col: 0 });
	assert.deepEqual(press(down), { line: 2, col: 1 });
});

test("editor-movement: the column is relative to Pi's existing soft wrap", t => {
	const { press, row } = fixture(t, "abcdef中文", { width: 7 });
	assert.deepEqual([row(0), row(1)], ["abcdef", "中文"]);
	assert.deepEqual(press(up), { line: 0, col: 4 });
	assert.deepEqual(press(down), { line: 0, col: 8 });
});

test("editor-movement: a wrapped paste remains atomic in both directions", t => {
	const { editor, press, row } = fixture(t, "abcdef\n", { width: 12 });
	const payload = "x".repeat(1001);
	press(`\x1b[200~${payload}\x1b[201~`);
	press("\x1b[200~\n中文\x1b[201~");
	assert.match(row(1), /^\[paste/);
	assert.deepEqual(press(up), { line: 1, col: 0 });
	assert.deepEqual(press(up), { line: 0, col: 4 });
	assert.deepEqual(press(down), { line: 1, col: 0 });
	assert.deepEqual(press(down), { line: 2, col: 2 });
	assert.equal(editor.getExpandedText(), `abcdef\n${payload}\n中文`);
});

test("editor-movement: Pi retains viewport paging and history at the first and last rows", t => {
	const { editor, press } = fixture(t, "top\ndraft");
	assert.deepEqual(press("\x1b[5~"), { line: 1, col: 5 }, "PageUp belongs to the fullscreen viewport");
	editor.setText("draft");
	editor.addToHistory("previous");
	assert.deepEqual(press(up), { line: 0, col: 0 });
	press(up);
	assert.equal(editor.getText(), "previous");
	press(down);
	assert.equal(editor.getText(), "draft");
});

test("editor-movement: plain embedded editors keep Pi's unprojected navigation", t => {
	const { press } = fixture(t, "abcdef\n中文", { main: false });
	assert.deepEqual(press(up), { line: 0, col: 2 });
});
