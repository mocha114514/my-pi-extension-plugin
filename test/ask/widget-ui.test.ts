import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionContext, KeybindingsManager as AppKeys, Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	getKeybindings,
	KeybindingsManager,
	rgbColor,
	setKeybindings,
	stripTerminalSequences,
	styleText,
	TuiAltScreen,
	TuiMainScreen,
	TUI_KEYBINDINGS,
	visibleWidth,
	VStack,
	type Component,
	type Terminal,
	type TUI,
	type TuiInputListener,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { AskCard } from "../../mpep/shared/ask.ts";

// Keep translation lookup away from the user's actual settings. No directory is created.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `ask-ui-${randomUUID()}`);
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { CustomEditor } = await import("@earendil-works/pi-coding-agent");
const { createEditorBorder } = await import("../../mpep/shared/editor/border.ts");
const { AskPanel } = await import("../../mpep/ask/panel.ts");
const { installAskWidget } = await import("../../mpep/ask/widget.ts");

const theme = {
	fg: (_color: string, text: string) => text,
	colors: { muted: rgbColor(90, 95, 100), accent: rgbColor(150, 220, 255) },
	style: (text: string, style: Parameters<typeof styleText>[1]) => styleText(text, style, "truecolor"),
} as unknown as Theme;
const first: AskCard = { questionId: "one", question: "Choose a path", options: ["North", "South"] };
const second: AskCard = { questionId: "two", question: "What else?", options: [] };
const F6 = "\x1b[17~";

class MemoryTerminal implements Terminal {
	columns = 76;
	rows = 20;
	kittyProtocolActive = false;
	send: (data: string) => void = () => {};
	start(send: (data: string) => void) { this.send = send; }
	stop() {}
	async drainInput() {}
	write() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
}

/** Use Pi's real focus and SGR mouse dispatch, but no process terminal or model. */
function fixture(t: TestContext, regular = false) {
	const terminal = new MemoryTerminal();
	const tui = regular ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const identity = (text: string) => text;
	const editor = new CustomEditor(tui, {
		borderColor: identity,
		selectList: {
			selectedPrefix: identity, selectedText: identity, description: identity,
			scrollInfo: identity, noMatch: identity,
		},
	}, { matches: () => false } as unknown as AppKeys, { embedWorkingStatus: true });
	const widgets = new Container();
	// Pi's dock lays out the whole editor container as a single leaf, not the editor itself.
	const editorSlot = new Container();
	editorSlot.addChild({ render: () => ["prefix"], invalidate() {} });
	editorSlot.addChild(editor);
	const root = new VStack([
		{ component: new Container(), grow: 1, basis: 0 },
		{ component: widgets },
		{ component: editorSlot, minSize: 3 },
	]);
	tui.addChild(root);
	if (tui instanceof TuiAltScreen) tui.setLayoutRoot(root);
	tui.setFocus(editor);
	let listenerCount = 0;
	const errors: string[] = [];
	const ctx = { mode: "tui", hasUI: true, ui: {
		theme,
		setWidget(_key: string, factory?: (host: TUI) => Component) {
			widgets.clear();
			if (factory) widgets.addChild(factory(tui));
		},
		onTerminalInput(listener: TuiInputListener) {
			listenerCount++;
			const off = tui.addInputListener(listener);
			return () => { listenerCount--; off(); };
		},
		notify(message: string) { errors.push(message); },
	} } as unknown as ExtensionContext;
	const pending: AskCard[] = [];
	const answers: [string, string][] = [];
	let widget: ReturnType<typeof installAskWidget> | undefined;
	const mount = (beforeConfirm?: () => void) => {
		widget = installAskWidget(ctx, () => pending, (id, answer) => {
			beforeConfirm?.();
			answers.push([id, answer]);
			pending.shift();
			widget!.changed();
		});
		return widget;
	};
	tui.start();
	t.after(() => {
		widget?.dispose();
		tui.stop();
	});
	function frame() {
		tui.renderNow();
		const lines = tui instanceof TuiAltScreen ? tui.getScreenLines() : root.render(terminal.columns);
		return lines.map(stripTerminalSequences);
	}
	function click(text: string, dx = 0) {
		const lines = frame();
		const y = lines.findIndex(line => line.includes(text));
		assert.ok(y >= 0, `Missing ${text}:\n${lines.join("\n")}`);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(text))) + dx;
		terminal.send(`\x1b[<0;${x + 1};${y + 1}M`);
		terminal.send(`\x1b[<0;${x + 1};${y + 1}m`);
	}
	return { tui, terminal, editor, pending, answers, mount, frame, click, errors, listeners: () => listenerCount };
}

