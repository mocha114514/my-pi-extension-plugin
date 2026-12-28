import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	KeybindingsManager as AppKeys,
} from "@earendil-works/pi-coding-agent";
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
import { hasPopup, isPopupRoot } from "../../mpep/shared/exclusive-popup.ts";
import { getShortcutHintMode, setShortcutHintMode } from "../../mpep/shared/interaction/hints.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "../path-links/terminal.ts";

// Isolate language and plugin preferences before importing the extension.
const root = join(tmpdir(), `list-widget-${randomUUID()}`);
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1",
	LANGUAGE: "en", LC_ALL: "en_US.UTF-8",
});
const { CustomEditor } = await import("@earendil-works/pi-coding-agent");
const { default: list } = await import("../../mpep/list/index.ts");
const { completeItem, createList } = await import("../../mpep/list/model.ts");
const { ListPanel } = await import("../../mpep/list/panel.ts");
const { LIST_STATE_ENTRY } = await import("../../mpep/list/store.ts");

const F3 = "\x1bOR";
const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const HOME = "\x1b[H";
const END = "\x1b[F";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

const archive = completeItem(createList("old", "Archive", "Previous goal", [
	{ id: "1", title: "Delivered", description: "Past details" },
]), "1");
const current = createList("new", "Checklist", "Current goal", [
	{ id: "2", title: "Ship", description: "Release notes", dependsOn: ["1"] },
	{ id: "1", title: "Prepare", description: "First details" },
	...Array.from({ length: 15 }, (_, i) => ({ id: String(i + 3), title: `Task-${i + 3}` })),
	{ id: "18", title: "Review", description: Array.from({ length: 60 }, (_, i) => `Line-${i + 1}.`).join("\n") },
]);

type Widget = Component & { dispose?(): void };
type Command = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

/** Only the extension host and terminal are synthetic. Exercise the real command,
 * widget factory, editor border, focus stack, input listeners and screen layout. */
function fixture(t: TestContext, mode: "regular" | "fullscreen", lists = [archive, current]) {
	const previous = getShortcutHintMode();
	setShortcutHintMode("auto");
	const terminal = new MemoryTerminal(72, 22);
	const tui = mode === "regular" ? new TuiMainScreen(terminal)
		: new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false, wheelScrollLines: 5 });
	const widgets = new Container();
	const dock = new Container();
	const makeEditor = () => new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	const editor = makeEditor();
	editor.setText("main draft");
	editor.onSubmit = () => assert.fail("List submitted the draft");
	dock.addChild(editor);
	tui.addChild(widgets);
	tui.addChild(dock);
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([{ component: new Container(), basis: 0, grow: 1 }, widgets, dock]));
	}
	tui.setFocus(editor);

	let widget: Widget | undefined;
	let listeners = 0;
	const entries = lists.map(data => ({ type: "custom", customType: LIST_STATE_ENTRY, data }));
	const ctx = {
		hasUI: true,
		mode: "tui",
		sessionManager: {
			getSessionId: () => "list-fixture",
			getLeafId: () => null,
			getEntries: () => entries,
			getBranch: () => entries,
		},
		ui: {
			theme: pathTheme(),
			notify: assert.fail,
			onTerminalInput(listener: TuiInputListener) {
				listeners++;
				const off = tui.addInputListener(listener);
				return () => { listeners--; off(); };
			},
			setWidget(_key: string, factory?: (tui: TUI) => Widget) {
				widget?.dispose?.();
				widgets.clear();
				widget = factory?.(tui);
				if (widget) widgets.addChild(widget);
			},
		},
	} as unknown as ExtensionCommandContext;
	let command!: Command;
	const events = new Map<string, (event: { reason: string }, context: ExtensionCommandContext) => void>();
	list({
		registerCommand(name: string, options: { handler: Command }) {
			assert.equal(name, "m-list");
			command = options.handler;
		},
		registerTool() {},
		appendEntry: () => assert.fail("Browsing must never write a list"),
		on: events.set.bind(events),
	} as unknown as ExtensionAPI);
	const shutdown = () => events.get("session_shutdown")!({ reason: "quit" }, ctx);
	t.after(() => {
		shutdown();
		tui.stop();
		setShortcutHintMode(previous);
		assert.equal(listeners, 0);
	});
	events.get("session_start")!({ reason: "startup" }, ctx);
	assert.equal(listeners, 1);
	tui.start();

	function frame() {
		tui.renderNow();
		const rows = tui instanceof TuiAltScreen ? tui.getScreenLines() : tui.render(terminal.columns);
		return rows.map(stripTerminalSequences).join("\n");
	}
	function point(text: string) {
		const lines = frame().split("\n");
		const y = lines.findIndex(line => line.includes(text));
		assert.ok(y >= 0, `Missing ${text}:\n${lines.join("\n")}`);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(text)));
		return { x, y };
	}
	function click(text: string) {
		const { x, y } = point(text);
		terminal.click(x, y);
	}
	function send(...keys: string[]) {
		for (const key of keys) terminal.input!(key);
	}
	function focusedPanel() {
		const panel = tui.getFocusedComponent();
		assert.ok(panel instanceof ListPanel && panel.focused && isPopupRoot(tui, panel));
		return panel;
	}
	frame();
	return {
		tui, terminal, editor, dock, makeEditor, send, frame, point, click, focusedPanel,
		command: () => command("", ctx), shutdown,
	};
}

