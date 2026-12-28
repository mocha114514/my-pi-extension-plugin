import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, KeybindingsManager as AppBindings } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	Editor,
	getKeybindings,
	getOsc8LinkAtColumn,
	HStack,
	KeybindingsManager,
	type KeybindingsConfig,
	TUI_KEYBINDINGS,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	ScrollView,
	Text,
	TuiAltScreen,
	VStack,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { installListWidget } from "../../mpep/list/widget.ts";
import { patchSelectionCopy } from "../../mpep/path-links/copy.ts";
import { installEditorPathChips } from "../../mpep/path-links/editor.ts";
import { decodePathHref } from "../../mpep/path-links/paths.ts";
import { readEditorLayout, visualMaps } from "../../mpep/shared/editor/visual-map.ts";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";
import { setupEditorEnhancements, StylizedDesignEditor } from "../../mpep/terminal-interaction/terminal-editor-enhancer.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "../path-links/terminal.ts";

const image = process.platform === "win32" ? "C:\\images\\project\\sample.png" : "/images/project/sample.png";
const keys = getKeybindings();
const previousDir = process.env.PI_CODING_AGENT_DIR;
const ctrlA = "\x01";
const ctrlC = "\x03";
const ctrlX = "\x18";
const ctrlV = "\x16";
const up = "\x1b[A";
const down = "\x1b[B";
const pageUp = "\x1b[5~";
const pageDown = "\x1b[6~";
const tick = () => new Promise<void>((done) => setImmediate(done));

beforeEach(() => {
	process.env.PI_CODING_AGENT_DIR = resolve("test/terminal-interaction/no-agent-data");
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
});
afterEach(() => {
	setKeybindings(keys);
	resetCapabilitiesCache();
	if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousDir;
});

function fixture(
	t: TestContext,
	overrides: KeybindingsConfig = {},
	width = 48,
	height = 14,
	copyResult?: (text: string) => Promise<boolean | string>,
	onRightClickPaste?: () => void,
) {
	// The coding agent exports its manager only as a type. Use the actual TUI
	// key matcher with the relevant app defaults, without loading user settings.
	const bindings = new KeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.clear": { defaultKeys: "ctrl+c", description: "Clear" },
		"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
		"app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Toggle thinking blocks" },
		"app.thinking.cycle": { defaultKeys: "shift+tab", description: "Cycle thinking level" },
		"app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
		"app.message.copy": { defaultKeys: "ctrl+x", description: "Copy" },
		"app.clipboard.pasteImage": { defaultKeys: "ctrl+v", description: "Paste" },
	}, overrides) as AppBindings;
	setKeybindings(bindings);
	const terminal = new MemoryTerminal(width, height);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, true, undefined, {
		copyOnSelect: false,
		onRightClickPaste,
		copySelection: async (text) => {
			copied.push(text);
			return copyResult ? copyResult(text) : true;
		},
	});
	const editor = new StylizedDesignEditor(tui, editorTheme, bindings, { paddingX: 1 }, {
		copyText: async (text) => { copied.push(text); },
	});
	tui.setLayoutRoot(editor);
	tui.setFocus(editor);
	tui.start();
	t.after(() => {
		editor.dispose();
		tui.stop({ preserveScreen: true });
	});
	const draw = () => {
		tui.renderNow();
		return tui.getScreenLines();
	};
	return { terminal, tui, editor, copied, draw };
}

function mouse(type: "click" | "wheel", x: number, y: number, width: number, wheelDelta?: number): TuiMouseEvent {
	return {
		type, button: type === "click" ? "left" : "none", x, y, screenX: x, screenY: y,
		width, height: 10, shift: false, alt: false, ctrl: false, wheelDelta,
	};
}

test("terminal-interaction: an incomplete host skips editor installation atomically", () => {
	const proto = Editor.prototype;
	const hooks = ["getVisualLayout", "findCurrentVisualLine", "layoutRows", "render", "handleMouse", "moveToVisualLine"];
	const snapshot = () => hooks.map((name) => Reflect.get(proto, name));
	for (const name of ["getVisualLayout", "moveToVisualLine"]) {
		const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
		try {
			Object.defineProperty(proto, name, { ...descriptor, value: undefined });
			const before = snapshot();
			const release = installEditorPathChips(pathTheme);
			assert.deepEqual(snapshot(), before, name + " missing must leave all hooks untouched");
			release();
			if (name === "getVisualLayout") {
				const pi = { on() { assert.fail("must not register a replacement editor"); } } as unknown as ExtensionAPI;
				setupEditorEnhancements(pi)();
			}
		} finally {
			Object.defineProperty(proto, name, descriptor);
		}
	}
	const before = snapshot();
	const release = installEditorPathChips(pathTheme);
	try {
		assert.notEqual(Reflect.get(proto, "getVisualLayout"), before[0], "installed Pi 1.11 must take the active path");
	} finally {
		release();
	}
	assert.deepEqual(snapshot(), before);
});

test("terminal-interaction: Pi editor alone, projected cache, wide-cell click, movement, paging and independent unload", (t) => {
	const terminal = new MemoryTerminal(30, 12);
	const tui = new TuiAltScreen(terminal);
	const editor = new Editor(tui, editorTheme, { paddingX: 1 });
	const original = Editor.prototype.render;
	const release = installEditorPathChips(pathTheme);
	t.after(release);
	const text = `中文 ${image} end`;
	editor.setText(text);
	const line = editor.render(30)[1]!;
	assert.equal(stripTerminalSequences(line).trim(), "中文 sample.png end");
	assert.equal(decodePathHref(getOsc8LinkAtColumn(line, 6)), image);
	assert.equal(editor.getText(), text);
	const view = readEditorLayout(editor);
	assert.ok(view[visualMaps]);
	assert.equal(readEditorLayout(editor), view);
	editor.handleMouse(mouse("click", 17, 1, 30));
	assert.equal(editor.getCursor().col, text.indexOf("end"));
	assert.equal(readEditorLayout(editor), view);
	editor.handleMouse(mouse("click", 7, 1, 30));
	assert.equal(readEditorLayout(editor)[visualMaps], undefined, "the active path expands for editing");
	editor.handleInput("\x05");
	assert.equal(editor.getText(), text);
	editor.render(12);
	assert.ok(readEditorLayout(editor).rows.length > 1);
	editor.setText(["top", image, "two", "three", "four", "five", "six", "seven"].join("\n"));
	editor.render(32);
	editor.handleInput(pageUp);
	assert.equal(editor.getCursor().line, 2);
	editor.handleInput(up);
	assert.equal(editor.getCursor().line, 1);
	editor.handleInput(down);
	assert.equal(editor.getCursor().line, 2);
	editor.handleInput(pageDown);
	assert.equal(editor.getCursor().line, 7);
	const other = wrapMethod<Editor, [number], string[]>(Editor.prototype, "render", (next, width) => next(width));
	t.after(other);
	release();
	assert.notEqual(Editor.prototype.render, original, "a later layer still owns render");
	assert.equal(readEditorLayout(editor)[visualMaps], undefined);
	other();
	assert.equal(Editor.prototype.render, original);
});

for (const chips of [false, true]) {
	test(`terminal-interaction: real fullscreen drags and Ctrl+A with path chips ${chips ? "on" : "off"}`, async (t) => {
		const { editor, terminal, draw, copied } = fixture(t, undefined, 72);
		if (chips) t.after(installEditorPathChips(pathTheme));
		const prefix = `中 ${image} `;
		const text = prefix + "a🙂bc";
		const start = 1 + 3 + (chips ? "sample.png" : image).length + 1;
		const select = () => {
			editor.setText(text);
			draw();
			terminal.drag(start, 1, start + 2);
		};
		select();
		editor.handleInput(ctrlX);
		await tick();
		assert.deepEqual(copied, ["a🙂"]);
		assert.equal(editor.getText(), prefix + "bc");
		select();
		editor.handleInput("\x7f");
		assert.equal(editor.getText(), prefix + "bc");
		select();
		editor.handleInput("Z");
		assert.equal(editor.getText(), prefix + "Zbc");
		select();
		editor.handleInput("\x1b[200~X\nY\x1b[201~");
		assert.equal(editor.getText(), prefix + "X\nYbc");
		select();
		editor.handleInput(ctrlA);
		assert.ok(draw()[1]!.includes("\x1b[7m"), "selection must be visible with the hardware cursor");
		editor.handleInput(ctrlC);
		await tick();
		assert.equal(copied.at(-1), text);
		assert.equal(editor.getText(), text);
		editor.handleInput(ctrlA);
		editor.handleInput("\x1b[3~");
		assert.equal(editor.getText(), "");
	});
}

test("terminal-interaction: wheel on ordinary and projected rows, with and without hyperlinks", (t) => {
	const { editor, draw } = fixture(t);
	const release = installEditorPathChips(pathTheme);
	t.after(release);
	for (const hyperlinks of [false, true]) {
		setCapabilities({ images: null, trueColor: true, hyperlinks });
		for (const first of ["short", image]) {
			const text = [first, "one", "two", "three", "four", "five", "six"].join("\n");
			editor.setText(text);
			draw();
			assert.ok(editor.handleMouse(mouse("wheel", 2, 2, 48, -3))?.handled);
			assert.equal(editor.getCursor().line, 5);
			assert.equal(editor.getText(), text);
		}
	}
	release();
	editor.setText("a\nb\nc\nd\ne\nf");
	draw();
	assert.ok(editor.handleMouse(mouse("wheel", 2, 2, 48, -1))?.handled);
	assert.equal(editor.getCursor().line, 4);
});

test("terminal-interaction: a real wheel move cannot retarget a drag to the path under its old cells", t => {
	const { editor, tui, terminal, draw } = fixture(t);
	t.after(installEditorPathChips(pathTheme));
	const lines = [image, "draft", "two", "three", "four", "five"];
	editor.setText(lines.join("\n"));
	assert.equal(stripTerminalSequences(draw()[1]!).trim(), "draft");
	terminal.drag(2, 1, 3);
	assert.ok(tui.hasActiveSelection());
	terminal.input!("\x1b[<65;3;2M"); // Down at the bottom edge: no displacement.
	assert.ok(tui.hasActiveSelection());
	terminal.input!("\x1b[<64;3;2M"); // Up one row: the same cells now cover sample.png.
	const { line, col } = editor.getCursor();
	assert.equal(line, 4);
	// Do not repaint between the wheel and the keystroke.
	terminal.input!("Z");
	lines[line] = lines[line]!.slice(0, col) + "Z" + lines[line]!.slice(col);
	assert.equal(editor.getText(), lines.join("\n"));
	assert.equal(tui.hasActiveSelection(), false);
});

test("terminal-interaction: scrolling the editor leaves a transcript drag intact", async t => {
	const { editor, tui, terminal, draw, copied } = fixture(t);
	const chat = new ScrollView(new Text("answer", 0, 0), { primary: true });
	tui.setLayoutRoot(new VStack([{ component: chat, basis: 4 }, editor]));
	editor.setText("a\nb\nc\nd\ne\nf");
	draw();
	terminal.drag(0, 0, 5);
	terminal.input!("\x1b[<64;3;6M");
	assert.equal(editor.getCursor().line, 4);
	draw();
	assert.ok(await tui.copyActiveSelectionToClipboard());
	assert.deepEqual(copied, ["answer"]);
});

