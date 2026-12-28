import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionContext, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container,
	stripTerminalSequences,
	TuiAltScreen,
	TuiMainScreen,
	visibleWidth,
	VStack,
	type Component,
	type TUI,
	type TuiInputListener,
} from "@earendil-works/pi-tui";
import { setEditorStatusSlot } from "../../mpep/shared/editor/status-row.ts";
import { claimPopup, hasPopup, isPopupRoot } from "../../mpep/shared/exclusive-popup.ts";
import { getShortcutHintMode, setShortcutHintMode } from "../../mpep/shared/interaction/hints.ts";
import type { Instance, InstancePool } from "../../mpep/subagent/pool.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "../path-links/terminal.ts";

// Load Pi and the extension only after isolating preferences. No session or subprocess is created.
const root = join(tmpdir(), `subagent-widget-${randomUUID()}`);
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1",
	LANGUAGE: "en", LC_ALL: "en_US.UTF-8",
});
const { CustomEditor } = await import("@earendil-works/pi-coding-agent");
const { installSubagentWidget } = await import("../../mpep/subagent/ui/widget.ts");

const F5 = "\x1b[15~";
const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const HOME = "\x1b[H";
const END = "\x1b[F";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

/** Exercise Pi's real focus stack, listener routing, widget layout and overlay composition. */
function fixture(t: TestContext, mode: "regular" | "fullscreen", count = 22) {
	const previous = getShortcutHintMode();
	setShortcutHintMode("auto");
	const terminal = new MemoryTerminal(80, 24);
	const tui = mode === "regular" ? new TuiMainScreen(terminal)
		: new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false, wheelScrollLines: 2 });
	const widgets = new Container();
	const dock = new Container();
	const makeEditor = () => new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	const editor = makeEditor();
	editor.setText("unsent draft");
	editor.onSubmit = () => assert.fail("panel input submitted the draft");
	dock.addChild(editor);
	tui.addChild(widgets);
	tui.addChild(dock);
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([{ component: new Container(), basis: 0, grow: 1 }, widgets, dock]));
	}
	tui.setFocus(editor);

	const items = Array.from({ length: 22 }, (_, i) => ({
		meta: { id: `worker-${i + 1}`, status: "running", model: "provider/model" },
	}) as Instance);
	const changes = new Set<() => void>();
	const pool = {
		list: () => items.slice(0, count),
		listTransition: () => undefined,
		onChange(listener: () => void) {
			changes.add(listener);
			return () => changes.delete(listener);
		},
	} as unknown as InstancePool;
	let listeners = 0;
	const ctx = {
		hasUI: true, mode: "tui",
		ui: {
			theme: pathTheme(),
			onTerminalInput(listener: TuiInputListener) {
				listeners++;
				const off = tui.addInputListener(listener);
				return () => { listeners--; off(); };
			},
			setWidget(_key: string, create?: (host: TUI) => Component) {
				widgets.clear();
				if (create) widgets.addChild(create(tui));
			},
		},
	} as unknown as ExtensionContext;
	let widget = installSubagentWidget(ctx, pool);
	const model = setEditorStatusSlot(ctx.ui, "right", () => ({ render: () => ["model-slot"], invalidate() {} }));
	t.after(() => {
		widget.dispose();
		model.dispose();
		tui.stop();
		setShortcutHintMode(previous);
		assert.equal(listeners, 0);
		assert.equal(changes.size, 0);
	});
	tui.start();

	function frame() {
		tui.renderNow();
		const lines = tui instanceof TuiAltScreen ? tui.getScreenLines() : tui.captureRenderState().previousLines;
		return lines.map(stripTerminalSequences).join("\n");
	}
	function point(text: string) {
		const rows = frame().split("\n");
		const y = rows.findIndex(row => row.includes(text));
		assert.ok(y >= 0, `Missing ${text}:\n${rows.join("\n")}`);
		return { x: visibleWidth(rows[y].slice(0, rows[y].indexOf(text))), y };
	}
	function click(text: string) {
		const { x, y } = point(text);
		terminal.click(x, y);
	}
	function send(...keys: string[]) {
		for (const key of keys) terminal.input!(key);
	}
	function resizePool(size: number) {
		count = size;
		for (const change of changes) change();
	}
	function panel() {
		const focused = tui.getFocusedComponent();
		assert.ok(focused && isPopupRoot(tui, focused) && tui.hasOverlay());
		return focused;
	}
	function dispose() {
		widget.dispose();
		assert.equal(listeners, 0);
		assert.equal(changes.size, 0);
	}
	function rebind() {
		dispose();
		widget = installSubagentWidget(ctx, pool);
		assert.equal(listeners, 1);
		assert.equal(changes.size, 1);
	}
	frame();
	return { tui, editor, dock, makeEditor, terminal, frame, point, click, send, resizePool, panel, dispose, rebind };
}