for (const listFirst of [false, true]) {
	test(`Ask and List have disjoint border hits with List mounted ${listFirst ? "first" : "last"}`, t => {
		const f = fixture(t);
		let clicks = 0;
		const list = createEditorBorder(f.tui, {
			position: "right", label: () => "\x1b[36mlist\x1b[39m", onClick: () => { clicks++; },
		});
		const idle = createEditorBorder(f.tui, { position: "idle-left", label: () => "cooking" });
		const bottom = createEditorBorder(f.tui, { position: "bottom-right", label: () => "roster" });
		t.after(() => { list.dispose(); idle.dispose(); bottom.dispose(); });
		idle.sync();
		bottom.sync();
		if (listFirst) list.sync();
		const widget = f.mount();
		if (!listFirst) list.sync();
		assert.match(f.frame().join("\n"), /cooking.*─ ask ── list ──/);
		f.click("ask ── list", 5);
		assert.equal(f.tui.hasOverlay(), false);
		f.click("list", 3);
		assert.equal(clicks, 1);
		f.click("ask ── list");
		assert.match(f.frame().join("\n"), /No pending questions/);
		f.click("ask ── list");
		assert.equal(f.tui.hasOverlay(), false);
		f.pending.push(first);
		widget.changed();
		f.click("ask 1 ── list", 4);
		assert.equal(f.tui.hasOverlay(), false);
		assert.equal(clicks, 1);
		widget.dispose();
		assert.match(f.frame().join("\n"), /roster/);
		f.click("list");
		assert.equal(clicks, 2);
		assert.doesNotMatch(f.frame().join("\n"), /ask/);
	});
}

test("auto-open leaves the prompt alone; clicks select, confirm advances, zero rearms the next batch", t => {
	const f = fixture(t);
	const widget = f.mount();
	f.frame();
	f.pending.push(first);
	widget.changed();
	assert.ok(f.tui.hasOverlay());
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	f.terminal.send("x");
	f.click("B. South");
	assert.equal(f.answers.length, 0);
	f.click("─ ask 1 ──", 2);
	f.pending.push(second);
	widget.changed();
	assert.equal(f.tui.hasOverlay(), false);
	assert.equal(f.editor.focused, true);
	f.click("─ ask 2 ──", 2);
	assert.match(f.frame().join("\n"), /● B\. South/);
	f.click("[ Confirm ]");
	assert.deepEqual(f.answers, [["one", "South"]]);
	f.click("Type your answer");
	f.terminal.send("自填");
	f.terminal.send("z");
	f.terminal.send("\x1b[D");
	f.click("─ ask 1 ──", 2);
	f.terminal.send("y");
	f.click("─ ask 1 ──", 2);
	f.terminal.send(F6);
	f.terminal.send("!");
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["one", "South"], ["two", "自填!z"]]);
	assert.equal(f.editor.getText(), "xy");
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	assert.equal(f.tui.hasOverlay(), false);
	f.pending.push({ ...first, questionId: "next" });
	widget.changed();
	assert.ok(f.tui.hasOverlay());
	assert.doesNotMatch(f.frame().join("\n"), /● B\. South/);
});

test("focus returns on a tiny resize; re-expansion keeps the custom draft above the nested editor", async t => {
	const f = fixture(t);
	const widget = f.mount();
	f.frame();
	f.pending.push(first);
	widget.changed();
	f.click("Type your answer");
	f.terminal.send("east");
	assert.equal(f.editor.focused, false);
	f.terminal.columns = 9;
	f.frame();
	await Promise.resolve(); // The widget repositions after Pi commits the dock layout.
	assert.equal(f.tui.hasOverlay(), false);
	assert.ok(f.editor.focused);
	f.terminal.columns = 48;
	f.editor.setText("first line\nsecond line");
	f.frame();
	await Promise.resolve();
	const lines = f.frame();
	const top = lines.findIndex(line => line.includes("─ ask 1 ──"));
	assert.ok(top > 0);
	assert.match(lines[top - 1], /\[ Confirm \]/);
	assert.match(lines.join("\n"), /east/);
	assert.ok(f.editor.focused);
	f.click("[ Confirm ]");
	assert.deepEqual(f.answers, [["one", "east"]]);
	assert.equal(f.editor.getText(), "first line\nsecond line");
});

