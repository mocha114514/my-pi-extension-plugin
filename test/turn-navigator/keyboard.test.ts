import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Component, TUI, TuiInputListener } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

const F8 = "\x1b[19~";
const F9 = "\x1b[20~";
const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const END = "\x1b[F";
const PAGE_DOWN = "\x1b[6~";

type Widget = Component & { dispose?(): void };
type Mode = "regular" | "fullscreen";

async function fixture(t: TestContext, mode: Mode) {
	// Isolate Pi's profile before the agent and extension are evaluated.
	const { theme } = await import("../shared/transcript-fixture.ts");
	const { MemoryTerminal, editorTheme } = await import("../path-links/terminal.ts");
	const { CustomEditor, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Container, ScrollView, Text, TuiAltScreen, TuiMainScreen, VStack, stripTerminalSequences } =
		await import("@earendil-works/pi-tui");
	const { isPopupRoot } = await import("../../mpep/shared/exclusive-popup.ts");
	const { getShortcutHintMode, setShortcutHintMode } = await import("../../mpep/shared/interaction/hints.ts");
	const { default: turnNavigator } = await import("../../mpep/turn-navigator/index.ts");
	const { NavigationPanel } = await import("../../mpep/turn-navigator/navigation-panel.ts");
	const { RegularPanel } = await import("../../mpep/turn-navigator/regular-panel.ts");
	const previous = getShortcutHintMode();
	setShortcutHintMode("auto");
	const terminal = new MemoryTerminal(80, 16);
	const tui = mode === "regular" ? new TuiMainScreen(terminal, false) :
		new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const document = new Container();
	const header = new Container();
	header.addChild(new Text("not a chat row", 0, 0));
	const chat = new Container();
	document.addChild(header);
	document.addChild(new Container());
	document.addChild(chat);
	const first = new UserMessageComponent("raw-secret", undefined, 1, [() =>
		Array.from({ length: 25 }, (_, i) => `masked-prompt-${i + 1}.`).join("\n\n"),
	]);
	const second = new UserMessageComponent("second-prompt");
	const tail = new Text(Array.from({ length: 40 }, (_, i) => `tail-${i}.`).join("\n"), 0, 0);
	chat.addChild(first);
	chat.addChild(new Text("first reply", 0, 0));
	chat.addChild(second);
	chat.addChild(tail);
	const widgets = new Container();
	const dock = new Container();
	const makeEditor = () => new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	const editor = makeEditor();
	editor.setText("unfinished draft");
	editor.onSubmit = () => assert.fail("Reading submitted the main draft");
	dock.addChild(editor);
	for (const component of [document, widgets, dock]) tui.addChild(component);
	const transcript = new ScrollView(document, { primary: true, follow: "end" });
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, widgets, dock]));
	}
	tui.setFocus(editor);
	let listeners = 0;
	let widget: Widget | undefined;
	const ctx = {
		mode: "tui", hasUI: true,
		ui: {
			theme, notify: assert.fail,
			onTerminalInput(listener: TuiInputListener) {
				listeners++;
				const off = tui.addInputListener(listener);
				return () => { listeners--; off(); };
			},
			setWidget(_name: string, factory?: (host: TUI) => Widget) {
				widget?.dispose?.();
				widgets.clear();
				widget = factory?.(tui);
				if (widget) widgets.addChild(widget);
			},
		},
	};
	const handlers = new Map<string, (event: object, context: object) => void>();
	turnNavigator({ on: handlers.set.bind(handlers) } as unknown as ExtensionAPI);
	const shutdown = () => handlers.get("session_shutdown")!({}, ctx);
	t.after(() => {
		shutdown();
		tui.stop({ preserveScreen: true });
		setShortcutHintMode(previous);
		assert.equal(listeners, 0);
	});
	handlers.get("session_start")!({}, ctx);
	assert.equal(listeners, 1);
	tui.start();

	function paint(): string {
		tui.renderNow();
		tui.renderNow(); // The fullscreen rail follows the committed viewport.
		const focused = tui.getFocusedComponent();
		const rows = tui instanceof TuiAltScreen ? tui.getScreenLines() :
			focused instanceof RegularPanel ? focused.render(terminal.columns) : tui.render(terminal.columns);
		return rows.map(stripTerminalSequences).join("\n");
	}
	function send(...keys: string[]) {
		for (const key of keys) terminal.input!(key);
	}
	function panel() {
		const root = tui.getFocusedComponent();
		assert.ok(root && isPopupRoot(tui, root));
		assert.ok(mode === "fullscreen" ? root instanceof NavigationPanel : root instanceof RegularPanel);
		return root;
	}
	paint();
	return { tui, terminal, editor, chat, tail, first, second, dock, makeEditor, transcript, shutdown, send, paint, panel };
}