for (const mode of ["regular", "fullscreen"] as const) {
	test(`List ${mode}: live F3 hints, focused navigation, paging, history and draft restoration`, t => {
		const f = fixture(t, mode);
		assert.match(f.frame(), mode === "regular" ? / list F3 ──/ : / list ──/);
		setShortcutHintMode("always");
		assert.match(f.frame(), / list F3 ──/);
		setShortcutHintMode("never");
		assert.match(f.frame(), / list ──/);
		f.send(LEFT);
		const cursor = f.editor.getCursor();
		f.send(F3);
		const panel = f.focusedPanel();
		assert.equal(f.tui.hasOverlay(), mode === "fullscreen");
		assert.match(f.frame(), /❯▸ Overall goal/);
		f.send(RIGHT, RIGHT);
		assert.match(f.frame(), /Current goal/);
		f.send(LEFT, DOWN, "\r");
		assert.match(f.frame(), /❯▾ \[ \] 1 Prepare/);
		assert.match(f.frame(), /First details/);
		assert.doesNotMatch(f.frame(), /Current goal/);
		f.send(DOWN, UP, "\r");
		assert.doesNotMatch(f.frame(), /First details/);
		f.send(END, RIGHT);
		assert.match(f.frame(), /Line-1\./);
		f.send(PAGE_DOWN, PAGE_DOWN);
		assert.doesNotMatch(f.frame(), /Line-1\./);
		assert.match(f.frame(), /❯ +Line-/);
		f.send(PAGE_UP, PAGE_UP);
		assert.match(f.frame(), /Line-1\./);
		f.send(END);
		assert.match(f.frame(), /Line-60\./);
		f.send(HOME);
		assert.match(f.frame(), /Checklist/);
		f.send("\t", LEFT, LEFT);
		assert.match(f.frame(), /#1\/2 history · read-only/);
		assert.match(f.frame(), /❯\[‹\]─\[›\]/);
		f.send("\t", DOWN, "\r");
		assert.match(f.frame(), /Past details/);
		f.send("\t", RIGHT, "\t", "x", "\x1b[200~paste\x1b[201~");
		assert.match(f.frame(), /#2\/2 current/);
		assert.equal(f.focusedPanel(), panel);
		f.send(ESC);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.editor.getText(), "main draft");
		assert.deepEqual(f.editor.getCursor(), cursor);
		assert.equal(hasPopup(f.tui), false);
		f.send(F3, F3);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.doesNotMatch(f.frame(), /Checklist/);
	});

	test(`List ${mode}: /m-list toggles the same empty panel and never takes over an approval`, async t => {
		const f = fixture(t, mode, []);
		await f.command();
		const panel = f.focusedPanel();
		f.send(DOWN, "\r", END, PAGE_UP, "\t", LEFT, "\t");
		assert.match(f.frame(), /No checklist yet/);
		const received: string[] = [];
		const modal = f.tui.showOverlay({
			render: () => ["Approval"], invalidate() {}, handleInput: data => { received.push(data); },
		});
		f.send(F3, ESC);
		await f.command();
		assert.ok(modal.isFocused());
		assert.deepEqual(received, [F3, ESC]);
		modal.hide();
		assert.equal(f.focusedPanel(), panel);
		await f.command();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(hasPopup(f.tui), false);
		f.send(F3);
		f.focusedPanel();
		f.shutdown();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.tui.hasOverlay(), false);
		assert.doesNotMatch(f.frame(), / list /);
	});
}

test("List fullscreen: mouse preview, fold, wheel, history, keyboard takeover and dismissal", t => {
	const f = fixture(t, "fullscreen");
	f.click("list");
	f.click("Prepare");
	assert.match(f.frame(), /First details/);
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	const { x, y } = f.point("Ship");
	f.send(`\x1b[<65;${x + 1};${y + 1}M`);
	assert.doesNotMatch(f.frame(), /Checklist/);
	f.click("[‹]");
	assert.match(f.frame(), /Archive/);
	f.click("[›]");
	assert.match(f.frame(), /Checklist/);
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	f.send("!");
	assert.equal(f.editor.getText(), "main draft!");
	f.click("Prepare");
	f.send(F3);
	f.focusedPanel();
	assert.match(f.frame(), /First details/);
	f.send(LEFT);
	assert.doesNotMatch(f.frame(), /First details/);
	f.click("×");
	assert.equal(f.tui.getFocusedComponent(), f.editor);
	assert.equal(f.tui.hasOverlay(), false);
	f.click("list");
	assert.match(f.frame(), /Checklist/);
	f.click("list ──");
	assert.equal(hasPopup(f.tui), false);
});

test("List regular: tiny terminals decline F3, narrow layouts keep text, focus follows editor replacement", t => {
	const state = createList("small", "Plan", "Goal", [{ id: "1", title: "任务", description: "更多内容" }]);
	const f = fixture(t, "regular", [state]);
	let passed = 0;
	t.after(f.tui.addInputListener(data => {
		if (data === F3) {
			passed++;
			return { consume: true };
		}
	}));
	f.terminal.rows = 5;
	assert.doesNotMatch(f.frame(), /list F3/);
	f.send(F3);
	assert.equal(passed, 1);
	assert.equal(hasPopup(f.tui), false);
	f.terminal.rows = 22;
	f.terminal.columns = 8;
	f.frame();
	f.send(F3, DOWN, RIGHT, END);
	const panel = f.focusedPanel();
	const rows = panel.render(8).map(stripTerminalSequences);
	assert.ok(rows.every(row => visibleWidth(row) === 8));
	const body = rows.slice(1, -1).map(row => row.slice(1, -1).trim()).join("");
	assert.match(body, /任务/);
	assert.match(body, /更多内容/);
	const replacement = f.makeEditor();
	f.dock.clear();
	f.dock.addChild(replacement);
	f.frame();
	f.send(ESC);
	assert.equal(f.tui.getFocusedComponent(), replacement);
	f.send(F3, F3);
	assert.equal(passed, 1);
	assert.equal(f.tui.getFocusedComponent(), replacement);
});