for (const action of ["paste", "cut"]) {
	test("terminal-interaction: no-op wheel keeps pending " + action + ", actual scroll invalidates it", async (t) => {
		const { editor, draw, copied } = fixture(t);
		editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("pasted")); };
		const pending = (text: string, delta: number) => {
			editor.setText(text);
			editor.handleInput(ctrlA);
			draw();
			editor.handleInput(action === "paste" ? ctrlV : ctrlX);
			return editor.handleMouse(mouse("wheel", 2, 1, 48, delta));
		};
		const result = action === "paste" ? "pasted" : "";
		const tall = "a\nb\nc\nd\ne\nf\ng";
		assert.equal(pending("short", -1), undefined, "chat receives the wheel");
		await tick();
		const shortResult = editor.getText();
		assert.deepEqual(pending(tall, 1), { handled: true, render: false }, "bottom edge");
		await tick();
		const edgeResult = editor.getText();
		assert.equal(pending(tall, -1)?.render, true);
		await tick();
		assert.equal(editor.getCursor().line, 5);
		assert.equal(editor.getText(), tall, "a stale callback must not mutate the editor");
		if (action === "cut") assert.deepEqual(copied, ["short", tall, tall]);
		assert.deepEqual([shortResult, edgeResult], [result, result]);
	});
}

test("terminal-interaction: setText clears stale internal and drag selections; late clipboard callbacks cannot edit a new buffer", async (t) => {
	const { editor, draw, terminal } = fixture(t);
	editor.setText("before");
	editor.handleInput(ctrlA);
	editor.setText("replacement");
	editor.handleInput("!");
	assert.equal(editor.getText(), "replacement!");
	draw();
	terminal.drag(1, 1, 3);
	editor.setText("another");
	editor.handleInput("!");
	assert.equal(editor.getText(), "another!");
	editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("pasted")); };
	editor.handleInput(ctrlA);
	editor.handleInput(ctrlV);
	editor.setText("another!");
	await tick();
	assert.equal(editor.getText(), "another!");
	editor.handleInput(ctrlA);
	editor.handleInput(ctrlV);
	await tick();
	assert.equal(editor.getText(), "pasted");
	editor.handleInput(ctrlV);
	editor.dispose();
	await tick();
	assert.equal(editor.getText(), "pasted");
});

// The real Windows viewport decides whether to call onRightClickPaste. Only
// substitute the host's clipboard I/O: capture the focused receiver before
// awaiting a controlled read, then deliver the same single bracketed packet.
function rightPasteFixture(t: TestContext) {
	const program = process.env.TERM_PROGRAM;
	delete process.env.TERM_PROGRAM;
	t.after(() => {
		if (program === undefined) delete process.env.TERM_PROGRAM;
		else process.env.TERM_PROGRAM = program;
	});
	const reads: Array<(text: string) => void> = [];
	const read = () => new Promise<string>(resolve => reads.push(resolve));
	const ui = fixture(t, { "tui.editor.undo": "ctrl+z" }, 48, 14, undefined, () => { void paste(); });
	const { editor, terminal, tui } = ui;
	async function paste() {
		const target = tui.getFocusedComponent();
		const receive = target?.handleInput;
		if (!target || !receive) return;
		const text = await read();
		if (!text || tui.getFocusedComponent() !== target) return;
		receive.call(target, bracketed(text));
		tui.requestRender();
	}
	editor.onPasteImage = async () => { editor.insertTextAtCursor(await read()); };
	const right = (y = 1, button = 2) => {
		terminal.input!(`\x1b[<${button};3;${y + 1}M`);
		terminal.input!(`\x1b[<${button};3;${y + 1}m`);
	};
	const finish = async (index: number, text: string) => {
		reads[index]!(text);
		await tick();
	};
	return { ...ui, reads, right, finish };
}

const windowsOnly = { skip: process.platform !== "win32" };
for (const selection of ["Ctrl+A", "drag", "none"]) {
	test("terminal-interaction: right paste applies once to " + selection + " and undoes once", windowsOnly, async t => {
		const { editor, terminal, draw, copied, reads, right, finish } = rightPasteFixture(t);
		editor.setText("abc def");
		draw();
		if (selection === "Ctrl+A") terminal.input!(ctrlA);
		if (selection === "drag") terminal.drag(7, 1, 5);
		right();
		assert.equal(reads.length, 1);
		assert.deepEqual(copied, [], "right press is not a copy command");
		await finish(0, "new");
		assert.equal(editor.getText(), selection === "Ctrl+A" ? "new" : selection === "drag" ? "abc new" : "abc defnew");
		terminal.input!("\x1a");
		assert.equal(editor.getText(), "abc def");
	});
}

for (const change of ["draft", "cursor round trip", "new selection", "focus round trip", "terminal blur"]) {
	test("terminal-interaction: right paste drops a stale result after " + change, windowsOnly, async t => {
		const { editor, terminal, tui, draw, right, finish } = rightPasteFixture(t);
		editor.setText("abc def");
		draw();
		if (change === "new selection") terminal.drag(1, 1, 3);
		right();
		if (change === "draft") terminal.input!("!");
		if (change === "cursor round trip") {
			terminal.input!("\x1b[D");
			terminal.input!("\x1b[C");
			assert.equal(editor.getCursor().col, 7);
		}
		if (change === "new selection") terminal.drag(5, 1, 7);
		if (change === "focus round trip") {
			const menu = tui.showOverlay(new Text("menu", 0, 0));
			assert.notEqual(tui.getFocusedComponent(), editor);
			menu.hide();
			assert.equal(tui.getFocusedComponent(), editor);
		}
		if (change === "terminal blur") {
			terminal.input!("\x1b[O");
			terminal.input!("\x1b[I");
		}
		await finish(0, "late");
		assert.equal(editor.getText(), change === "draft" ? "abc def!" : "abc def");
		if (change === "new selection") {
			terminal.input!("Z");
			assert.equal(editor.getText(), "abc Z");
		}
	});
}

for (const order of ["right/right", "right/keyboard", "keyboard/right"]) {
	test("terminal-interaction: right paste and keyboard share one latest request: " + order, windowsOnly, async t => {
		const { editor, terminal, draw, right, reads, finish } = rightPasteFixture(t);
		editor.setText("abc def");
		draw();
		terminal.drag(1, 1, 3);
		for (const source of order.split("/")) {
			if (source === "right") right();
			else terminal.input!(ctrlV);
		}
		assert.equal(reads.length, 2);
		await finish(1, "NEW");
		terminal.drag(5, 1, 7);
		await finish(0, "OLD");
		assert.equal(editor.getText(), "NEW def");
		terminal.input!("!");
		assert.equal(editor.getText(), "NEW !");
	});
}

test("terminal-interaction: right paste outside the editor follows Pi and rejects the older read even if it finishes first", windowsOnly, async t => {
	const { editor, terminal, tui, draw, right, reads, finish } = rightPasteFixture(t);
	mountMovingDock(tui, editor);
	editor.setText("draft");
	draw();
	terminal.input!(ctrlA);
	right(0);
	right(0);
	assert.equal(reads.length, 2);
	await finish(0, "old");
	assert.equal(editor.getText(), "draft");
	await finish(1, "new");
	assert.equal(editor.getText(), "new");
});

test("terminal-interaction: right paste cannot capture an independent terminal paste or its undo", windowsOnly, async t => {
	const { editor, terminal, draw, right, finish } = rightPasteFixture(t);
	editor.setText("abc def");
	draw();
	terminal.input!(ctrlA);
	right();
	terminal.input!(bracketed("external"));
	await finish(0, "late");
	assert.equal(editor.getText(), "external");
	terminal.input!("\x1a");
	assert.equal(editor.getText(), "abc def");
});

test("terminal-interaction: right paste keeps a reflowed border selection and releases hooks on disposal", windowsOnly, async t => {
	const { editor, terminal, tui, draw, right, finish } = rightPasteFixture(t);
	editor.setText("abcdefghijklm");
	draw();
	terminal.drag(9, 1, 4, 2);
	right();
	terminal.columns = 12;
	draw();
	await finish(0, "Z");
	assert.equal(editor.getText(), "abcdefghZ");
	draw();
	right();
	editor.dispose();
	await finish(1, "late");
	assert.equal(editor.getText(), "abcdefghZ");
	for (const method of ["handleViewportInput", "setFocusInternal", "beforeTerminalStop"]) {
		assert.equal(Object.hasOwn(tui, method), false, method);
	}
});

test("terminal-interaction: right paste expires when an intervening transcript selection is cleared", windowsOnly, async t => {
	const { editor, terminal, tui, draw, right, finish } = rightPasteFixture(t);
	mountMovingDock(tui, editor);
	editor.setText("draft");
	draw();
	right(0);
	terminal.drag(0, 0, 5);
	assert.ok(tui.hasActiveSelection());
	terminal.click(0, 0);
	assert.equal(tui.hasActiveSelection(), false);
	await finish(0, "late");
	assert.equal(editor.getText(), "draft");
});

test("terminal-interaction: right paste leaves terminal exclusions and overlay dispatch to Pi", windowsOnly, async t => {
	const { editor, tui, draw, right, reads, finish } = rightPasteFixture(t);
	editor.setText("draft");
	draw();
	for (const program of ["vscode", "Tabby"]) {
		process.env.TERM_PROGRAM = program;
		right();
	}
	delete process.env.TERM_PROGRAM;
	right(1, 6); // Shift + right
	assert.equal(reads.length, 0);
	const received: string[] = [];
	const overlay = tui.showOverlay({
		render: () => ["prompt"],
		invalidate() {},
		handleInput(data: string) { received.push(data); },
	}, { row: 1, col: 0, width: 8 });
	t.after(() => overlay.hide());
	draw();
	right();
	assert.equal(reads.length, 1);
	await finish(0, "popup");
	assert.deepEqual(received, [bracketed("popup")]);
	assert.equal(editor.getText(), "draft");
});

