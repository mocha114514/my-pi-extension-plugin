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
		assert.ok(cursor.col >= 4 && cursor.col < 4 + image.length);
		assert.equal(editor.getText(), lines.join("\n"));
		terminal.input!("Z");
		lines[cursor.line] = input.slice(0, cursor.col) + "Z" + input.slice(cursor.col);
		assert.equal(editor.getText(), lines.join("\n"), "typing edits the expanded path at the clicked position");
	});
}
