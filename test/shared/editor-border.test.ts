import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container,
	getKeybindings,
	ScrollView,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
	visibleWidth,
	VStack,
} from "@earendil-works/pi-tui";
import { editorTheme, MemoryTerminal } from "../path-links/terminal.ts";
import { transcriptFixture } from "./transcript-fixture.ts";

const { createEditorBorder } = await import("../../mpep/shared/editor/border.ts");
const { StylizedDesignEditor } = await import("../../mpep/terminal-interaction/terminal-editor-enhancer.ts");

function gestureFixture(t: TestContext, direct = false) {
	const terminal = new MemoryTerminal(48, 14);
	const copies: string[] = [];
	const clicks: string[] = [];
	const tui = new TuiAltScreen(terminal, true, undefined, {
		copyOnSelect: true,
		copySelection: async text => { copies.push(text); return true; },
	});
	const editor = new StylizedDesignEditor(tui, editorTheme, getKeybindings() as AppKeys, { paddingX: 1 }, {
		copyText: async text => { copies.push(text); },
	});
	const dock = new Container();
	dock.addChild(editor);
	tui.addChild(dock);
	const chat = new ScrollView(new Text(Array<string>(24).fill("answer").join("\n"), 0, 0), { primary: true });
	tui.setLayoutRoot(new VStack([{ component: chat, basis: 0, grow: 1 }, direct ? editor : dock]));
	tui.setFocus(editor);
	const borders = (["right", "bottom-right"] as const).map(position => createEditorBorder(tui, {
		position,
		label: () => position === "right" ? "list" : "more",
		onClick: () => clicks.push(position),
	}));
	t.after(() => {
		for (const border of borders) border.dispose();
		editor.dispose();
		tui.stop({ preserveScreen: true });
	});
	for (const border of borders) assert.ok(border.sync());
	tui.start();
	editor.setText("abcdef");
	tui.renderNow();
	const rows = tui.getScreenLines().map(stripTerminalSequences);
	const body = rows.findIndex(line => line.trim() === "abcdef");
	assert.ok(body > 1);
	const button = (bottom: boolean) => {
		const y = body + (bottom ? 1 : -1);
		const x = rows[y]!.indexOf(bottom ? "more" : "list");
		assert.ok(x > 0);
		return { x, y };
	};
	const mouse = (code: number, x: number, y: number, release = false) => {
		terminal.input!(`\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`);
	};
	return { tui, terminal, editor, top: borders[0]!, body, button, mouse, copies, clicks };
}

for (const direct of [false, true]) {
	test(`a clipped top button cannot intercept editor text (${direct ? "editor leaf" : "container leaf"})`, t => {
		const { tui, terminal, editor, top, mouse, clicks, copies } = gestureFixture(t, direct);
		const draft = ["first", "A".repeat(terminal.columns - 2), "third", "last"].join("\n");
		editor.setText(draft);
		const draw = (height: number, offset: number) => {
			terminal.rows = height;
			tui.renderNow();
			const box = Reflect.get(tui, "currentLayout").root.children.at(-1);
			assert.equal(box.lineOffset, offset);
			return tui.getScreenLines().map(stripTerminalSequences);
		};
		const full = draw(14, 0);
		const y = full.findIndex(line => line.includes("list"));
		assert.ok(y > 0);
		const x = full[y]!.indexOf("list");
		assert.equal(top.getAnchor()?.row, y);
		terminal.click(x, y);
		assert.deepEqual(clicks, ["right"]);

		// The cursor on the last line forces Pi to paint source row 2 at
		// local y=0. Both cells must reach the editor with exactly one offset.
		const clipped = draw(3, 2);
		assert.equal(top.getAnchor(), undefined);
		assert.equal(clipped[0]!.slice(x - 1, x + 1), "AA");
		terminal.click(x - 1, 0);
		assert.deepEqual(editor.getCursor(), { line: 1, col: x - 2 });
		tui.resetTextSelection();
		mouse(0, x, 0);
		const captured = !!Reflect.get(tui, "mouseCapture");
		mouse(0, x, 0, true);
		assert.deepEqual({ captured, clicks, cursor: editor.getCursor() }, {
			captured: false, clicks: ["right"], cursor: { line: 1, col: x - 1 },
		});

		const restored = draw(14, 0);
		assert.equal(top.getAnchor()?.row, y);
		assert.equal(restored[y]!.slice(x, x + 4), "list");
		terminal.click(x, y);
		assert.deepEqual(clicks, ["right", "right"]);
		assert.equal(editor.getText(), draft);
		assert.deepEqual(copies, []);
	});
}