test("terminal-interaction: selection paste is atomic, including paths and large-paste markers", async (t) => {
	const { editor, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" });
	editor.setText("before");
	editor.handleInput(ctrlA);
	editor.handleInput("\x1b[200~/images/");
	editor.handleInput("sample.png\x1b[201~");
	assert.equal(editor.getText(), "/images/sample.png");
	editor.handleInput("\x1a");
	assert.equal(editor.getText(), "before");
	const payload = "very long paste\n".repeat(15);
	editor.handleInput(ctrlA);
	editor.handleInput("\x1b[200~" + payload + "\x1b[201~");
	const marker = editor.getText();
	assert.match(marker, /^\[paste #1 /);
	editor.handleInput(ctrlA);
	editor.handleInput(ctrlX);
	await tick();
	assert.deepEqual(copied, [payload]);
	assert.equal(editor.getText(), "");
	editor.insertTextAtCursor(marker);
	assert.equal(editor.getExpandedText(), marker, "literal text must not revive a deleted paste");
	editor.handleInput("\x1a");
	editor.handleInput("\x1a");
	assert.equal(editor.getExpandedText(), payload, "undo restores the marker and its payload");
});

for (const [kind, payload] of [
	["lines", Array.from({ length: 11 }, (_, i) => "line " + i).join("\n")],
	["chars", "a".repeat(1001)],
] as const) {
	test("terminal-interaction: literal paste id survives large replacement and undo (" + kind + ")", (t) => {
		const { editor } = fixture(t, { "tui.editor.undo": "ctrl+z" });
		const literal = "[paste #1]";
		const submitted: string[] = [];
		editor.onSubmit = (text) => { submitted.push(text); };
		const replace = () => {
			editor.handleInput(ctrlA);
			editor.handleInput("\x1b[200~" + payload + "\x1b[201~");
			assert.match(editor.getText(), /^\[paste #1 /);
		};
		editor.setText(literal);
		replace();
		editor.handleInput("\x1a");
		assert.equal(editor.getText(), literal);
		assert.equal(editor.getExpandedText(), literal);
		// Submission clears Pi's undo history, so exercise it on a second paste.
		replace();
		editor.handleInput("\r");
		assert.deepEqual(submitted, [payload]);
	});
}

test("terminal-interaction: collapsing Ctrl+A ends the previous typing undo group", (t) => {
	const { editor, terminal } = fixture(t, { "tui.editor.undo": "ctrl+z" });
	for (const key of ["a", "b", "c", ctrlA, "\x1b[D", "X"]) terminal.input!(key);
	assert.equal(editor.getText(), "Xabc");
	terminal.input!("\x1a");
	assert.equal(editor.getText(), "abc");
});

test("terminal-interaction: Ctrl+A invalidates yank-pop before it can delete an unrelated suffix", (t) => {
	const { editor, terminal } = fixture(t);
	// Kill two words separately, then yank the second one before the original suffix.
	for (const key of ["a", "\x15", "b", "\x15", "c", "\x1b[H", "\x19"]) terminal.input!(key);
	assert.equal(editor.getText(), "bc");
	assert.equal(editor.getCursor().col, 1);
	terminal.input!(ctrlA);
	terminal.input!("\x1by");
	assert.equal(editor.getText(), "bc");
});

for (const [name, key] of [["Ctrl+W", "\x17"], ["Ctrl+U", "\x15"]] as const) {
	test("terminal-interaction: selection kill " + name + " uses the drag, not the old cursor", t => {
		const { editor, terminal, tui, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" });
		editor.setText("a b cd");
		draw();
		terminal.click(4, 1);
		const changes: string[] = [];
		editor.onChange = text => { changes.push(text); };
		const kill = () => {
			draw();
			terminal.drag(5, 1, 6);
			assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
			terminal.input!(key);
			assert.equal(editor.getText(), "a b ");
			assert.deepEqual(editor.getCursor(), { line: 0, col: 4 });
			assert.equal(tui.hasActiveSelection(), false);
		};
		kill();
		assert.deepEqual(changes, ["a b "]);
		terminal.input!("\x1a");
		assert.equal(editor.getText(), "a b cd");
		assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
		kill();
		terminal.input!("\x19");
		assert.equal(editor.getText(), "a b cd");
		assert.deepEqual(copied, []);
	});

	test("terminal-interaction: selection kill " + name + " includes all lines of Ctrl+A", t => {
		const { editor, terminal, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" });
		const draft = "first \n\n中间\nlast word";
		editor.setText(draft);
		for (const restore of ["\x1a", "\x19"]) {
			terminal.input!(ctrlA);
			terminal.input!(key);
			assert.equal(editor.getText(), "");
			assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
			terminal.input!(restore);
			assert.equal(editor.getText(), draft);
		}
		assert.deepEqual(copied, []);
	});
}

function listKillFixture(t: TestContext, open: boolean) {
	const f = fixture(t, { "tui.editor.undo": "ctrl+z" });
	const { editor, terminal, tui, draw } = f;
	const above = new Container();
	const dock = new Container();
	dock.addChild(editor);
	tui.addChild(dock);
	const transcript = new Text("answer", 0, 0);
	tui.setLayoutRoot(new VStack([
		{ component: new ScrollView(transcript, { primary: true }), basis: 0, grow: 1 },
		above,
		dock,
	]));
	// Mount the real List widget, including its border button and overlay placement.
	const list = installListWidget({
		hasUI: true,
		mode: "tui",
		ui: {
			theme: pathTheme(),
			notify: assert.fail,
			onTerminalInput: (listener: Parameters<typeof tui.addInputListener>[0]) => tui.addInputListener(listener),
			setWidget(_key: string, create?: (host: TuiAltScreen) => Component) {
				above.clear();
				if (create) above.addChild(create(tui));
			},
		},
	} as unknown as ExtensionContext, () => undefined);
	t.after(() => list.dispose());
	editor.setText("one\na b cd");
	const rows = draw().map(stripTerminalSequences);
	const border = rows.findIndex(line => line.includes(" list "));
	assert.ok(border >= 3);
	if (open) terminal.click(rows[border]!.indexOf("list"), border);
	const painted = draw().map(stripTerminalSequences);
	assert.equal(tui.hasOverlay(), open);
	assert.equal(painted.slice(0, border).some(line => line.includes("╭")), open);
	assert.equal(painted[border + 2]!.trim(), "a b cd");
	return { ...f, transcript, row: border + 2 };
}

const nineLines = Array.from({ length: 9 }, (_, i) => `abcdefg0${i}`).join("\n");

for (const [action, key, expected] of [
	["typing", "!", nineLines + "!"],
	["Backspace", "\x7f", nineLines.slice(0, -1)],
	["Delete", "\x1b[3~", nineLines],
	["Ctrl+X", ctrlX, nineLines],
	["terminal paste", bracketed("next"), nineLines + "next"],
	["clipboard paste", ctrlV, nineLines + "next"],
] as const) {
	test(`terminal-interaction: with List open, a transcript drag cannot edit a growing draft on ${action}`, async t => {
		const { terminal, transcript, editor, tui, draw, copied } = listKillFixture(t, true);
		terminal.columns = 80;
		terminal.rows = 26;
		editor.setText("");
		transcript.setText("previous\n".repeat(19) + " target\n\nend");
		tui.setCopyOnSelect(true);
		let nativeCopies = 0;
		editor.onAction("app.message.copy", () => { nativeCopies++; });
		editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("next")); };
		draw();
		await tick(); // Let the real List widget re-anchor above the resized editor.
		const row = draw().findIndex(line => stripTerminalSequences(line).includes("target"));
		assert.ok(row >= 0 && tui.hasOverlay());
		terminal.drag(1, row, 6);
		await tick();
		assert.deepEqual(copied, ["target"]);
		assert.ok(tui.hasActiveSelection());
		assert.equal(Reflect.get(tui, "selectionAnchor")?.scrollView, undefined);

		// Pi retains screen coordinates while the dock grows under the old selection.
		terminal.input!(bracketed(nineLines));
		draw();
		await tick();
		assert.match(stripTerminalSequences(draw()[row]!), /abcdefg03/);
		assert.equal(tui.getFocusedComponent(), editor);
		assert.equal(editor.getText(), nineLines);
		terminal.input!(key);
		await tick();
		assert.equal(editor.getText(), expected);
		assert.deepEqual(copied, ["target"]);
		assert.equal(nativeCopies, action === "Ctrl+X" ? 1 : 0);
		if (expected !== nineLines) {
			terminal.input!("\x1a");
			assert.equal(editor.getText(), nineLines);
		}
	});
}

for (const marker of [false, true]) {
	test(`terminal-interaction: List leaves automatic draft copy intact for ${marker ? "a full paste marker" : "soft wraps"}`, async t => {
		const { terminal, editor, tui, draw, copied, row } = listKillFixture(t, true);
		const text = "a".repeat(marker ? 1001 : 48);
		editor.setText("");
		terminal.input!(bracketed(text));
		tui.setCopyOnSelect(true);
		draw();
		await tick();
		const last = stripTerminalSequences(draw()[row]!).trim();
		assert.equal(last, marker ? "[paste #1 1001 chars]" : "aa");
		assert.ok(tui.hasOverlay());
		terminal.drag(1, marker ? row : row - 1, last.length, row);
		await tick();
		terminal.input!(ctrlC);
		await tick();
		assert.deepEqual(copied, [text, text]);
	});
}

for (const open of [false, true]) {
	for (const all of [false, true]) {
		for (const [name, key] of [["Ctrl+U", "\x15"], ["Ctrl+W", "\x17"]] as const) {
			test(`terminal-interaction: ${name} on ${all ? "Ctrl+A" : "drag"}, List open=${open}`, t => {
				const { editor, terminal, tui, row, draw, copied } = listKillFixture(t, open);
				for (const restore of ["\x1a", "\x19"]) {
					draw();
					if (all) terminal.input!(ctrlA);
					else {
						terminal.click(4, row);
						terminal.drag(5, row, 6);
					}
					assert.equal(highlightedText(draw()[row]!), all ? "a b cd" : "cd");
					assert.equal(tui.getFocusedComponent(), editor);
					assert.equal(tui.hasOverlay(), open);
					assert.equal(editor.getCursor().col, all ? 6 : 3);
					terminal.input!(key);
					assert.equal(editor.getText(), all ? "" : "one\na b ");
					terminal.input!(restore);
					assert.equal(editor.getText(), "one\na b cd");
				}
				assert.deepEqual(copied, []);
			});
		}
	}
}

test("terminal-interaction: an open List does not change ordinary kills or transcript selection", t => {
	const { terminal, editor, draw, tui } = listKillFixture(t, true);
	terminal.input!("\x17");
	assert.equal(editor.getText(), "one\na b ");
	terminal.input!("\x19");
	assert.equal(stripTerminalSequences(draw()[0]!).trim(), "answer");
	terminal.drag(0, 0, 5);
	terminal.input!("\x15");
	assert.equal(editor.getText(), "one\n");
	assert.ok(tui.hasActiveSelection());
});

test("terminal-interaction: a non-capturing notice beside a wide selection is not an obstruction", t => {
	const { terminal, editor, draw, tui } = fixture(t);
	editor.setText("中 abc");
	const notice = tui.showOverlay(new Text("!", 0, 0), { row: 1, col: 3, width: 1, nonCapturing: true });
	t.after(() => notice.hide());
	assert.match(stripTerminalSequences(draw()[1]!), /中!abc/);
	terminal.drag(1, 1, 2);
	terminal.input!("\x17");
	assert.equal(editor.getText(), " abc");
	terminal.input!("\x19");
	assert.equal(editor.getText(), "中 abc");
});

test("terminal-interaction: a drag into a notice in editor padding is not an empty padding drag", t => {
	const { terminal, editor, draw, tui } = fixture(t);
	editor.setText("a b cd");
	const notice = tui.showOverlay(new Text("POP", 0, 0), { row: 1, col: 9, width: 3, nonCapturing: true });
	t.after(() => notice.hide());
	assert.match(stripTerminalSequences(draw()[1]!), /cd  POP/);
	terminal.drag(8, 1, 10);
	assert.ok(tui.hasActiveSelection());
	terminal.input!("\x17");
	assert.equal(editor.getText(), "a b cd");
});

for (const scenario of ["drag", "Ctrl+A", "overlay only", "dismissed before paint", "pending paint", "mixed"]) {
	test(`terminal-interaction: no cursor fallback for an uncertain selection (${scenario})`, t => {
		const { terminal, editor, draw, tui } = fixture(t);
		const draft = "a b cd";
		editor.setText(draft);
		draw();
		const show = () => tui.showOverlay(new Text("POP", 0, 0), {
			row: 1, col: scenario === "overlay only" ? 5 : 6, width: 3, nonCapturing: true,
		});
		if (scenario === "pending paint") {
			terminal.drag(5, 1, 6);
			const handle = show();
			t.after(() => handle.hide());
		} else if (scenario === "mixed") {
			mountMovingDock(tui, editor);
			draw();
			terminal.drag(5, 12, 0, 0);
		} else {
			const handle = show();
			t.after(() => handle.hide());
			assert.match(stripTerminalSequences(draw()[1]!), /POP/);
			if (scenario === "Ctrl+A") terminal.input!(ctrlA);
			else terminal.drag(5, 1, 6);
			if (scenario === "dismissed before paint") handle.hide();
		}
		assert.equal(tui.getFocusedComponent(), editor);
		if (scenario !== "Ctrl+A") assert.ok(tui.hasActiveSelection());
		terminal.input!("\x15");
		assert.equal(editor.getText(), draft);
		terminal.input!("\x19");
		assert.equal(editor.getText(), draft, "no hidden text in the kill ring");
	});
}

test("terminal-interaction: selection kill starts a fresh entry but unselected kills still accumulate", t => {
	const { editor, terminal, draw } = fixture(t);
	editor.setText("ab cd ef");
	terminal.input!("\x17");
	assert.equal(editor.getText(), "ab cd ");
	terminal.input!("\x15");
	assert.equal(editor.getText(), "");
	terminal.input!("\x19");
	assert.equal(editor.getText(), "ab cd ef");
	terminal.input!("\x17");
	draw();
	terminal.drag(1, 1, 2);
	terminal.input!("\x15");
	assert.equal(editor.getText(), " cd ");
	terminal.input!("\x19");
	assert.equal(editor.getText(), "ab cd ");
	terminal.input!("\x1by");
	assert.equal(editor.getText(), "ef cd ", "the previous kill remains a separate entry");
});

test("terminal-interaction: selection kill leaves an empty padding drag to Pi", t => {
	const { editor, terminal, draw } = fixture(t, {}, 12);
	editor.setText("abcdefg hijklm");
	draw();
	terminal.drag(9, 1, 10); // Beyond the space on the first visual row.
	terminal.input!("\x17");
	assert.equal(editor.getText(), "abcdefg ");
	terminal.input!("\x19");
	assert.equal(editor.getText(), "abcdefg hijklm");
});

test("terminal-interaction: selection kill follows remapped actions, not the default keys", t => {
	const { editor, terminal } = fixture(t, {
		"tui.editor.deleteWordBackward": "ctrl+g",
		"tui.editor.deleteToLineStart": "ctrl+r",
	});
	for (const key of ["\x17", "\x15", "\x07", "\x12"]) {
		editor.setText("first\nlast word");
		terminal.input!(ctrlA);
		terminal.input!(key);
		assert.equal(editor.getText(), key === "\x17" || key === "\x15" ? "first\nlast word" : "");
	}
});

test("terminal-interaction: selection kill defers to a shortcut and an earlier native deletion", t => {
	const { editor, terminal, draw } = fixture(t, { "tui.editor.deleteToLineEnd": "ctrl+w" });
	editor.setText("a b cd");
	let calls = 0;
	editor.onExtensionShortcut = data => {
		if (data !== "\x15") return false;
		calls++;
		return true;
	};
	terminal.input!(ctrlA);
	terminal.input!("\x15");
	assert.equal(calls, 1);
	assert.equal(editor.getText(), "a b cd");
	draw();
	terminal.click(4, 1);
	terminal.drag(5, 1, 6);
	terminal.input!("\x17");
	assert.equal(editor.getText(), "a b", "delete to line end includes the space before cd");
});

test("terminal-interaction: selection kill cannot use a draft replaced during shortcut dispatch", t => {
	const { editor, terminal, draw } = fixture(t);
	editor.setText("a b cd");
	draw();
	terminal.drag(5, 1, 6);
	editor.onExtensionShortcut = () => {
		editor.setText("new draft");
		return false;
	};
	terminal.input!("\x17");
	assert.equal(editor.getText(), "new draft");
	editor.onExtensionShortcut = undefined;
	terminal.input!("\x19");
	assert.equal(editor.getText(), "new draft", "a stale kill must not populate the ring");
});

test("terminal-interaction: selection kill leaves transcript ownership and overlay keys alone", t => {
	const { editor, terminal, tui, draw, copied } = fixture(t);
	mountMovingDock(tui, editor);
	editor.setText("unsent draft");
	terminal.input!(ctrlA);
	draw();
	terminal.drag(0, 0, 5);
	terminal.input!("\x17");
	assert.equal(editor.getText(), "unsent ", "no editor selection: Pi deletes a word");
	assert.ok(tui.hasActiveSelection());
	terminal.input!(ctrlA);
	const received: string[] = [];
	const overlay = tui.showOverlay({
		render: () => ["menu"],
		invalidate() {},
		handleInput(data: string) { received.push(data); },
	});
	t.after(() => overlay.hide());
	draw();
	terminal.input!("\x15");
	terminal.input!("\x17");
	assert.deepEqual(received, ["\x15", "\x17"]);
	assert.equal(editor.getText(), "unsent ");
	assert.deepEqual(copied, []);
});

test("terminal-interaction: selection kill does not take a completion menu key", async t => {
	const { editor, terminal } = fixture(t, { "tui.select.down": "ctrl+w" });
	editor.setAutocompleteProvider({
		getSuggestions: async () => ({ prefix: "a", items: ["ab", "ac"].map(value => ({ value, label: value })) }),
		applyCompletion() { return assert.fail("navigation must not commit a suggestion"); },
	});
	editor.setText("draft a");
	terminal.input!("\t");
	await tick();
	assert.ok(editor.isShowingAutocomplete());
	terminal.input!(ctrlA);
	terminal.input!("\x17");
	assert.ok(editor.isShowingAutocomplete());
	assert.equal(editor.getText(), "draft a");
});

test("terminal-interaction: selection kill yanks the complete folded path, not the label", t => {
	const { editor, terminal, draw, copied } = fixture(t);
	t.after(installEditorPathChips(pathTheme));
	const draft = "AA " + image + " tail";
	editor.setText(draft);
	draw();
	terminal.drag(8, 1, 6);
	terminal.input!("\x17");
	assert.equal(editor.getText(), "AA  tail");
	terminal.input!("\x19");
	assert.equal(editor.getText(), draft);
	assert.deepEqual(copied, []);
});

test("terminal-interaction: selection kill restores a wrapped paste by undo and yanks its real text", t => {
	const { editor, terminal, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 14);
	const payload = "x".repeat(1001);
	terminal.input!(bracketed(payload));
	terminal.input!(bracketed(" tail"));
	const marked = editor.getText();
	assert.match(marked, /^\[paste #1 1001 chars\] tail$/);
	for (const restore of ["\x1a", "\x19"]) {
		draw();
		terminal.drag(2, 2, 5);
		terminal.input!("\x15");
		assert.equal(editor.getText(), " tail");
		terminal.input!(restore);
		assert.equal(editor.getExpandedText(), payload + " tail");
		if (restore === "\x1a") assert.equal(editor.getText(), marked);
	}
	assert.deepEqual(copied, []);
});

function bracketed(text: string): string {
	return `\x1b[200~${text}\x1b[201~`;
}

for (const payload of ["文".repeat(1001), "行\n".repeat(10) + "末"]) {
	test(`terminal-interaction: large paste (${payload.length} chars) replaces only the selected part of a literal id`, (t) => {
		const { editor, terminal, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" });
		const literal = "[paste #1]";
		const expected = "[p" + payload + "te #1]";
		const submitted: string[] = [];
		editor.onSubmit = text => { submitted.push(text); };
		editor.setText(literal);
		const replace = () => {
			draw();
			terminal.drag(4, 1, 3); // Only "as", before Pi registers paste #1.
			terminal.input!(bracketed(payload));
		};
		replace();
		assert.match(editor.getText(), /^\[p\[paste #1 [^\]]+\]te #1\]$/);
		assert.equal(editor.getExpandedText(), expected);
		terminal.input!("\x1a");
		assert.equal(editor.getExpandedText(), literal);
		replace();
		terminal.input!("\r");
		assert.deepEqual(submitted, [expected]);
	});
}

function pasteWordFixture(t: TestContext, extra = "") {
	const f = fixture(t, { "tui.editor.undo": "ctrl+z" }, 64);
	const { editor, terminal, draw } = f;
	const payload = "0123456789".repeat(100) + "!";
	const marker = "[paste #1 1001 chars]";
	editor.setText("abc");
	terminal.input!(bracketed(payload));
	terminal.input!("Q");
	if (extra) terminal.input!(bracketed(extra));
	const draft = "abc" + marker + "Q" + extra;
	assert.equal(editor.getText(), draft);
	assert.equal(editor.getExpandedText(), "abc" + payload + "Q" + extra);
	const row = stripTerminalSequences(draw()[1]!);
	const word = (text: string) => {
		// Pi treats release at the word's first cell as a cursor click.
		const start = row.lastIndexOf(text);
		assert.ok(start > 0);
		const x = start + Math.floor(text.length / 2);
		terminal.click(x, 1);
		draw();
		terminal.click(x, 1);
		assert.equal(highlightedText(draw()[1]!), text);
	};
	return { ...f, payload, marker, draft, row, word };
}

for (const gesture of ["double-click", "drag"]) {
	for (const [name, key, expected] of [["Backspace", "\x7f", "abcQ"], ["type", "Z", "abcZQ"]] as const) {
		test(`terminal-interaction: paste word ${gesture} and ${name} replace only the live marker`, t => {
			const { editor, terminal, draw, tui, draft, payload, row, word } = pasteWordFixture(t);
			const x = row.indexOf("paste");
			if (gesture === "double-click") word("paste");
			else terminal.drag(x, 1, x + 4);
			assert.equal(highlightedText(draw()[1]!), "paste");
			const { end } = Reflect.get(tui, "getSelectionBounds").call(tui);
			assert.equal(end.col, x + (gesture === "double-click" ? 5 : 4));
			assert.equal(!!end.boundary, gesture === "double-click");
			editor.onExtensionShortcut = () => false;
			terminal.input!(key);
			assert.equal(editor.getText(), expected);
			assert.equal(editor.getExpandedText(), expected);
			assert.equal(tui.hasActiveSelection(), false);
			terminal.input!("\x1a");
			assert.equal(editor.getText(), draft);
			assert.equal(editor.getExpandedText(), "abc" + payload + "Q");
		});
	}
}

for (const automatic of [false, true]) {
	test(`terminal-interaction: paste word copy returns the full payload (automatic=${automatic})`, async t => {
		const { tui, terminal, editor, draft, payload, word, copied } = pasteWordFixture(t);
		tui.setCopyOnSelect(automatic);
		word("1001");
		if (!automatic) terminal.input!(ctrlC);
		await tick();
		assert.equal(copied.length, 1);
		assert.equal(copied[0]!.length, payload.length);
		assert.equal(copied[0], payload);
		assert.equal(editor.getText(), draft);
	});
}

for (const neighbor of ["abc", "QR", "paste"]) {
	test(`terminal-interaction: paste word selection leaves an adjacent ${neighbor} independent`, t => {
		const literal = "[paste #2 1001 chars]";
		const { terminal, editor, marker, payload, draft, word } = pasteWordFixture(t, "R" + literal);
		word(neighbor);
		terminal.input!("Z");
		const prefix = neighbor === "abc" ? "Z" : "abc";
		const suffix = ("QR" + literal).replace(neighbor, "Z");
		assert.equal(editor.getText(), prefix + marker + suffix);
		assert.equal(editor.getExpandedText(), prefix + payload + suffix);
		terminal.input!("\x1a");
		assert.equal(editor.getText(), draft);
	});
}

test("terminal-interaction: paste word in a literal marker with no live ID stays ordinary text", t => {
	const { terminal, editor, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" });
	const text = "abc[paste #1 1001 chars]Q";
	editor.setText(text);
	const x = stripTerminalSequences(draw()[1]!).indexOf("paste") + 2;
	terminal.click(x, 1);
	terminal.click(x, 1);
	assert.equal(highlightedText(draw()[1]!), "paste");
	terminal.input!("\x7f");
	assert.equal(editor.getText(), "abc[ #1 1001 chars]Q");
	terminal.input!("\x1a");
	assert.equal(editor.getExpandedText(), text);
});

for (const overlay of ["beside", "on word", "on marker", "own word"]) {
	test(`terminal-interaction: paste word respects a non-capturing overlay (${overlay})`, t => {
		const { terminal, editor, tui, draw, row, word, draft } = pasteWordFixture(t);
		const col = overlay === "beside" ? row.indexOf("Q") + 1
			: overlay === "on marker" ? row.indexOf("1001") : row.indexOf("paste");
		if (overlay !== "own word") word("paste");
		const notice = tui.showOverlay(new Text("paste", 0, 0), { row: 1, col, width: 5, nonCapturing: true });
		t.after(() => notice.hide());
		draw();
		if (overlay === "own word") word("paste");
		assert.equal(tui.getFocusedComponent(), editor);
		terminal.input!(overlay === "on marker" ? "Z" : "\x7f");
		assert.equal(editor.getText(), overlay === "beside" ? "abcQ" : draft);
	});
}

for (const [name, key] of [["Backspace", "\x7f"], ["typing", "Z"]] as const) {
	test(`terminal-interaction: paste word ${name} cannot follow a shortcut into a different draft`, t => {
		const { terminal, editor, word } = pasteWordFixture(t);
		word("paste");
		editor.onExtensionShortcut = () => {
			editor.setText("a different draft");
			return false;
		};
		terminal.input!(key);
		assert.equal(editor.getText(), "a different draft");
	});
}

test("terminal-interaction: an obscured paste word cannot commit a split paste or consume the next packet", t => {
	const { terminal, editor, tui, draw, row, word, draft } = pasteWordFixture(t);
	word("paste");
	const notice = tui.showOverlay(new Text("!", 0, 0), {
		row: 1, col: row.indexOf("chars"), width: 1, nonCapturing: true,
	});
	t.after(() => notice.hide());
	draw();
	terminal.input!("\x1b[200~hidden");
	terminal.input!(" text\x1b[201~");
	assert.equal(editor.getText(), draft);
	notice.hide();
	draw();
	terminal.input!(bracketed("ok"));
	assert.equal(editor.getText(), "abcokQ");
	terminal.input!("\x1a");
	assert.equal(editor.getText(), draft);
});

test("terminal-interaction: deleting the middle of a wrapped marker retires its payload and undo restores it", (t) => {
	const { editor, terminal, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 14);
	const payload = "x".repeat(1001);
	terminal.input!(bracketed(payload));
	const marker = editor.getText();
	assert.equal(stripTerminalSequences(draw()[2]!).trim(), "1001 chars]");
	terminal.drag(2, 2, 3);
	terminal.input!("\x1b[3~");
	assert.equal(editor.getText(), "");
	terminal.input!(bracketed("[paste #1]"));
	assert.equal(editor.getExpandedText().length, "[paste #1]".length);
	assert.equal(editor.getExpandedText(), "[paste #1]");
	terminal.input!("\x1a");
	terminal.input!("\x1a");
	assert.equal(editor.getText(), marker);
	assert.equal(editor.getExpandedText(), payload);
});

test("terminal-interaction: clicking a wrapped paste continuation cannot split the marker", (t) => {
	const { editor, terminal, draw } = fixture(t, {}, 14);
	const payload = "x".repeat(1001);
	const submitted: string[] = [];
	editor.onSubmit = text => { submitted.push(text); };
	terminal.input!(bracketed(payload));
	assert.equal(stripTerminalSequences(draw()[2]!).trim(), "1001 chars]");
	terminal.click(3, 2);
	assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
	terminal.input!("中");
	terminal.input!("\r");
	assert.deepEqual(submitted, ["中" + payload]);
});

for (const [kind, payload, expected] of [
	["threshold", "." + "x".repeat(999), undefined],
	["chars", "/" + "图".repeat(1000), "[paste #1 1001 chars]"],
	["lines", "~/dir\n".repeat(10) + "end", "[paste #1 +11 lines]"],
	["literal space", " ./dir\n".repeat(10) + "end", "[paste #1 +11 lines]"],
] as const) {
	test(`terminal-interaction: path replacement keeps clipboard whitespace and size (${kind})`, (t) => {
		const { editor, terminal, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" });
		editor.setText("中xxB");
		draw();
		terminal.drag(3, 1, 4);
		terminal.input!(bracketed(payload));
		assert.equal(editor.getText(), "中" + (expected ?? payload) + "B");
		assert.equal(editor.getExpandedText(), "中" + payload + "B");
		terminal.input!("\x1a");
		assert.equal(editor.getText(), "中xxB");

		const submitted: string[] = [];
		editor.onSubmit = text => { submitted.push(text); };
		draw();
		terminal.drag(3, 1, 4);
		terminal.input!(bracketed(payload));
		terminal.input!("\r");
		assert.deepEqual(submitted, ["中" + payload + "B"]);
	});
}

test("terminal-interaction: empty or filtered bracketed paste never deletes a selection", (t) => {
	const { editor, terminal } = fixture(t);
	editor.setText("保留");
	terminal.input!(ctrlA);
	terminal.input!(bracketed(""));
	terminal.input!(bracketed("\x01"));
	assert.equal(editor.getText(), "保留");
	terminal.input!(bracketed("./new"));
	assert.equal(editor.getText(), "./new");
});

test("terminal-interaction: extension shortcuts win, remapped clear confirms twice and Escape cancels", (t) => {
	const { editor, tui } = fixture(t, { "app.clear": "alt+x", "app.message.copy": "ctrl+r" });
	const flash = t.mock.method(tui, "flash");
	const clearKey = "\x1bx";
	let exits = 0;
	let shortcuts = 0;
	editor.onCtrlD = () => { exits++; };
	editor.onExtensionShortcut = (data) => {
		shortcuts++;
		return data === "\x7f";
	};
	editor.setText("keep");
	editor.handleInput(ctrlA);
	editor.handleInput("\x7f");
	assert.equal(shortcuts, 2);
	assert.equal(editor.getText(), "keep");
	editor.handleInput("\x1b");
	editor.handleInput(clearKey);
	assert.match(flash.mock.calls.at(-1)!.arguments[0], /Alt\+X/);
	assert.match(stripTerminalSequences(editor.render(100)[0]!), /Alt\+X/);
	editor.handleInput("\x1b");
	editor.handleInput(clearKey);
	assert.equal(exits, 0);
	editor.handleInput(clearKey);
	assert.equal(exits, 1);
	assert.equal(editor.getText(), "keep");
});

for (const [binding, chord] of [["ctrl+c", "99;5"], ["alt+x", "120;3"]] as const) {
	test(`terminal-interaction: ${binding} repeats cannot confirm or extend the exit window`, t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { editor, terminal } = fixture(t, { "app.clear": binding });
		let exits = 0;
		editor.onCtrlD = () => { exits++; };
		editor.setText("keep");

		// Send Kitty press, repeat and release through Pi's terminal input listener.
		const press = `\x1b[${chord}:1u`;
		const repeat = `\x1b[${chord}:2u`;
		const release = `\x1b[${chord}:3u`;
		terminal.input!(press);
		t.mock.timers.tick(2999);
		terminal.input!(repeat);
		terminal.input!(release);
		assert.equal(exits, 0, "holding the key is not a second press");

		t.mock.timers.tick(1);
		terminal.input!(press);
		assert.equal(exits, 0, "the original deadline still applies");
		terminal.input!(repeat);
		terminal.input!(release);
		terminal.input!(press);
		assert.equal(exits, 1, "a repeat must not cancel the pending confirmation either");
		assert.equal(editor.getText(), "keep");
	});
}

test("terminal-interaction: a held copy cannot arm exit; Escape and editing repeats still work", async t => {
	const { editor, terminal, copied } = fixture(t);
	let exits = 0;
	editor.onCtrlD = () => { exits++; };
	editor.setText("draft");
	terminal.input!(ctrlA);
	terminal.input!("\x1b[99;5:1u");
	await tick();
	assert.deepEqual(copied, ["draft"]);

	terminal.input!("\x1b[99;5:2u");
	terminal.input!("\x1b[99;5:3u");
	terminal.input!(ctrlC);
	assert.equal(exits, 0, "the repeat after copying did not arm exit");
	terminal.input!("\x1b");
	terminal.input!(ctrlC);
	assert.equal(exits, 0, "Escape cancelled the first real press");
	terminal.input!("\x1b[127;1:2u"); // Backspace repeat
	assert.equal(editor.getText(), "draf");
});

const ctrlO = "\x0f";
const ctrlT = "\x14";

for (const [action, key] of [["app.tools.expand", ctrlO], ["app.thinking.toggle", ctrlT]] as const) {
	for (const all of [false, true]) {
		test(`terminal-interaction: display toggle ${action} preserves ${all ? "Ctrl+A" : "mouse"} through copy, replace and undo`, async t => {
			const { editor, terminal, tui, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" });
			const details = new Text("header", 0, 0);
			tui.setLayoutRoot(new VStack([details, editor]));
			const draft = "same 中 same";
			editor.setText(draft);
			let commands = 0;
			let shortcuts = 0;
			editor.onExtensionShortcut = data => {
				if (data === key) shortcuts++;
				return false;
			};
			// Pi copies these entries directly from the default editor. Exercise
			// its real dispatch, but move the dock without writing any settings.
			const toggle = () => {
				commands++;
				details.setText(commands % 2 ? "header\ndetails" : "header");
				if (key === ctrlT) draw();
				else tui.requestRender();
			};
			editor.actionHandlers.set(action, toggle);
			const select = (row: number) => {
				draw();
				if (all) terminal.input!(ctrlA);
				else terminal.drag(12, row, 9);
				terminal.input!(key);
				assert.equal(editor.actionHandlers.get(action), toggle);
			};
			select(2);
			assert.equal(commands, 1);
			assert.equal(shortcuts, 1);
			assert.equal(highlightedText(draw()[3]!), all ? draft : "same");
			terminal.input!(ctrlC);
			await tick();
			assert.deepEqual(copied, [all ? draft : "same"]);
			select(3);
			draw();
			terminal.input!("Z");
			assert.equal(editor.getText(), all ? "Z" : "same 中 Z");
			terminal.input!("\x1a");
			assert.equal(editor.getText(), draft);
			assert.equal(commands, 2);
			assert.equal(shortcuts, 2);
		});
	}
}

test("terminal-interaction: display toggle follows remapped actions, not their original keys", t => {
	const { editor, terminal, draw } = fixture(t, {
		"app.tools.expand": "alt+o",
		"app.thinking.toggle": "alt+t",
		"tui.editor.cursorLeft": "ctrl+o",
	});
	const calls: string[] = [];
	editor.onAction("app.tools.expand", () => { calls.push("tools"); });
	editor.onAction("app.thinking.toggle", () => { calls.push("thinking"); });
	editor.setText("draft");
	draw();
	terminal.drag(2, 1, 3);
	terminal.input!("\x1bo");
	terminal.input!("\x1bt");
	assert.deepEqual(calls, ["tools", "thinking"]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "dZft");
	terminal.input!(ctrlA);
	terminal.input!(ctrlO);
	terminal.input!("!");
	assert.equal(editor.getText(), "!dZft");
	assert.equal(calls.length, 2);
});

for (const winner of ["extension", "earlier action", "history", "unregistered"]) {
	test("terminal-interaction: display toggle binding loses to " + winner + " without preserving a stale range", t => {
		const { editor, terminal, draw } = fixture(t, {
			"app.thinking.cycle": "ctrl+t",
			"tui.editor.historyNext": winner === "history" ? "ctrl+t" : [],
		});
		const calls: string[] = [];
		editor.onExtensionShortcut = data => {
			if (data !== ctrlT) return false;
			calls.push("shortcut");
			return winner === "extension";
		};
		if (winner === "earlier action") editor.onAction("app.thinking.cycle", () => { calls.push("cycle"); });
		if (winner !== "unregistered") editor.onAction("app.thinking.toggle", () => { calls.push("toggle"); });
		editor.setText("draft");
		draw();
		terminal.input!(ctrlA);
		terminal.input!(ctrlT);
		assert.deepEqual(calls, winner === "earlier action" ? ["shortcut", "cycle"] : ["shortcut"]);
		terminal.input!("Z");
		assert.equal(editor.getText(), "draftZ");
	});
}

test("terminal-interaction: display toggle does not overwrite a handler installed by an intercepting shortcut", t => {
	const { editor, terminal, draw } = fixture(t);
	editor.setText("abc def");
	draw();
	terminal.drag(1, 1, 3);
	let calls = 0;
	const replacement = () => { calls++; };
	editor.onAction("app.tools.expand", () => assert.fail("intercepted"));
	editor.onExtensionShortcut = data => {
		if (data !== ctrlO) return false;
		editor.onAction("app.tools.expand", replacement);
		return true;
	};
	terminal.input!(ctrlO);
	assert.equal(editor.actionHandlers.get("app.tools.expand"), replacement);
	assert.equal(highlightedText(draw()[1]!), "");
	editor.onExtensionShortcut = undefined;
	terminal.click(2, 1);
	terminal.click(2, 1);
	terminal.input!(ctrlO);
	assert.equal(calls, 1);
	assert.equal(highlightedText(draw()[1]!), "abc");
	terminal.input!("Z");
	assert.equal(editor.getText(), "Z def");
});

test("terminal-interaction: display toggle never recreates a changed or clipped selection", t => {
	const { editor, terminal, tui, draw } = fixture(t, {}, 48, 24);
	editor.setText("draft");
	editor.onAction("app.tools.expand", () => editor.setText("draft"));
	terminal.input!(ctrlA);
	terminal.input!(ctrlO);
	terminal.input!("!");
	assert.equal(editor.getText(), "draft!");
	editor.setText("first\nsecond\nthird\nfour\nfive\nsix\nlast");
	draw();
	terminal.drag(1, 1, 3);
	editor.onAction("app.tools.expand", () => { terminal.rows = 14; });
	terminal.input!(ctrlO);
	draw();
	assert.equal(tui.hasActiveSelection(), false);
	terminal.input!("!");
	assert.equal(editor.getText(), "first\nsecond\nthird\nfour\nfive\nsix\nlast!");
});

test("terminal-interaction: display toggle cannot revive a pending paste or steal a newer range", async t => {
	const { editor, terminal, draw, tui } = fixture(t);
	editor.setText("abc def");
	editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("late")); };
	editor.onAction("app.tools.expand", () => tui.requestRender());
	draw();
	terminal.drag(2, 1, 0, 0);
	terminal.input!(ctrlV);
	terminal.input!(ctrlO);
	await tick();
	assert.equal(editor.getText(), "abc def");
	assert.equal(highlightedText(draw()[1]!), "ab");
	editor.onAction("app.tools.expand", () => terminal.drag(5, 1, 7));
	terminal.input!(ctrlO);
	terminal.input!("!");
	assert.equal(editor.getText(), "abc !");
});

test("terminal-interaction: display toggle leaves an empty selection, transcript and focused overlay alone", async t => {
	const { editor, terminal, draw, tui, copied } = fixture(t);
	mountMovingDock(tui, editor);
	editor.setText("draft");
	let toggles = 0;
	editor.onAction("app.thinking.toggle", () => { toggles++; });
	draw();
	terminal.input!(ctrlT);
	assert.equal(tui.hasActiveSelection(), false);
	terminal.input!("!");
	assert.equal(editor.getText(), "draft!");
	terminal.input!(ctrlA);
	draw();
	terminal.drag(0, 0, 5);
	terminal.input!(ctrlT);
	terminal.input!(ctrlC);
	await tick();
	assert.deepEqual(copied, ["answer"]);
	const received: string[] = [];
	const overlay = tui.showOverlay({
		render: () => ["menu"],
		invalidate() {},
		handleInput(data: string) { received.push(data); },
	});
	t.after(() => overlay.hide());
	draw();
	terminal.input!(ctrlT);
	assert.deepEqual(received, [ctrlT]);
	assert.equal(toggles, 2);
});

for (const key of [ctrlC, ctrlX, "!"]) {
	test("terminal-interaction: transcript drag supersedes Ctrl+A before repaint " + JSON.stringify(key), async (t) => {
		const { editor, tui, terminal, draw, copied } = fixture(t);
		const chat = new ScrollView(new Text("answer", 0, 0), { primary: true });
		tui.setLayoutRoot(new VStack([{ component: chat, basis: 4 }, editor]));
		editor.setText("unsent draft");
		editor.handleInput(ctrlA);
		draw();
		terminal.drag(0, 0, 5);
		editor.handleInput(key);
		await tick();
		assert.equal(editor.getText(), key === "!" ? "unsent draft!" : "unsent draft");
		assert.deepEqual(copied, key === ctrlC ? ["answer"] : []);
	});
}

for (const chips of [false, true]) {
	test("terminal-interaction: clipped dock uses the painted row exactly once, chips=" + chips, async (t) => {
		const { editor, tui, terminal, draw, copied } = fixture(t, {}, 64);
		if (chips) t.after(installEditorPathChips(pathTheme));
		const dock = new Container();
		dock.addChild(editor);
		tui.setLayoutRoot(new VStack([{ component: dock, basis: 3, shrink: 0 }]));
		const lines = [image, "one", "two", "three", "four", "five", "six"];
		editor.setText(lines.join("\n"));
		// Editor scrolls by two; the dock clips three further rows (including its border).
		assert.deepEqual(draw().slice(0, 3).map((row) => stripTerminalSequences(row).trim()), ["four", "five", "six"]);
		terminal.drag(1, 0, 4);
		editor.handleInput(ctrlX);
		await tick();
		assert.deepEqual(copied, ["four"]);
		lines[4] = "";
		assert.equal(editor.getText(), lines.join("\n"));
		editor.setText(lines.join("\n"));
		draw();
		terminal.click(2, 1);
		assert.deepEqual(editor.getCursor(), { line: 5, col: 1 });
		tui.setLayoutRoot(dock);
		draw();
		terminal.drag(1, 1, 3);
		editor.handleInput("Z");
		lines[2] = "Z";
		assert.equal(editor.getText(), lines.join("\n"));
	});
}

// Inspect the composed frame, not just the logical range returned for editing.
function highlightedText(row: string): string {
	const inverse = /\x1b\[7m(.*?)\x1b\[27m/g;
	return [...row.matchAll(inverse)].map((part) => stripTerminalSequences(part[1]!)).join("");
}

for (const { name, input, width, drag, expected } of [
	{ name: "soft wrap", input: "abcdefghijklm", width: 12, drag: [8, 1, 3, 2], expected: "hijklm" },
	{ name: "reverse hard break", input: "  A  \n  B  ", width: 32, drag: [5, 2, 1, 1], expected: "  A  \n  B  " },
	{ name: "only spaces", input: "A   B", width: 32, drag: [2, 1, 4, 1], expected: "   " },
	{ name: "folded path", input: "中 " + image + " end", width: 48, drag: [6, 1, 8, 1], expected: image },
	{ name: "wrapped paste", input: "", width: 14, drag: [2, 2, 3, 2], expected: "x".repeat(1001) },
] as const) {
	test("terminal-interaction: automatic copy matches Ctrl+C for " + name, async t => {
		const { editor, terminal, draw, tui, copied } = fixture(t, {}, width);
		if (name === "folded path" || name === "reverse hard break") {
			t.after(installEditorPathChips(pathTheme));
			t.after(patchSelectionCopy());
		}
		tui.setCopyOnSelect(true);
		editor.setText(input);
		if (!input) terminal.input!(bracketed(expected));
		draw();
		const read = Reflect.get(tui, "getActiveSelectionText");
		const [x, y, toX, toY] = drag;
		terminal.drag(x, y, toX, toY);
		await tick();
		assert.equal(Reflect.get(tui, "getActiveSelectionText"), read);
		assert.ok(draw().some(row => highlightedText(row).length > 0), "release preserves native highlighting");
		assert.deepEqual(copied, [expected]);
		terminal.input!(ctrlC);
		await tick();
		assert.deepEqual(copied, [expected, expected]);
	});
}

test("terminal-interaction: automatic copy ignores only padding across a soft break", async t => {
	const { editor, terminal, tui, draw, copied } = fixture(t, {}, 12);
	editor.setText("abcdefg hijklm");
	tui.setCopyOnSelect(true);
	draw();
	terminal.drag(9, 1, 0, 2);
	await tick();
	assert.deepEqual(copied, []);
});

test("terminal-interaction: automatic copy uses the final release point and respects Pi's switch", async t => {
	const { editor, terminal, tui, draw, copied } = fixture(t);
	editor.setText("abc  def");
	draw();
	terminal.drag(1, 1, 5);
	assert.deepEqual(copied, []);
	tui.setCopyOnSelect(true);
	terminal.input!("\x1b[<0;2;2M");
	terminal.input!("\x1b[<32;3;2M");
	terminal.input!("\x1b[<0;6;2m");
	await tick();
	assert.deepEqual(copied, ["abc  "]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "Zdef");
});

test("terminal-interaction: automatic copy after a stationary reflow release uses the logical span", async t => {
	const { terminal, editor, tui, copied, draw } = fixture(t, {}, 32);
	tui.setCopyOnSelect(true);
	editor.setText("12345678中甲乙尾");
	draw();
	terminal.input!("\x1b[<0;11;2M");
	terminal.input!("\x1b[<32;14;2M");
	terminal.columns = 12;
	draw();
	terminal.input!("\x1b[<0;14;2m");
	await tick();
	assert.deepEqual(copied, ["中甲乙"]);
});

test("terminal-interaction: automatic copy keeps Pi failure feedback without touching a newer drag", async t => {
	let finish!: (result: string) => void;
	const pending = new Promise<string>(resolve => { finish = resolve; });
	const { terminal, editor, tui, copied, draw } = fixture(t, {}, 48, 14, () => pending);
	const flash = t.mock.method(tui, "flash");
	tui.setCopyOnSelect(true);
	editor.setText("abc  def");
	draw();
	terminal.drag(1, 1, 5);
	tui.setCopyOnSelect(false);
	terminal.drag(6, 1, 8);
	finish("synthetic clipboard failure");
	await tick();
	assert.equal(flash.mock.calls.at(-1)?.arguments[0], "synthetic clipboard failure");
	assert.deepEqual(copied, ["abc  "]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "abc  Z");
});

test("terminal-interaction: automatic copy leaves transcript and overlay text to Pi", async t => {
	const { editor, terminal, tui, draw, copied } = fixture(t);
	tui.setCopyOnSelect(true);
	mountMovingDock(tui, editor);
	editor.setText("answer  hidden");
	draw();
	terminal.drag(0, 0, 5);
	await tick();
	assert.deepEqual(copied, ["answer"]);
	tui.setLayoutRoot(editor);
	const overlay = tui.showOverlay(new Text("POP", 0, 0), { row: 1, col: 5, width: 3, nonCapturing: true });
	t.after(() => overlay.hide());
	assert.match(stripTerminalSequences(draw()[1]!), /POP/);
	terminal.drag(1, 1, 9);
	await tick();
	assert.equal(copied.length, 2);
	assert.match(copied[1]!, /POP/);

	// The overlay can be dismissed by a mouse handler before the redraw.
	// Pi still selects the frame that contained the popup.
	assert.match(stripTerminalSequences(draw()[1]!), /POP/);
	overlay.hide();
	terminal.drag(1, 1, 9);
	await tick();
	assert.equal(copied.length, 3);
	assert.match(copied[2]!, /POP/);
});

test("terminal-interaction: automatic copy never claims a drag crossing the editor's side edge", async t => {
	const { editor, terminal, tui, draw, copied } = fixture(t);
	tui.setCopyOnSelect(true);
	editor.setText("abc");
	tui.setLayoutRoot(new HStack([
		{ component: editor, basis: 12, shrink: 0 },
		{ component: new Text("top\nOTHER", 0, 0), grow: 1 },
	]));
	assert.match(stripTerminalSequences(draw()[1]!), /OTHER/);
	terminal.drag(1, 1, 16);
	await tick();
	assert.equal(copied.length, 1);
	assert.match(copied[0]!, /OTHER/);
});

// The pointer's final column on a horizontal rule is irrelevant. Pi's raw
// character anchor is inclusive, including on an upward (reverse) drag.
for (const { name, input, width = 48, x, y, border, expected, result } of [
	{ name: "up", input: "abcd", x: 2, y: 1, border: 0, expected: "ab", result: "Zcd" },
	{ name: "down", input: "abcd  ", x: 3, y: 1, border: 2, expected: "cd  ", result: "abZ" },
	{ name: "first wide glyph", input: "中ab", x: 1, y: 1, border: 0, expected: "中", result: "Zab" },
	{ name: "multiline up", input: "one\nABCD\n尾", x: 2, y: 2, border: 0, expected: "one\nAB", result: "ZCD\n尾" },
	{ name: "multiline down", input: "one\nABCD\n尾", x: 2, y: 2, border: 4, expected: "BCD\n尾", result: "one\nAZ" },
	{ name: "narrow wrap", input: "0123456789甲乙end", width: 12, x: 3, y: 2, border: 0, expected: "0123456789甲乙", result: "Zend" },
]) {
	test("terminal-interaction: border drag limits copy, replace and undo to text: " + name, async t => {
		const { editor, terminal, tui, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" }, width);
		editor.setText(input);
		draw();
		tui.setCopyOnSelect(true);
		const drag = () => terminal.drag(x, y, border ? 0 : width - 2, border);
		drag();
		assert.deepEqual(copied, [expected]);
		assert.equal(highlightedText(draw()[border]!), "", "the rule is never selected");
		terminal.input!(ctrlC);
		await tick();
		assert.deepEqual(copied, [expected, expected]);
		tui.setCopyOnSelect(false);
		draw();
		drag();
		terminal.input!("Z");
		assert.equal(editor.getText(), result);
		terminal.input!("\x1a");
		assert.equal(editor.getText(), input);
	});
}

test("terminal-interaction: border scroll indicators never pull hidden rows into a replacement", t => {
	const { editor, terminal, draw } = fixture(t);
	const input = "zero\none\ntwo\nthree\nfour\nfive\nsix";
	editor.setText(input);
	assert.match(stripTerminalSequences(draw()[0]!), /↑/);
	terminal.drag(2, 2, 20, 0);
	terminal.input!(bracketed("Z"));
	assert.equal(editor.getText(), "zero\none\nZree\nfour\nfive\nsix");
	editor.setText(input);
	draw();
	for (let i = 0; i < 6; i++) terminal.input!(up);
	assert.match(stripTerminalSequences(draw()[6]!), /↓/);
	terminal.drag(2, 5, 20, 6);
	terminal.input!("Z");
	assert.equal(editor.getText(), "zero\none\ntwo\nthree\nfZ\nfive\nsix");
});

test("terminal-interaction: border drags preserve the atomic path and wrapped paste marker", t => {
	const { editor, terminal, draw, copied, tui } = fixture(t);
	t.after(installEditorPathChips(pathTheme));
	t.after(patchSelectionCopy());
	tui.setCopyOnSelect(true);
	editor.setText("AA " + image + " tail");
	draw();
	terminal.drag(6, 1, 4, 0);
	assert.deepEqual(copied, ["AA " + image]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "Z tail");

	terminal.columns = 14;
	editor.setText("");
	const payload = "x".repeat(1001);
	terminal.input!(bracketed(payload));
	terminal.input!(bracketed(" tail"));
	draw();
	const bottom = readEditorLayout(editor).rows.length + 1;
	terminal.drag(2, 2, 1, bottom);
	assert.equal(copied[1], payload + " tail");
	terminal.input!("Z");
	assert.equal(editor.getExpandedText(), "Z");
});

test("terminal-interaction: border projection uses the visible part of a soft-wrapped line", t => {
	const { editor, terminal, draw, copied, tui } = fixture(t, {}, 12);
	tui.setCopyOnSelect(true);
	const hidden = "0123456789";
	editor.setText(hidden + "abcde".repeat(10));
	assert.equal(stripTerminalSequences(draw()[1]!).trim(), "abcdeabcde");
	terminal.drag(2, 1, 5, 0);
	assert.deepEqual(copied, ["ab"]);
	terminal.input!("Z");
	assert.equal(editor.getText(), hidden + "Zcde" + "abcde".repeat(9));
});

for (const kind of ["path", "paste"]) {
	test("terminal-interaction: border drag cannot expand a clipped " + kind + " beyond the visible rows", t => {
		const { editor, terminal, draw, copied, tui } = fixture(t, {}, kind === "path" ? 8 : 14);
		tui.setCopyOnSelect(true);
		if (kind === "path") {
			t.after(installEditorPathChips(pathTheme));
			editor.setText(image);
		} else {
			terminal.input!(bracketed("x".repeat(1001)));
		}
		terminal.input!(bracketed("\nb\nc\nd\ne"));
		const rows = draw();
		assert.match(stripTerminalSequences(rows[1]!), kind === "path" ? /png/ : /chars/);
		assert.equal(stripTerminalSequences(rows[2]!).trim(), "b");
		assert.ok(readEditorLayout(editor).rows.length > 5, "the start of the atom is hidden");
		terminal.drag(1, 2, 3, 0);
		assert.deepEqual(copied, []);
		assert.equal(tui.hasActiveSelection(), false);

		// Start on the last fragment while the whole item is visible. A
		// shorter viewport hides its start, but not the raw anchor or focus.
		terminal.rows = 24;
		draw();
		tui.setCopyOnSelect(false);
		terminal.drag(1, 2, 3, 7);
		assert.ok(tui.hasActiveSelection());
		terminal.rows = 14;
		draw();
		assert.equal(tui.hasActiveSelection(), false);
	});
}

test("terminal-interaction: border motion can reverse back into the body and finish on either edge", t => {
	const { editor, terminal, draw, copied, tui } = fixture(t);
	tui.setCopyOnSelect(true);
	editor.setText("abcdef");
	draw();
	terminal.input!("\x1b[<0;4;2M");
	terminal.input!("\x1b[<32;9;1M");
	assert.equal(highlightedText(draw()[1]!), "abc");
	terminal.input!("\x1b[<32;6;2M");
	assert.equal(highlightedText(draw()[1]!), "cde");
	terminal.input!("\x1b[<0;2;3m");
	assert.deepEqual(copied, ["cdef"]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "abZ");
});

test("terminal-interaction: border at an empty final line preserves the hard break without padding", t => {
	const { editor, terminal, draw, copied, tui } = fixture(t);
	editor.setPaddingX(0);
	editor.setText("ab  \n");
	tui.setCopyOnSelect(true);
	draw();
	terminal.drag(1, 1, 15, 3);
	assert.deepEqual(copied, ["b  \n"]);
	terminal.columns = 24;
	draw();
	terminal.input!("Z");
	assert.equal(editor.getText(), "aZ");
});

test("terminal-interaction: border endpoint survives reflow and a stationary release", t => {
	const { editor, terminal, draw, tui, copied } = fixture(t, {}, 12);
	tui.setCopyOnSelect(true);
	editor.setText("abcdefghijklm");
	draw();
	terminal.input!("\x1b[<0;10;2M");
	terminal.input!("\x1b[<32;2;4M");
	assert.equal(highlightedText(draw()[3]!), "");
	terminal.columns = 24;
	assert.equal(highlightedText(draw()[1]!), "ijklm");
	terminal.input!("\x1b[<0;2;4m");
	assert.deepEqual(copied, ["ijklm"]);
	terminal.input!("Z");
	assert.equal(editor.getText(), "abcdefghZ");
});

test("terminal-interaction: border ownership excludes a clipped neighbor, popup and a press on the rule", t => {
	const { editor, tui, terminal, draw, copied } = fixture(t);
	tui.setCopyOnSelect(true);
	const dock = new Container();
	dock.addChild(editor);
	tui.setLayoutRoot(new VStack([{ component: new Text("answer", 0, 0), basis: 1 }, { component: dock, basis: 3 }]));
	editor.setText("zero\none\ntwo\nthree\nfour\nfive\nsix");
	assert.equal(stripTerminalSequences(draw()[1]!).trim(), "four");
	terminal.drag(2, 2, 0, 0);
	assert.match(copied[0]!, /^answer/);
	tui.setLayoutRoot(editor);
	editor.setText("draft");
	draw();
	const cursor = editor.getCursor();
	terminal.click(3, 0);
	assert.deepEqual(editor.getCursor(), cursor);
	terminal.drag(2, 0, 3, 1);
	assert.match(copied[1]!, /─/);
	const overlay = tui.showOverlay(new Text("POP", 0, 0), { row: 2, col: 0, width: 3, nonCapturing: true });
	t.after(() => overlay.hide());
	draw();
	terminal.drag(2, 1, 2, 2);
	assert.match(copied[2]!, /POP/);
	overlay.hide();
	tui.setLayoutRoot(new HStack([
		{ component: editor, basis: 12, shrink: 0 },
		{ component: new Text("SIDE", 0, 0), grow: 1 },
	]));
	draw();
	terminal.drag(2, 1, 12, 0);
	assert.match(copied[3]!, /^SIDE/);
});

test("terminal-interaction: reflow keeps the exact occurrence across a width round trip", async t => {
	const { editor, terminal, draw, copied } = fixture(t, {}, 18);
	editor.setText("aaaaaaaaaaXYbbbbCDxx");
	draw();
	terminal.drag(1, 2, 2);
	terminal.columns = 12;
	assert.equal(highlightedText(draw()[2]!), "CD");
	terminal.input!(ctrlC);
	await tick();
	assert.deepEqual(copied, ["CD"]);

	editor.setText("aaaaaaaaaaCDbbbbCDxx");
	draw();
	terminal.drag(8, 2, 7);
	terminal.columns = 18;
	assert.equal(highlightedText(draw()[2]!), "CD");
	terminal.input!("Z");
	assert.equal(editor.getText(), "aaaaaaaaaaCDbbbbZxx");
});

test("terminal-interaction: rejoining soft rows preserves a one-cell drag but never turns padding into text", t => {
	const { editor, tui, terminal, draw } = fixture(t, {}, 12);
	editor.setText("abcdefg hijklm");
	draw();
	// The first visual row ends with the space after g. The two cells
	// beyond it are padding, not the h and i of the next visual row.
	terminal.drag(9, 1, 10);
	terminal.columns = 24;
	draw();
	assert.equal(tui.hasActiveSelection(), false);
	terminal.columns = 12;
	draw();
	terminal.drag(8, 1, 9);
	terminal.columns = 24;
	draw();
	terminal.input!("Z");
	assert.equal(editor.getText(), "abcdefgZhijklm");
});

test("terminal-interaction: reflow maps both cells of Chinese text and preserves a newly wrapped selection", t => {
	const { editor, terminal, draw } = fixture(t, {}, 32);
	editor.setText("12345678中甲乙尾");
	draw();
	terminal.drag(10, 1, 13); // Second cell of 中 through the first cell of 乙.
	terminal.columns = 12;
	const rows = draw();
	assert.equal(highlightedText(rows[1]!).trimEnd(), "中");
	// Pi highlights from screen column zero on continuation rows. The
	// padding is visible in the frame but must never enter the buffer range.
	assert.equal(highlightedText(rows[2]!), " 甲乙");
	terminal.input!(bracketed("新"));
	assert.equal(editor.getText(), "12345678新尾");
});

function mountMovingDock(tui: TuiAltScreen, editor: Editor) {
	const chat = new ScrollView(new Text("answer", 0, 0), { primary: true });
	const dock = new Container();
	dock.addChild(editor);
	tui.setLayoutRoot(new VStack([{ component: chat, basis: 0, grow: 1 }, dock]));
}

test("terminal-interaction: moving the dock keeps the selected line for cut and a fresh drag", async t => {
	const { editor, tui, terminal, draw, copied } = fixture(t);
	mountMovingDock(tui, editor);
	editor.setText("first\nsecond\nthird");
	draw();
	terminal.drag(1, 11, 3);
	terminal.rows--;
	assert.equal(highlightedText(draw()[10]!), "sec");
	terminal.input!(ctrlX);
	await tick();
	assert.deepEqual(copied, ["sec"]);
	assert.equal(editor.getText(), "first\nond\nthird");
	draw();
	terminal.drag(3, 9, 1);
	terminal.input!("Z");
	assert.equal(editor.getText(), "Zst\nond\nthird");
});

test("terminal-interaction: reflow before mouse-up keeps the drag anchor for further motion", t => {
	const { editor, terminal, draw } = fixture(t, {}, 18);
	editor.setText("aaaaaaaaaaXYbbbbCDxx");
	draw();
	terminal.input!("\x1b[<0;2;3M");
	terminal.input!("\x1b[<32;3;3M");
	terminal.columns = 12;
	assert.equal(highlightedText(draw()[2]!), "CD");
	terminal.input!("\x1b[<32;10;3M");
	terminal.input!("\x1b[<0;10;3m");
	terminal.input!("\x1b[3~");
	assert.equal(editor.getText(), "aaaaaaaaaaXYbbbbx");
});

test("terminal-interaction: stationary mouse-up after reflow copies the original drag, not the former cells", async t => {
	const { editor, terminal, tui, draw, copied } = fixture(t, {}, 41);
	tui.setCopyOnSelect(true);
	editor.setPaddingX(0);
	const prefix = "a".repeat(30) + "XY" + "b".repeat(8);
	editor.setText(prefix + "CD");
	draw();
	terminal.input!("\x1b[<0;1;3M");
	terminal.input!("\x1b[<32;2;3M");
	terminal.columns = 31;
	draw();
	terminal.input!("\x1b[<0;2;3m");
	await tick();
	assert.deepEqual(copied, ["CD"]);
	terminal.input!("Z");
	assert.equal(editor.getText(), prefix + "Z");
});

test("terminal-interaction: a pending paste survives a soft wrap but not a replacement drag", async t => {
	const { editor, terminal, draw } = fixture(t, {}, 32);
	editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("new")); };
	editor.setText("12345678中甲乙尾");
	draw();
	terminal.drag(13, 1, 10);
	terminal.input!(ctrlV);
	terminal.columns = 12;
	draw();
	await tick();
	assert.equal(editor.getText(), "12345678new尾");

	draw();
	terminal.drag(1, 1, 2);
	terminal.input!(ctrlV);
	terminal.columns = 32;
	draw();
	terminal.drag(1, 1, 2);
	await tick();
	assert.equal(editor.getText(), "12345678new尾");
});

test("terminal-interaction: steady frames reuse Pi's layout and detach when the editor disappears", t => {
	const { editor, tui, terminal, draw } = fixture(t);
	editor.setText("original");
	const apply = Reflect.get(tui, "applySelection");
	let reads = 0;
	t.after(wrapMethod<Editor, [number], unknown>(editor, "getVisualLayout", (next, width) => {
		reads++;
		return next(width);
	}));
	draw();
	const baseline = reads;
	assert.ok(baseline > 0);
	terminal.drag(1, 1, 3);
	reads = 0;
	draw();
	draw();
	assert.equal(reads, 2 * baseline, "no extra full-buffer layout queries while selected");
	tui.setLayoutRoot(new Text("other\n replacement", 0, 0));
	assert.equal(highlightedText(draw()[1]!), "");
	assert.equal(tui.hasActiveSelection(), false);
	assert.equal(Reflect.get(tui, "applySelection"), apply);
});

test("terminal-interaction: clipped-out text cannot retarget native copy or a pending paste", async t => {
	const { editor, tui, terminal, draw, copied } = fixture(t, {}, 48, 24);
	editor.setText("first\nsecond\nthird\nfour\nfive\nsix\nlast");
	draw();
	terminal.drag(1, 1, 3);
	editor.onPasteImage = () => { setImmediate(() => editor.insertTextAtCursor("wrong")); };
	terminal.input!(ctrlV);
	terminal.rows = 14;
	assert.equal(highlightedText(draw()[1]!), "");
	assert.equal(tui.hasActiveSelection(), false);
	assert.equal(await tui.copyActiveSelectionToClipboard(), false);
	await tick();
	assert.deepEqual(copied, []);
	terminal.input!("!");
	assert.equal(editor.getText(), "first\nsecond\nthird\nfour\nfive\nsix\nlast!");
});

test("terminal-interaction: a folded path follows a moved dock without snapping to the previous screen", t => {
	const { editor, tui, terminal, draw } = fixture(t, {}, 72);
	t.after(installEditorPathChips(pathTheme));
	mountMovingDock(tui, editor);
	editor.setText("unrelated text\n中 " + image + " end\n" + image);
	draw();
	terminal.drag(6, 11, 8);
	terminal.rows++;
	assert.equal(highlightedText(draw()[12]!), "sample.png");
	terminal.input!("Z");
	assert.equal(editor.getText(), "unrelated text\n中 Z end\n" + image);
});

test("terminal-interaction: a rewrapped paste marker remains atomic when replaced", t => {
	const { editor, terminal, draw } = fixture(t, {}, 14);
	terminal.input!(bracketed("x".repeat(1001)));
	terminal.input!(bracketed(" tail"));
	draw();
	terminal.drag(2, 2, 3);
	terminal.columns = 48;
	draw();
	terminal.input!(bracketed("ok"));
	assert.equal(editor.getExpandedText(), "ok tail");
});

test("terminal-interaction: moving the dock leaves transcript drags and logical select-all alone", async t => {
	const { editor, tui, terminal, draw, copied } = fixture(t);
	mountMovingDock(tui, editor);
	editor.setText("unsent draft");
	draw();
	terminal.drag(0, 0, 5);
	terminal.rows--;
	draw();
	assert.ok(await tui.copyActiveSelectionToClipboard());
	assert.deepEqual(copied, ["answer"]);
	terminal.input!(ctrlA);
	terminal.columns = 10;
	draw();
	terminal.input!("Z");
	assert.equal(editor.getText(), "Z");
});

test("terminal-interaction: partial chip drags paint, copy and cut one whole path without its neighbours", async (t) => {
	const { editor, terminal, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 72);
	t.after(installEditorPathChips(pathTheme));
	const input = "甲乙 " + image + " 丙丁";
	editor.setText(input);
	draw();
	// The projected label occupies cells [6, 16). Drag entirely inside it.
	terminal.drag(8, 1, 12);
	assert.equal(highlightedText(draw()[1]!), "sample.png");
	editor.handleInput(ctrlC);
	await tick();
	assert.deepEqual(copied, [image]);
	assert.equal(editor.getText(), input);

	draw();
	terminal.drag(13, 1, 7);
	assert.equal(highlightedText(draw()[1]!), "sample.png");
	editor.handleInput(ctrlX);
	await tick();
	assert.deepEqual(copied, [image, image]);
	assert.equal(editor.getText(), "甲乙  丙丁");
	assert.deepEqual(editor.getCursor(), { line: 0, col: 3 });
	editor.handleInput("\x1a");
	assert.equal(editor.getText(), input);
});

test("terminal-interaction: only the intersected chip expands on delete, typing or bracketed paste", (t) => {
	const { editor, terminal, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 72);
	t.after(installEditorPathChips(pathTheme));
	const input = "甲乙 " + image + " 丙丁";
	for (const [from, to, key, expected] of [
		[3, 8, "\x7f", "甲 丙丁"],
		[17, 10, "\x1b[3~", "甲乙 丁"],
		[9, 11, "Z", "甲乙 Z 丙丁"],
		[11, 9, "\x1b[200~X\nY\x1b[201~", "甲乙 X\nY 丙丁"],
		[3, 5, "Z", "甲Z" + image + " 丙丁"],
	] as const) {
		editor.setText(input);
		draw();
		terminal.drag(from, 1, to);
		// Input can arrive before Pi repaints the selection.
		editor.handleInput(key);
		assert.equal(editor.getText(), expected);
		editor.handleInput("\x1a");
		assert.equal(editor.getText(), input);
	}
});

test("terminal-interaction: reverse multiline drag snaps both paths, including equal names", async (t) => {
	const { editor, terminal, draw, copied } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 72);
	t.after(installEditorPathChips(pathTheme));
	const other = image.replace("project", "second");
	const input = "甲 " + image + " 尾\n中 " + other + " 末";
	editor.setText(input);
	draw();
	terminal.drag(7, 2, 6, 1);
	const rows = draw();
	assert.equal(highlightedText(rows[1]!).trimEnd(), "sample.png 尾");
	assert.equal(highlightedText(rows[2]!).trimStart(), "中 sample.png");
	editor.handleInput(ctrlX);
	await tick();
	assert.deepEqual(copied, [image + " 尾\n中 " + other]);
	assert.equal(editor.getText(), "甲  末");
	editor.handleInput("\x1a");
	assert.equal(editor.getText(), input);
});

test("terminal-interaction: selecting a visible fragment includes the scrolled-off part of the chip", async (t) => {
	const { editor, terminal, draw, copied } = fixture(t, {}, 16);
	t.after(installEditorPathChips(pathTheme));
	const path = image.replace("sample", "abcdefghij".repeat(12));
	editor.setText(path);
	const frame = draw();
	assert.ok(readEditorLayout(editor).rows.length > 5);
	assert.equal(decodePathHref(getOsc8LinkAtColumn(frame[2]!, 3)), path);
	terminal.drag(3, 2, 5);
	editor.handleInput(ctrlX);
	await tick();
	assert.deepEqual(copied, [path]);
	assert.equal(editor.getText(), "");
});

test("terminal-interaction: clicking a folded label still expands it for character-level edits", (t) => {
	const { editor, terminal, draw } = fixture(t, { "tui.editor.undo": "ctrl+z" }, 72);
	t.after(installEditorPathChips(pathTheme));
	const input = "中 " + image + " end";
	editor.setText(input);
	assert.equal(stripTerminalSequences(draw()[1]!).trim(), "中 sample.png end");
	terminal.click(6, 1);
	assert.equal(stripTerminalSequences(draw()[1]!).trim(), input);
	const label = 4 + image.indexOf("sample");
	terminal.drag(label + 3, 1, label + 1);
	assert.equal(highlightedText(draw()[1]!), "amp");
	editor.handleInput("Z");
	assert.equal(editor.getText(), input.replace("sample", "sZle"));
	editor.handleInput("\x1a");
	assert.equal(editor.getText(), input);
});