for (const mode of ["regular", "fullscreen"] as const) {
	test(`subagent ${mode}: live hints, keyboard scrolling and draft restoration`, t => {
		const f = fixture(t, mode);
		assert.match(f.frame(), mode === "regular" ? /22 subagents F5/ : /22 subagents +model-slot/);
		setShortcutHintMode("always");
		assert.match(f.frame(), /22 subagents F5/);
		setShortcutHintMode("never");
		assert.doesNotMatch(f.frame(), /F5/);
		f.send("\x1b[D");
		const cursor = f.editor.getCursor();
		f.send(F5);
		const panel = f.panel();
		assert.match(f.frame(), /1-8\/22/);
		f.send(DOWN);
		assert.match(f.frame(), /2-9\/22/);
		f.send(PAGE_DOWN);
		assert.match(f.frame(), /10-17\/22/);
		f.send(UP, PAGE_UP);
		assert.match(f.frame(), /1-8\/22/);
		f.send(END, DOWN);
		assert.match(f.frame(), /worker-22.*running/);
		f.send(HOME, UP, "x", "\r", "\x1b[200~paste\x1b[201~");
		assert.match(f.frame(), /1-8\/22/);
		assert.equal(f.panel(), panel);
		f.send(ESC);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.editor.getText(), "unsent draft");
		assert.deepEqual(f.editor.getCursor(), cursor);
		assert.equal(hasPopup(f.tui), false);
		f.send(F5, F5);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.tui.hasOverlay(), false);
	});

	test(`subagent ${mode}: empty pools, shrink, teardown and UI rebind`, t => {
		const f = fixture(t, mode, 0);
		setShortcutHintMode("always");
		let passed = 0;
		t.after(f.tui.addInputListener(data => {
			if (data === F5) passed++;
		}));
		assert.doesNotMatch(f.frame(), /subagents|F5/);
		f.send(F5);
		assert.equal(passed, 1);
		f.resizePool(22);
		f.send(F5, END);
		assert.match(f.frame(), /15-22\/22/);
		f.resizePool(10);
		f.send(UP); // The pool shrank before the next paint.
		assert.match(f.frame(), /2-9\/10/);
		f.send(DOWN);
		assert.match(f.frame(), /3-10\/10/);
		f.resizePool(2);
		assert.match(f.frame(), /worker-1 .*running/);
		f.resizePool(0);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(hasPopup(f.tui), false);
		assert.doesNotMatch(f.frame(), /subagents|F5/);
		f.send(F5);
		assert.equal(passed, 2);
		f.resizePool(2);
		f.send(F5);
		const old = f.panel();
		f.rebind();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.tui.hasOverlay(), false);
		f.send(F5);
		const current = f.panel();
		assert.notEqual(current, old);
		old.handleInput?.(ESC);
		assert.equal(f.panel(), current);
		f.dispose();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(hasPopup(f.tui), false);
		assert.match(f.frame(), /model-slot/);
		assert.doesNotMatch(f.frame(), /subagents|F5/);
	});
}