test("regular terminals open by keyboard, skip remapped keys and keep a draft on failed confirmation", t => {
	const original = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.undo": "f6" }));
	t.after(() => setKeybindings(original));
	const f = fixture(t, true);
	let reject = true;
	f.pending.push(first, second);
	f.mount(() => { if (reject) throw new Error("rejected"); });
	assert.match(f.frame().join("\n"), /F7/);
	f.terminal.send(F6);
	assert.ok(f.editor.focused);
	const f7 = "\x1b[18~";
	f.terminal.send(f7);
	f.terminal.send("\r");
	assert.equal(f.answers.length, 0);
	f.terminal.send("a");
	f.terminal.send("\r");
	assert.equal(f.errors.length, 1);
	reject = false;
	f.terminal.send("\r");
	f.terminal.send("\r");
	assert.equal(f.answers.length, 1);
	f.terminal.send("A");
	f.terminal.send("\x1b");
	assert.ok(f.editor.focused);
	assert.doesNotMatch(f.frame().join("\n"), /What else/);
	f.terminal.send(f7);
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["one", "North"], ["two", "A"]]);
	assert.ok(f.editor.focused);
});

test("wrapped rows scroll by line, retain position on append and map to the full original option", t => {
	const answers: string[] = [];
	const panel = new AskPanel({
		theme: () => theme, close() {}, confirm(_id, text) { answers.push(text); return true; },
	});
	const borderFocusStates = new Set<boolean>();
	t.mock.method(theme, "fg", (color: string, text: string) => {
		if (/^[╭╮╰╯│─]/u.test(text)) {
			assert.equal(color, "accent");
			borderFocusStates.add(panel.focused);
		}
		return text;
	});
	const card = { ...first, question: "标题\nline 2\nline 3", options: ["蓝色方向".repeat(6)] };
	panel.maxHeight = 5;
	panel.update(card, 1);
	const width = 20;
	const mouse = (type: TuiMouseEvent["type"], y: number): TuiMouseEvent => ({
		type, button: "left", x: 5, y, screenX: 5, screenY: y, width, height: 5,
		shift: false, alt: false, ctrl: false, wheelDelta: 3,
	});
	assert.equal(panel.render(width).length, 5);
	panel.handleMouse(mouse("wheel", 1));
	const scrolled = panel.render(width);
	assert.match(scrolled[1], /A\. 蓝/);
	panel.update(card, 2);
	panel.invalidate();
	assert.deepEqual(panel.render(width).slice(1, 4), scrolled.slice(1, 4));
	panel.handleMouse(mouse("click", 2));
	panel.focused = true;
	panel.handleInput("\r");
	assert.deepEqual(answers, [card.options[0]]);
	for (const size of [10, 15, 32, 72]) {
		assert.ok(panel.render(size).every(line => visibleWidth(line) <= size));
	}
	assert.deepEqual(borderFocusStates, new Set([false, true]));
});

test("one breathing timer per live batch; cleanup releases focus, listener, overlay and pending callbacks", t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"] });
	const f = fixture(t);
	const widget = f.mount();
	f.frame();
	let renders = 0;
	f.tui.requestRender = () => { renders++; };
	t.mock.timers.tick(120);
	assert.equal(renders, 0);
	f.pending.push(first);
	widget.changed();
	widget.changed();
	const start = renders;
	const label = () => f.editor.render(72)[0];
	const dim = label();
	t.mock.timers.tick(60);
	assert.equal(renders - start, 1);
	t.mock.timers.tick(1140);
	const bright = label();
	assert.notEqual(dim, bright);
	assert.equal(stripTerminalSequences(dim), stripTerminalSequences(bright));
	assert.match(stripTerminalSequences(bright), /ask 1/);
	f.pending.length = 0;
	widget.changed();
	const stopped = renders;
	t.mock.timers.tick(120);
	assert.equal(renders, stopped);
	f.pending.push(second);
	widget.changed();
	f.terminal.send(F6);
	assert.equal(f.editor.focused, false);
	widget.dispose();
	widget.dispose();
	assert.equal(f.listeners(), 0);
	assert.equal(f.editor.focused, true);
	assert.equal(f.tui.hasOverlay(), false);
	const released = renders;
	widget.changed();
	t.mock.timers.tick(120);
	assert.equal(renders, released);
});

