import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
	Container,
	Editor,
	getOsc8LinkAtColumn,
	hyperlink,
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { patchSelectionCopy } from "../../mpep/path-links/copy.ts";
import { installEditorPathChips } from "../../mpep/path-links/editor.ts";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "./terminal.ts";

const image = process.platform === "win32" ? "C:\\images\\project\\sample.png" : "/images/project/sample.png";

for (const clipped of [false, true]) {
	test(`plain chip click edits the path with Pi's URL opener installed, clipped=${clipped}`, async t => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		const terminal = new MemoryTerminal(64, 14);
		const opened: string[] = [];
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, true, undefined, {
			openUrl: url => opened.push(url),
			copyOnSelect: false,
			copySelection: async text => { copied.push(text); return true; },
		});
		const interaction = installPathLinkInteraction({
			theme: pathTheme,
			openPath: async target => { opened.push(target); },
		});
		t.after(() => interaction.dispose());
		t.after(installEditorPathChips(pathTheme));
		t.after(patchSelectionCopy());
		assert.ok(interaction.attach(tui));
		const editor = new Editor(tui, editorTheme, { paddingX: 1 });
		const input = "see " + image + " here";
		const lines = clipped ? ["zero", "one", "two", "three", input, "five", "six"] : [input];
		editor.setText(lines.join("\n"));
		const dock = new Container();
		dock.addChild(editor);
		const href = pathToFileURL(image).href;
		tui.setLayoutRoot(new VStack([
			new Text(hyperlink("sample.png", href), 0, 0),
			{ component: dock, basis: 3, shrink: 0 },
		]));
		tui.setFocus(editor);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		const draw = () => {
			tui.renderNow();
			return tui.getScreenLines();
		};
		const row = clipped ? 1 : 2;
		assert.equal(getOsc8LinkAtColumn(draw()[row]!, 7), href);
		terminal.click(2, 0);
		assert.deepEqual(opened, [href], "the same URL outside the editor still opens");
		terminal.drag(6, row, 10);
		assert.ok(await tui.copyActiveSelectionToClipboard());
		assert.deepEqual(copied, [image]);
		assert.deepEqual(opened, [href]);
		draw();
		terminal.click(8, row);
		assert.deepEqual(opened, [href], "a plain editor click must not launch an opener");
		assert.ok(draw().some(line => stripTerminalSequences(line).trim() === input));
		const cursor = editor.getCursor();
		assert.equal(cursor.line, clipped ? 4 : 0);
		// One padding cell plus "see " puts the 'p' in sample.png at cell 8.
		assert.equal(cursor.col, input.indexOf("sample.png") + 3);
		assert.equal(editor.getText(), lines.join("\n"));
		terminal.input!("Z");
		lines[cursor.line] = input.replace("sample.png", "samZple.png");
		assert.equal(editor.getText(), lines.join("\n"), "typing edits the expanded path at the clicked position");
	});
}

const root = process.platform === "win32" ? "D:/项目/" : "/项目/";

// The bar marks the expected insertion point in the original text. Coordinates
// are zero-based terminal cells, including any editor padding.
for (const { name, marked, x, y = 1, width = 80, paddingX = 1, painted } of [
	{ name: "same name in directory", marked: `${root}pic.png/|pic.png`, x: 1 },
	{ name: "second equal label", marked: `${root}pic.png ${root}b/pic.pn|g`, x: 15 },
	{ name: "quoted space", marked: `中 "${root}My Folder/封面| 图.png"`, x: 9 },
	{ name: "second cell of Chinese glyph", marked: `中 "${root}My Folder/封面 |图.png"`, x: 11 },
	{ name: "combining mark", marked: `${root}a|e\u0301图.png`, x: 2 },
	{ name: "after combined glyph", marked: `${root}ae\u0301|图.png`, x: 3 },
	{ name: "opening bracket", marked: `${root}|[ab]图.png`, x: 0, paddingX: 0 },
	{ name: "inside brackets without padding", marked: `${root}[a|b]图.png`, x: 2, paddingX: 0, painted: "[ab]图.png" },
	{ name: "inside brackets with padding", marked: `${root}[a|b]图.png`, x: 3, painted: " [ab]图.png" },
	{ name: "closing bracket", marked: `${root}[ab|]图.png`, x: 4 },
	{ name: "wide glyph after brackets, first cell", marked: `${root}[ab]|图.png`, x: 5 },
	{ name: "wide glyph after brackets, second cell", marked: `${root}[ab]|图.png`, x: 6 },
	{ name: "last cell of bracketed filename", marked: `${root}[ab]图.pn|g`, x: 10 },
	{ name: "wrapped continuation", marked: `${root}abcdefghijx|y图.png`, x: 2, y: 2, width: 12 },
]) {
	test(`editor filename hit: ${name}`, t => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		t.after(installEditorPathChips(pathTheme));
		const terminal = new MemoryTerminal(width, 14);
		const opened: string[] = [];
		const tui = new TuiAltScreen(terminal, true, undefined, {
			openUrl: url => opened.push(url),
			copyOnSelect: false,
			copySelection: async () => true,
		});
		const editor = new Editor(tui, editorTheme, { paddingX });
		const input = marked.replace("|", "");
		editor.setText(input);
		tui.setLayoutRoot(editor);
		tui.setFocus(editor);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.renderNow();
		const row = tui.getScreenLines()[y]!;
		if (painted !== undefined) assert.equal(stripTerminalSequences(row).trimEnd(), painted);
		assert.ok(getOsc8LinkAtColumn(row, x), "click must hit a painted chip");
		terminal.click(x, y);
		assert.deepEqual(opened, []);
		assert.equal(editor.getText(), input);
		assert.deepEqual(editor.getCursor(), { line: 0, col: marked.indexOf("|") });
		tui.renderNow();
		terminal.input!("Z");
		assert.equal(editor.getText(), marked.replace("|", "Z"));
	});
}