test("F8 fullscreen: a keyboard jump participates in the existing Ctrl-click round trip", async t => {
	const f = await fixture(t, "fullscreen");
	const before = f.transcript.scrollTop;
	f.send(F8, UP, "\r");
	f.paint();
	const chosen = f.transcript.scrollTop;
	assert.ok(chosen < before);
	function swap() {
		const point = "\x1b[<16;" + f.terminal.columns + ";1";
		f.send(point + "M", point + "m");
		f.paint();
	}
	swap();
	assert.equal(f.transcript.scrollTop, before);
	swap();
	assert.equal(f.transcript.scrollTop, chosen);
	f.panel();
});

test("F8 regular: only chat paint is projected; no concealed text, hidden turns or draft", async t => {
	const f = await fixture(t, "regular");
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const hidden = new UserMessageComponent("hidden-turn");
	hidden.render = () => [];
	f.chat.addChild(hidden);
	f.chat.addChild({
		render: () => ["visible-label\x1b[8mconcealed-secret\x1b[28m"],
		invalidate() {},
	});
	f.paint();
	f.send(F8);
	assert.match(f.paint(), /second-prompt/);
	f.send("\t");
	const body = f.paint();
	assert.match(body, /visible-label/);
	assert.doesNotMatch(body, /hidden-turn|concealed-secret|unfinished draft/);
	f.send("\x1b[H");
	assert.doesNotMatch(f.paint(), /not a chat row|raw-secret/);
});

async function retainedFixture(t: TestContext, mainExpanded = false) {
	const f = await fixture(t, "regular");
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { registerReadingProvider } = await import("../../mpep/shared/reading/targets.ts");
	const header: Component = { render: () => ["region"], invalidate() {} };
	const first = new UserMessageComponent("raw-first");
	const last = new UserMessageComponent("raw-last");
	first.render = () => mainExpanded ? ["native-first"] : [];
	last.render = () => mainExpanded ? ["native-last"] : [];
	const opaque: Component = { render: () => [], invalidate() {} };
	const gap: Component = { render: () => mainExpanded ? ["native gap"] : [], invalidate() {} };
	const members = [first, opaque, gap, last];
	f.chat.children.unshift(header, ...members);
	const visits = new WeakMap<object, { open: boolean; version: number }>();
	let active: { open: boolean; version: number } | undefined;
	let opens = 0;
	let toggles = 0;
	const release = registerReadingProvider(f.tui, "turn-fold", block => {
		assert.ok(!members.includes(block.component), "never re-enter the fold provider for a controlled member");
		if (block.component !== header) return;
		const state = visits.get(block.visit) ?? { open: mainExpanded, version: 0 };
		visits.set(block.visit, state);
		active = state;
		const { version, open } = state;
		return {
			lines: [open ? "region open" : "region closed"],
			targets: [{
				kind: "fold", id: header, row: 0, label: "region", current: () => true,
				toggle() { toggles++; state.open = !open; state.version++; },
			}],
			retained: {
				current: () => state.version === version,
				members: [
					{ component: first, lines: open ? ["projected-first\x1b[8mprivate\x1b[28m"] : [] },
					{ component: opaque, lines: [] },
					{ component: gap, lines: open ? ["between ".repeat(32)] : [] },
					{ component: last, lines: open ? ["projected-last", "notes"] : [] },
				],
			},
		};
	});
	const paths = registerReadingProvider(f.tui, "path-links", block => {
		assert.notEqual(block.component, opaque);
		if (block.component !== last) return;
		assert.deepEqual(block.lines, ["projected-last", "notes"]);
		return { targets: [{
			kind: "link", id: "notes", row: 1, label: "notes", detail: "./retained/notes.txt",
			// The host must also check interval validity, independently of the link provider.
			current: () => true, open() { opens++; },
		}] };
	});
	t.after(release);
	t.after(paths);
	f.paint();
	f.send(F8, "\t", "\x1b[H");
	f.panel();
	function toggle() {
		const before = toggles;
		f.send("\x1b[H", RIGHT, "\r");
		assert.equal(toggles, before + 1);
		return f.paint();
	}
	function invalidate(open: boolean) {
		assert.ok(active);
		active.open = open;
		active.version++;
	}
	return { ...f, toggle, invalidate, opens: () => opens, last };
}