test("an RPC context with hasUI is not a local terminal", () => {
	const ctx = { mode: "rpc", hasUI: true } as unknown as ExtensionContext;
	const noop = installAskWidget(ctx, () => assert.fail("unexpected queue read"), () => assert.fail("unexpected reply"));
	noop.changed();
	noop.dispose();
});

// The panel has one border, two choice cells and two prompt cells on the
// left, plus one border on the right. At width 22 each draft row holds 16 cells.
function openDraft(t: TestContext, card = second, columns = 22, rows = 20, regular = false) {
	const f = fixture(t, regular);
	f.terminal.columns = columns;
	f.terminal.rows = rows;
	const widget = f.mount();
	f.frame();
	f.pending.push(card);
	widget.changed();
	f.terminal.send(F6);
	if (card.options.length) f.terminal.send("\x1b[A");
	assert.ok(!f.editor.focused);
	return { ...f, widget };
}

test("custom reply grows upward, keeps the exact-width end cursor and submits spaces verbatim", t => {
	const f = openDraft(t);
	f.terminal.send("Alpha  ");
	const short = f.frame();
	const header = short.findIndex(line => line.includes("╭ ask 1 "));
	const footer = short.findIndex(line => line.includes("[ Confirm ]"));
	assert.ok(header > 0);
	assert.equal(footer, header + 3);
	assert.equal(short[footer - 1], "│● > Alpha" + " ".repeat(11) + "│");
	const exact = "Alpha  你好　Ｂ ";
	assert.equal(visibleWidth(exact), 16);
	f.terminal.send(exact.slice(7));
	const full = f.frame();
	assert.match(full[header - 1]!, /╭ ask 1 /);
	assert.equal(full[footer - 2], "│● > " + exact + "│");
	assert.equal(full[footer - 1], "│" + " ".repeat(20) + "│");
	assert.ok(f.tui instanceof TuiAltScreen);
	assert.match(f.tui.getScreenLines()[footer - 1]!, /\x1b\[7m \x1b\[27m/);
	f.terminal.send("  end  ");
	const grown = f.frame();
	assert.equal(grown[footer], short[footer]);
	assert.match(grown[footer - 1]!, /^│      end/);
	assert.equal(grown.join("").match(/●/g)?.length, 1);
	assert.ok(grown.every(line => visibleWidth(line) <= 22));
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["two", exact + "  end  "]]);
	assert.equal(f.editor.getText(), "");
});

test("clicks on the first, middle and last draft rows respect wide cells and joined graphemes", t => {
	const f = openDraft(t);
	const prefix = "ABCDEFGHIJKLMNO";
	const emoji = "👩🏽‍💻";
	const middle = "中" + emoji + "e\u0301" + "01234567890";
	assert.equal(visibleWidth(middle), 16);
	f.terminal.send(prefix + middle + "尾巴");
	const lines = f.frame();
	const start = lines.findIndex(line => line.includes(prefix));
	assert.ok(start >= 0);
	assert.equal(lines[start], "│● > " + prefix + " │");
	assert.equal(lines[start + 1], "│    " + middle + "│");
	assert.match(lines[start + 2]!, /^│    尾巴/);

	// The spare cell before a wide glyph maps to the adjacent row boundary.
	f.click(prefix, 15);
	f.terminal.send("!");
	f.click("尾巴", 3);
	f.terminal.send("加");
	f.click(emoji, 1);
	f.terminal.send("?");
	f.terminal.send("\x1b[C"); // One native Right crosses the whole joined emoji.
	f.terminal.send("~");
	f.click("[ Confirm ]");
	assert.deepEqual(f.answers, [["two", prefix + "!中?" + emoji + "~e\u030101234567890尾加巴"]]);
});