for (const bottom of [false, true]) {
	const side = bottom ? "bottom" : "top";
	for (const hit of [false, true]) {
		test(`editor selection ends on the ${side} ${hit ? "button" : "adjacent space"}`, t => {
			const { tui, body, button, mouse, copies, clicks } = gestureFixture(t);
			const { x, y } = button(bottom);
			const end = hit ? x : x - 1;
			const text = bottom ? "cdef" : "abcd";
			mouse(0, bottom ? 3 : 4, body);
			mouse(32, bottom ? 4 : 3, body);
			tui.renderNow();
			mouse(32, end, y);
			const dragged = Reflect.get(tui, "getActiveSelectionText").call(tui);
			assert.deepEqual(copies, []);
			mouse(0, end, y, true);
			tui.renderNow();
			assert.deepEqual({
				pressed: Reflect.get(tui, "selectionPressActive"),
				dragged,
				selected: Reflect.get(tui, "getActiveSelectionText").call(tui),
				copies,
				clicks,
			}, { pressed: false, dragged: text, selected: text, copies: [text], clicks: [] });
		});
	}

	test(`${side} button owns a drag out and back, then accepts the next click`, t => {
		const { terminal, tui, body, button, mouse, copies, clicks } = gestureFixture(t);
		const { x, y } = button(bottom);
		mouse(0, x, y);
		mouse(32, 2, body);
		mouse(32, x, y);
		mouse(0, x, y, true);
		assert.equal(tui.hasActiveSelection(), false);
		assert.deepEqual(copies, []);
		assert.deepEqual(clicks, []);
		const position = bottom ? "bottom-right" : "right";
		terminal.click(x, y);
		assert.deepEqual(clicks, [position]);
		mouse(16, x, y); // Ctrl-left
		mouse(16, x, y, true);
		assert.deepEqual(clicks, [position, position]);
		assert.deepEqual(copies, []);
	});
}

test("a transcript selection released on a border button copies only transcript text", t => {
	const { tui, body, button, mouse, clicks, copies } = gestureFixture(t);
	const { x, y } = button(false);
	mouse(0, 1, body - 3);
	mouse(32, 3, body - 2);
	mouse(32, x, y);
	mouse(0, x, y, true);
	assert.equal(Reflect.get(tui, "selectionPressActive"), false);
	assert.equal(Reflect.get(tui, "selectionAutoScrollTimer"), undefined);
	assert.equal(Reflect.get(tui, "getActiveSelectionText").call(tui), "nswer\nanswer");
	assert.deepEqual(copies, ["nswer\nanswer"]);
	assert.deepEqual(clicks, []);
});

test("embedded status yields to the scroll hint without moving or retaining invisible click targets", t => {
	const { tui } = transcriptFixture(true);
	const clicks: string[] = [];
	const idle = createEditorBorder(tui, { position: "idle-left", label: () => "cooking" });
	const labels = ["ask", "list"].map(label => createEditorBorder(tui, {
		position: "right",
		label: () => label,
		onClick: () => clicks.push(label),
	}));
	t.after(() => {
		for (const border of [idle, ...labels]) border.dispose();
		tui.stop({ preserveScreen: true });
	});
	for (const border of [idle, ...labels]) assert.ok(border.sync());
	const editor = idle.getEditor();
	assert.ok(editor);
	// A 14-row terminal shows five input lines. Both labels leave just 13 cells.
	editor.setText("1\n2\n3\n4\n5\n6");
	const top = (width: number) => stripTerminalSequences(editor.render(width)[0]!);
	const click = (x: number) => editor.handleMouse({
		type: "click", button: "left", x, y: 0, screenX: x, screenY: 0,
		width: 28, height: 7, shift: false, alt: false, ctrl: false,
	});
	const narrow = top(28);
	assert.equal(visibleWidth(narrow), 28);
	assert.match(narrow, /↑ 1 more.* ask ── list ──$/);
	click(narrow.indexOf("ask"));
	click(narrow.indexOf("ask") + 3);
	click(narrow.indexOf("list") + 3);
	assert.deepEqual(clicks, ["ask", "list"]);
	assert.match(top(72), /cooking.*↑ 1 more.* ask ── list ──$/);

	const working = { renderInBorder: () => "working", renderSpinnerInBorder: () => "*" };
	Reflect.set(editor, "workingStatusIndicator", working);
	assert.match(top(28), /↑ 1 more/);
	click(narrow.indexOf("ask"));
	assert.deepEqual(clicks, ["ask", "list"], "the old ask hit box was removed");
	assert.match(top(18), /↑ 1 more/);
	assert.match(top(72), /working.*↑ 1 more/);
});