for (const mainExpanded of [false, true]) {
	test(`F8 regular: retained turns replace the interval once (main expanded: ${mainExpanded})`, async t => {
		const f = await retainedFixture(t, mainExpanded);
		const count = (paint: string) => paint.split("\n").filter(line => /[─═]$/.test(line)).length;
		const closed = mainExpanded ? f.toggle() : f.paint();
		assert.equal(count(closed), 2);
		assert.doesNotMatch(closed, /native-|projected-/);
		const opened = f.toggle();
		assert.equal(count(opened), 4);
		assert.doesNotMatch(opened, /native-|raw-first|raw-last|private/);
		// At the end neither projected message is in the body. Only the
		// selected node's own preview can expose its sanitized display text.
		f.send(END, "\t", "\x1b[H");
		const first = f.paint();
		assert.match(first, /projected-first/);
		assert.doesNotMatch(first, /projected-last|private|raw-first/);
		f.send("\r");
		assert.match(f.paint().split("\n")[1], /^projected-first/);
		f.send(END, "\t", "\x1b[H", DOWN);
		assert.match(f.paint(), /projected-last/);
		f.terminal.columns = 42;
		assert.match(f.paint(), /projected-last/);
		f.send("\r");
		assert.match(f.paint().split("\n")[1], /^projected-last/, "jump uses wrapped member offsets");
		const folded = f.toggle();
		assert.equal(count(folded), 2);
		assert.doesNotMatch(folded, /native-|projected-|retained\/notes/);
		f.send(ESC);
		assert.equal(f.paint().includes("native-first"), mainExpanded);
		f.send(F8, "\t", "\x1b[H");
		assert.equal(count(f.paint()), mainExpanded ? 4 : 2, "private state ends with the visit");
	});
}

test("F8 regular: folding the only visible turns keeps the header operable without a phantom node", async t => {
	const f = await retainedFixture(t, true);
	f.chat.children.splice(f.chat.children.indexOf(f.last) + 1);
	f.paint();
	const closed = f.toggle();
	assert.match(closed, /region closed/);
	assert.doesNotMatch(closed, /[─═]$|projected-|native-/m);
	f.panel();
	f.send("\t", "\r");
	assert.match(f.paint(), /projected-first/);
});

test("F8 regular: a retired projection cannot lend its preview or confirmed link to a new one", async t => {
	const f = await retainedFixture(t);
	f.toggle();
	f.send(RIGHT, "\r");
	assert.match(f.paint(), /retained\/notes/);
	f.invalidate(true); // Same owner, label and URL, different authorization.
	f.send("\r");
	assert.equal(f.opens(), 0);
	assert.doesNotMatch(f.paint(), /retained\/notes/);
	f.send("\r");
	assert.equal(f.opens(), 0);
	f.send(RIGHT, RIGHT, "\r");
	assert.match(f.paint(), /retained\/notes/);
	f.send("\r");
	assert.equal(f.opens(), 1, "fresh selection and confirmation may open this occurrence");
	f.send(END, "\t", "\x1b[H", DOWN, LEFT);
	assert.match(f.paint(), /projected-last/);
	f.invalidate(false);
	f.send("\r");
	const closed = f.paint();
	assert.doesNotMatch(closed, /projected-|retained\/notes/);
	assert.match(closed, /tail-39\./);
	f.send("\r");
	assert.match(f.paint(), /tail-39\./, "no fallback jump to the old ordinal");
});