test("a long paste follows the caret, allows manual scrolling and reflows above the fixed footer", async t => {
	const f = openDraft(t, second, 24, 11);
	const chunks = Array.from({ length: 160 }, (_, i) => "row-" + String(i).padStart(3, "0") + ":0123456789");
	const value = chunks.join("") + "  END";
	f.terminal.send("\x1b[200~" + value.slice(0, 901));
	f.terminal.send(value.slice(901) + "\x1b[201~");
	const bottom = f.frame();
	const footer = bottom.findIndex(line => line.includes("[ Confirm ]"));
	assert.ok(footer > 1);
	assert.match(bottom[footer - 1]!, /  END/);
	assert.doesNotMatch(bottom.join(""), /row-000/);
	f.terminal.send("\x1b[<64;6;3M"); // wheel up inside the overlay
	const scrolled = f.frame();
	assert.doesNotMatch(scrolled.join(""), /  END/);
	assert.equal(scrolled[footer], bottom[footer]);
	f.pending.push(first);
	f.widget.changed();
	assert.deepEqual(f.frame().slice(1, footer), scrolled.slice(1, footer));
	f.terminal.send("\x1b[5~");
	const page = f.frame();
	assert.notDeepEqual(page.slice(1, footer), scrolled.slice(1, footer));
	const label = page[footer - 2]!.match(/row-\d{3}:/)?.[0];
	assert.ok(label);
	f.click(label, 3);
	f.terminal.send("!");
	assert.match(f.frame().join(""), /row!-/);
	f.terminal.send("\x01");
	assert.match(f.frame().join(""), /row-000/);
	f.terminal.send("\x05");
	assert.match(f.frame().join(""), /  END/);

	for (const width of [18, 42]) {
		f.terminal.columns = width;
		f.frame();
		await Promise.resolve();
		const resized = f.frame();
		assert.match(resized[footer]!, /\[ Confirm \]/);
		assert.match(resized[footer - 1]!, /END/);
		assert.ok(resized.every(line => visibleWidth(line) <= width));
	}
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["two", value.replace(label, label.replace("row", "row!"))]]);
	assert.match(f.frame().join(""), /Choose a path/);
});

test("wrapped drafts survive option navigation, focus changes and editing after reopening", t => {
	const f = openDraft(t, first);
	const draft = "abcdefghijklmnopsecond line";
	f.terminal.send(draft);
	f.terminal.send("\x1b[A");
	assert.match(f.frame().join(""), /● B\. South/);
	f.terminal.send("\t");
	assert.match(f.frame().join(""), /● > abcdefghijklmnop/);
	f.terminal.send("\x1b[B");
	assert.match(f.frame().join(""), /● A\. North/);
	f.click("second line", 6);
	f.terminal.send(F6);
	assert.ok(f.editor.focused);
	f.terminal.send(F6);
	f.terminal.send("!");
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["one", "abcdefghijklmnopsecond! line"]]);
});

test("regular mode wraps drafts inside its height cap and keeps Pi paste undo", t => {
	const original = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.undo": "ctrl+z" }));
	t.after(() => setKeybindings(original));
	const f = openDraft(t, second, 22, 12, true);
	f.terminal.send("prior");
	f.terminal.send("\x1b[200~" + "a".repeat(80) + "tail\x1b[201~");
	const page = f.frame();
	const top = page.findIndex(line => line.includes("╭ ask 1 "));
	const bottom = page.findIndex(line => line.includes("[ Confirm ]"));
	assert.ok(top >= 0);
	assert.equal(bottom - top + 1, 6);
	assert.match(page[bottom - 1]!, /tail/);
	f.terminal.send("\x1a");
	assert.match(f.frame().join(""), /● > prior/);
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["two", "prior"]]);
});

test("a repaint between press and release cannot turn a draft hit into the preceding option", t => {
	const f = openDraft(t, first, 22, 11);
	const value = "abcdefghijklmnop".repeat(5);
	f.terminal.send(value);
	const lines = f.frame();
	const row = lines.findIndex(line => line.includes("● > abc"));
	assert.ok(row >= 0);
	const x = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf("def")));
	const press = "\x1b[<0;" + (x + 1) + ";" + (row + 1);
	f.terminal.send(press + "M");
	f.frame(); // Moving off the end removes the cursor-only row at the bottom.
	f.terminal.send(press + "m");
	f.terminal.send("!");
	f.terminal.send("\r");
	assert.deepEqual(f.answers, [["one", "abc!" + value.slice(3)]]);
});
