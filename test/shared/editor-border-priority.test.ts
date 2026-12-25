import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { editorTheme, MemoryTerminal } from "../path-links/terminal.ts";

const root = join(tmpdir(), `mpep-editor-${randomUUID()}`);
Object.assign(process.env, { PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1" });
const { createEditorBorder } = await import("../../mpep/shared/editor/border.ts");
const { StylizedDesignEditor } = await import("../../mpep/terminal-interaction/terminal-editor-enhancer.ts");
const { reloadLanguageSettings, t: translate } = await import("../../mpep/shared/i18n/index.ts");

function fixture(t: TestContext, locale: string, regular = false) {
	process.env.LANGUAGE = process.env.LC_ALL = locale;
	reloadLanguageSettings();
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new MemoryTerminal(96, 14);
	const tui = regular ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const repaint = t.mock.method(tui, "requestRender", () => {});
	if (tui instanceof TuiAltScreen) t.mock.method(tui, "flash", () => {});

	// Only this synthetic token can arm a warning. No terminal input or exit action is installed.
	const keys = ["ctrl+c"];
	const bindings = {
		getKeys: (action: string) => action === "app.clear" ? keys : [],
		matches: (data: string, action: string) => data === "fixture:warn" && action === "app.clear",
	} as unknown as KeybindingsManager;
	const makeEditor = () => new StylizedDesignEditor(tui, editorTheme, bindings, { embedWorkingStatus: true });
	const editor = makeEditor();
	tui.addChild(editor);
	const clicks: string[] = [];
	const ask = { text: regular ? "ask F6" : "ask" };
	const label = (text: string) => `\x1b[36m${text}\x1b[39m`;
	// Deliberately register out of display order. Ask and List keep their old options.
	const borders = [
		createEditorBorder(tui, {
			position: "right", label: () => regular ? "" : label("list"), onClick: () => clicks.push("list"),
		}),
		createEditorBorder(tui, {
			position: "right", order: -2, priority: -1, label: () => label("btw"), onClick: () => clicks.push("btw"),
		}),
		createEditorBorder(tui, {
			position: "right", order: -1, label: () => label(ask.text), onClick: () => clicks.push("ask"),
		}),
	];
	for (const border of borders) assert.ok(border.sync());
	t.after(() => {
		for (const border of borders) border.dispose();
		editor.dispose();
	});
	const top = (width: number) => {
		terminal.columns = width;
		const line = stripTerminalSequences(editor.render(width)[0]!);
		assert.equal(visibleWidth(line), width);
		return line;
	};
	const click = (x: number) => editor.handleMouse({
		type: "click", button: "left", x, y: 0, screenX: x, screenY: 0,
		width: terminal.columns, height: 3, shift: false, alt: false, ctrl: false,
	});
	const warn = () => editor.handleInput("fixture:warn");
	return { editor, makeEditor, tui, borders, top, click, clicks, ask, keys, warn, repaint };
}

function column(line: string, text: string) {
	const index = line.indexOf(text);
	assert.notEqual(index, -1);
	return visibleWidth(line.slice(0, index));
}

test("a 40-cell regular border keeps the full Chinese warning and restores labels on timeout", t => {
	const f = fixture(t, "zh-CN", true);
	f.editor.setText("preserve this input");
	assert.match(f.top(40), /─ btw ── ask F6 ──$/);
	f.warn();
	const full = translate("editor.exitBorder", { key: "Ctrl+C" }).trim();
	assert.ok(f.top(40).includes(full));
	assert.doesNotMatch(f.top(40), /ask|btw/);
	assert.match(f.top(90), /退出.*ESC.* btw ── ask F6 ──$/);
	assert.ok(f.top(40).includes(full));
	t.mock.timers.tick(2999);
	assert.ok(f.top(40).includes(full));
	const requests = f.repaint.mock.callCount();
	t.mock.timers.tick(1);
	assert.ok(f.repaint.mock.callCount() > requests);
	assert.match(f.top(40), /─ btw ── ask F6 ──$/);
	assert.equal(f.editor.getText(), "preserve this input");
});

for (const [locale, binding, key, short] of [
	["zh-CN", "ctrl+c", "Ctrl+C", "再按 Ctrl+C 退出"],
	["en", "alt+x", "Alt+X", "Press Alt+X again to exit"],
]) {
	test(`warning chooses a whole ${locale} phrase before allocating buttons, including without contributors`, t => {
		const f = fixture(t, locale);
		f.keys[0] = binding;
		f.warn();
		const full = translate("editor.exitBorder", { key }).trim();
		const size = visibleWidth(short);
		assert.ok(f.top(40).includes(locale === "en" ? short : full));
		assert.ok(f.top(96).includes(full));
		assert.equal(f.top(visibleWidth(full)), full);
		assert.ok(f.top(visibleWidth(full) - 1).includes(short));
		assert.equal(f.top(size), short);
		for (const width of [1, 5, size - 1]) assert.equal(f.top(width), "─".repeat(width));
		assert.match(f.top(96), / btw ── ask ── list ──$/);
		for (const border of f.borders) border.dispose();
		assert.equal(f.top(size), short);
		assert.ok(f.top(96).includes(full));
	});
}

test("button admission is independent of display order and hit ranges follow the painted cells", t => {
	const f = fixture(t, "zh-CN");
	f.ask.text = "ask 12";
	assert.match(f.top(30), / btw ── ask 12 ── list ──$/);
	assert.match(f.top(29), /^─+ ask 12 ── list ──$/);
	assert.match(f.top(22), /^─+ ask 12 ──$/);
	assert.equal(f.top(11), "─".repeat(11));

	f.warn();
	const line = f.top(90);
	for (const token of ["btw", "ask 12", "list"]) {
		const start = column(line, token);
		f.click(start);
		f.click(start + visibleWidth(token) - 1);
	}
	assert.deepEqual(f.clicks, ["btw", "btw", "ask", "ask", "list", "list"]);
	assert.match(f.top(56), /退出.*ESC.* ask 12 ── list ──$/);
	assert.match(f.top(55), /退出.*ESC.* ask 12 ──$/);
	t.mock.timers.tick(3000);
	const normal = f.top(90);
	f.click(column(normal, "ask") - 1);
	f.click(column(normal, "ask") + 6);
	assert.equal(f.clicks.length, 6);
});

test("hidden targets disappear on the same row and button hits leave the editor selection alone", t => {
	const f = fixture(t, "zh-CN");
	f.editor.setText("甲abc");
	const before = f.top(40);
	f.warn();
	const narrow = f.top(40);
	assert.ok(narrow.includes("退出"));
	assert.doesNotMatch(narrow, /btw|ask|list/);
	f.click(column(before, "list"));
	assert.deepEqual(f.clicks, []);

	// Model an existing selection without sending any terminal shortcut.
	const selection = { anchorLine: 0, anchorCol: 0, focusLine: 0, focusCol: 2 };
	Reflect.set(f.editor, "internalSelection", selection);
	const restored = f.top(40);
	f.click(column(restored, "ask"));
	assert.deepEqual(f.clicks, ["ask"]);
	assert.equal(Reflect.get(f.editor, "internalSelection"), selection);
	assert.equal(f.editor.getText(), "甲abc");
});

test("scroll and busy status recover after a warning; rebind and disposal leave no old targets", t => {
	const f = fixture(t, "en");
	f.editor.setText("1\n2\n3\n4\n5\n6");
	const busy = { renderInBorder: () => "working", renderSpinnerInBorder: () => "*" };
	Reflect.set(f.editor, "workingStatusIndicator", busy);
	assert.match(f.top(96), /working.*↑ 1 more.* btw ── ask ── list ──$/);
	assert.match(f.top(28), /↑ 1 more/);
	f.warn();
	assert.ok(f.top(96).includes("Press Ctrl+C again to exit"));
	t.mock.timers.tick(3000);
	const restored = f.top(96);
	assert.match(restored, /working.*↑ 1 more.* btw ── ask ── list ──$/);
	assert.equal(Reflect.get(f.editor, "workingStatusIndicator"), busy);

	const replacement = f.makeEditor();
	t.after(() => replacement.dispose());
	f.tui.addChild(replacement);
	for (const border of f.borders) assert.ok(border.sync());
	f.click(column(restored, "btw"));
	assert.deepEqual(f.clicks, []);
	assert.doesNotMatch(f.top(96), /btw|ask|list/);
	assert.match(stripTerminalSequences(replacement.render(96)[0]!), / btw ── ask ── list ──$/);
	for (const border of f.borders) border.dispose();
	assert.doesNotMatch(stripTerminalSequences(replacement.render(96)[0]!), /btw|ask|list/);
});