test("F8 regular: a stale sibling list cannot act on a replacement before or after paint", async t => {
	const f = await retainedFixture(t);
	f.toggle();
	f.send(RIGHT, "\r");
	assert.match(f.paint(), /retained\/notes/);
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	f.chat.children[f.chat.children.indexOf(f.last)] = new UserMessageComponent("replacement");
	f.send("\r");
	assert.equal(f.opens(), 0);
	assert.doesNotMatch(f.paint(), /projected-|retained\/notes/);
	await Promise.resolve();
	assert.equal(f.tui.getFocusedComponent(), f.editor);
});

for (const mode of ["regular", "fullscreen"] as const) {
	test(`F8 ${mode}: choose and scroll a masked prompt before jumping; preserve draft and cursor`, async t => {
		const f = await fixture(t, mode);
		assert.equal(f.paint().includes("read F8"), mode === "regular");
		const { hasPopup } = await import("../../mpep/shared/exclusive-popup.ts");
		const { setShortcutHintMode } = await import("../../mpep/shared/interaction/hints.ts");
		setShortcutHintMode("always");
		assert.match(f.paint(), /read F8/);
		setShortcutHintMode("never");
		assert.doesNotMatch(f.paint(), /read F8/);
		f.send(LEFT);
		const cursor = f.editor.getCursor();
		const before = f.transcript.scrollTop;
		f.send(F9);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		f.send(F8);
		const panel = f.panel();
		assert.match(f.paint(), /second-prompt/);
		f.send(UP);
		const first = f.paint();
		assert.match(first, /masked-prompt-1\./);
		assert.doesNotMatch(first, /raw-secret|masked-prompt-25\./);
		const markers = first.split("\n").filter(line => /[═─]$/.test(line)).map(line => line.at(-1));
		assert.deepEqual(markers.slice(0, 2), ["═", "─"]);
		f.send(LEFT, END);
		assert.match(f.paint(), /masked-prompt-25\./);
		f.send(ESC);
		assert.equal(f.panel(), panel);
		f.send(DOWN);
		assert.match(f.paint(), /second-prompt/);
		f.send(UP, LEFT, RIGHT);
		assert.equal(f.transcript.scrollTop, before, "choosing must not move the viewport");
		assert.match(f.paint(), /tail-39\./);
		f.send("\r");
		const jumped = f.paint();
		assert.match(jumped, /masked-prompt-1\./);
		assert.doesNotMatch(jumped, /tail-39\.|raw-secret/);
		if (mode === "fullscreen") assert.ok(f.transcript.scrollTop < before);
		else assert.equal(f.transcript.scrollTop, before);
		f.send(PAGE_DOWN);
		assert.doesNotMatch(f.paint(), /masked-prompt-1\./);
		f.send("\t");
		assert.match(f.paint(), /masked-prompt-1\./);
		f.send("\t", "x", "\x1b[200~paste\x1b[201~", ESC);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.editor.getText(), "unfinished draft");
		assert.deepEqual(f.editor.getCursor(), cursor);
		assert.equal(hasPopup(f.tui), false);
		assert.equal(f.tui.hasOverlay(), false);
	});

	test(`F8 ${mode}: do not steal an approval or a replacement editor; unregister on shutdown`, async t => {
		const f = await fixture(t, mode);
		const { Text } = await import("@earendil-works/pi-tui");
		const { hasPopup } = await import("../../mpep/shared/exclusive-popup.ts");
		const modal = new Text("confirm?", 0, 0);
		const dialog = f.tui.showOverlay(modal);
		f.send(F8);
		assert.equal(f.tui.getFocusedComponent(), modal);
		f.tui.setFocus(f.editor);
		f.send(F8);
		assert.equal(hasPopup(f.tui), false, "an unfocused capturing dialog still owns input");
		dialog.hide();
		f.send(F8);
		f.panel();
		const replacement = f.makeEditor();
		replacement.setText("replacement draft");
		f.dock.clear();
		f.dock.addChild(replacement);
		f.tui.setFocus(replacement);
		f.paint();
		assert.equal(hasPopup(f.tui), false);
		assert.equal(f.tui.getFocusedComponent(), replacement);
		f.send(F8);
		f.panel();
		f.shutdown();
		f.send(F8);
		assert.equal(f.tui.getFocusedComponent(), replacement);
		assert.equal(replacement.getText(), "replacement draft");
		assert.equal(hasPopup(f.tui), false);
	});

	test(`F8 ${mode}: a covering dialog survives reading teardown and returns to the editor`, async t => {
		const f = await fixture(t, mode);
		const { Text } = await import("@earendil-works/pi-tui");
		f.send(F8);
		f.panel();
		const modal = new Text("approval", 0, 0);
		const handle = f.tui.showOverlay(modal);
		f.shutdown();
		assert.equal(f.tui.getFocusedComponent(), modal);
		handle.hide();
		await Promise.resolve();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
	});

	test(`F8 ${mode}: reflow keeps identity; a replacement cannot inherit an armed jump`, async t => {
		const f = await fixture(t, mode);
		f.send(F8, UP);
		assert.match(f.paint(), /masked-prompt-1\./);
		f.terminal.columns = 42;
		f.tail.setText("streaming\n".repeat(32));
		assert.match(f.paint(), /masked-prompt-1\./);
		const before = f.transcript.scrollTop;
		const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
		f.chat.children[0] = new UserMessageComponent("replacement");
		f.send("\r");
		assert.equal(f.transcript.scrollTop, before);
		assert.doesNotMatch(f.paint(), /masked-prompt|replacement/);
		await Promise.resolve();
		assert.equal(f.tui.getFocusedComponent(), f.editor);
	});

	test(`F8 ${mode}: typed targets, private regular projection and two-step link activation`, async t => {
		const f = await fixture(t, mode);
		const { registerReadingProvider } = await import("../../mpep/shared/reading/targets.ts");
		let opened = 0;
		let toggles = 0;
		const expanded = new WeakSet<object>();
		const releaseFold = registerReadingProvider(f.tui, "turn-fold", block => {
			if (block.component !== f.tail) return;
			const lines = mode === "regular" && expanded.has(block.visit) ? ["private body", ...block.lines] : undefined;
			return {
				lines,
				targets: [{
					kind: "fold", id: "tool", row: 0, label: "tool", current: () => true,
					toggle() { toggles++; expanded.add(block.visit); },
				}],
			};
		});
		let valid = true;
		const releaseLinks = registerReadingProvider(f.tui, "path-links", block => {
			if (block.component !== f.tail) return;
			return { targets: [{
				kind: "link", id: "file", row: 1, label: "file", detail: "./directory/file.txt",
				current: () => valid, open() { opened++; },
			}] };
		});
		t.after(releaseFold);
		t.after(releaseLinks);
		f.send(F8, "\r");
		f.paint();
		f.send(RIGHT, "\r");
		assert.equal(toggles, 1);
		assert.equal(f.paint().includes("private body"), mode === "regular");
		f.send(RIGHT, "\r", "\r");
		assert.equal(opened, 0, "cannot open before a detail paint");
		assert.match(f.paint(), /\.\/directory\/file\.txt/);
		f.send(ESC);
		f.panel();
		f.send("\r");
		f.paint();
		f.send("\r");
		assert.equal(opened, 1);
		f.send("\r");
		f.paint();
		valid = false;
		f.send("\r");
		assert.equal(opened, 1, "an invalidated occurrence cannot be activated");
		assert.doesNotMatch(f.paint(), /directory\/file/);
		f.send(ESC);
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.doesNotMatch(f.paint(), /private body/);
	});
}