test("subagent regular: a rejected focus request releases the visit and passes F5 through", t => {
	const f = fixture(t, "regular");
	const show = f.tui.showOverlay.bind(f.tui);
	t.mock.method(f.tui, "showOverlay", (...args: Parameters<TUI["showOverlay"]>) => ({
		...show(...args), focus() {},
	}));
	let passed = false;
	t.after(f.tui.addInputListener(data => {
		if (data === F5) passed = true;
	}));
	f.send(F5);
	assert.ok(passed);
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	assert.equal(f.tui.hasOverlay(), false);
	assert.equal(hasPopup(f.tui), false);
});

test("subagent fullscreen: clicks and wheel stay passive; F5 takes over the scrolled preview", t => {
	const f = fixture(t, "fullscreen");
	setShortcutHintMode("always");
	f.click("model-slot");
	assert.equal(f.tui.hasOverlay(), false);
	f.click("F5");
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	const { x, y } = f.point("worker-2");
	f.send(`\x1b[<65;${x + 1};${y + 1}M`, "!");
	assert.match(f.frame(), /3-10\/22/);
	assert.equal(f.editor.getText(), "unsent draft!");
	f.send(F5);
	f.panel();
	assert.match(f.frame(), /3-10\/22/);
	f.send(DOWN);
	assert.match(f.frame(), /4-11\/22/);
	f.click("worker-4");
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	assert.equal(hasPopup(f.tui), false);
	f.click("subagents");
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	f.click("subagents");
	assert.equal(f.tui.hasOverlay(), false);
});

test("subagent fullscreen: approvals, stale clicks and nested popup input keep their focus", t => {
	const f = fixture(t, "fullscreen");
	setShortcutHintMode("always");
	const received: string[] = [];
	const input = { render: () => ["Approval"], invalidate() {}, handleInput: (data: string) => received.push(data) };
	const { x, y } = f.point("subagents");
	f.send(`\x1b[<0;${x + 1};${y + 1}M`);
	const approval = f.tui.showOverlay(input);
	f.send(F5);
	assert.doesNotMatch(f.frame(), /F5/);
	assert.ok(approval.isFocused());
	approval.hide();
	f.send(`\x1b[<0;${x + 1};${y + 1}m`);
	assert.equal(f.tui.hasOverlay(), false);

	const peer = { render: () => ["Peer"], invalidate() {} };
	const visit = claimPopup(f.tui, peer, () => assert.fail("nested input cannot yield"));
	visit.include(input);
	const nested = f.tui.showOverlay(input);
	f.send(F5);
	f.click("subagents");
	assert.ok(nested.isFocused());
	assert.deepEqual(received, [F5, F5]);
	nested.hide();
	visit.release();

	f.send(F5);
	f.panel();
	const cover = f.tui.showOverlay(input);
	f.send(F5, ESC);
	f.resizePool(0);
	assert.ok(cover.isFocused());
	assert.deepEqual(received, [F5, F5, F5, ESC]);
	cover.hide();
	assert.equal(f.tui.getFocusedComponent(), f.editor);
});

test("subagent regular: no-room and editor guards pass F5 through; dismissal targets the current editor", t => {
	const f = fixture(t, "regular");
	let passed = 0;
	t.after(f.tui.addInputListener(data => {
		if (data === F5) passed++;
	}));
	f.terminal.rows = 5;
	assert.doesNotMatch(f.frame(), /F5/);
	f.send(F5);
	f.terminal.rows = 24;
	const autocomplete = t.mock.method(f.editor, "isShowingAutocomplete", () => true);
	assert.doesNotMatch(f.frame(), /F5/);
	f.send(F5);
	autocomplete.mock.restore();
	const internal = { render: () => ["internal"], invalidate() {} };
	f.tui.setFocus(internal);
	f.send(F5);
	assert.equal(f.tui.getFocusedComponent(), internal);
	assert.equal(passed, 3);
	f.tui.setFocus(f.editor);
	f.send(F5);
	f.panel();
	const replacement = f.makeEditor();
	replacement.setText("new draft");
	f.dock.clear();
	f.dock.addChild(replacement);
	f.send(ESC);
	assert.equal(f.tui.getFocusedComponent(), replacement);
	f.send(F5, F5);
	assert.equal(f.tui.getFocusedComponent(), replacement);
	assert.equal(replacement.getText(), "new draft");
	assert.equal(passed, 3);
});
