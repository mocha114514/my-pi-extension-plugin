import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Component, TUI, TuiInputListener } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

const F8 = "\x1b[19~";
const ESC = "\x1b";
const UP = "\x1b[A";
const LEFT = "\x1b[D";

test("one F8 visit at a time across regular → fullscreen → regular → fullscreen on the same TUI", async t => {
	// Isolate the agent directory before loading the extension or Pi's renderer factory.
	const { theme } = await import("../shared/transcript-fixture.ts");
	const { editorTheme, MemoryTerminal } = await import("../path-links/terminal.ts");
	const { Container, ScrollView, Text, TuiAltScreen, TuiMainScreen, VStack, stripTerminalSequences } =
		await import("@earendil-works/pi-tui");
	const { CustomEditor, InteractiveMode, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { createInteractiveTuiReference } = await import(
		"../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js"
	);
	const { hasPopup, isPopupRoot } = await import("../../mpep/shared/exclusive-popup.ts");
	const { NavigationPanel } = await import("../../mpep/turn-navigator/navigation-panel.ts");
	const { RegularPanel } = await import("../../mpep/turn-navigator/regular-panel.ts");
	const { default: turnNavigator } = await import("../../mpep/turn-navigator/index.ts");

	const terminal = new MemoryTerminal(80, 16);
	type Renderer = InstanceType<typeof TuiMainScreen | typeof TuiAltScreen>;
	const state: { renderer: Renderer } = { renderer: new TuiMainScreen(terminal, false) };
	const tui = createInteractiveTuiReference(() => state.renderer);
	const document = new Container();
	const chat = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	chat.addChild(new UserMessageComponent("first-offscreen"));
	chat.addChild(new UserMessageComponent("last-offscreen"));
	chat.addChild(new Text("reply\n".repeat(40), 0, 0));
	const transcript = new ScrollView(document, { primary: true, follow: "end" });
	const widgets = new Container();
	const dock = new Container();
	const editor = new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	editor.setText("keep this draft");
	editor.onSubmit = () => assert.fail("a renderer switch submitted the draft");
	dock.addChild(editor);

	// Use Pi's actual switch and subscription rebinding on a minimal host. No
	// InteractiveMode instance, session, process terminal or extension reload.
	const pi = InteractiveMode.prototype;
	const subscriptions = new Set<{ handler: TuiInputListener }>();
	const host = Object.assign(state, {
		ui: tui,
		options: { tuiMode: "regular" },
		fullscreenLayoutRoot: new VStack([{ component: transcript, basis: 0, grow: 1 }, widgets, dock]),
		settingsManager: { getFullscreenCopyOnSelect: () => false, getFullscreenWheelScrollLines: () => 5 },
		themeController: { rebindTui() {} },
		extensionTerminalInputSubscriptions: subscriptions,
		mountInteractiveTui: Reflect.get(pi, "mountInteractiveTui"),
		rebindExtensionTerminalInputListeners: Reflect.get(pi, "rebindExtensionTerminalInputListeners"),
	});
	const switchMode = (mode: TUI["mode"]): boolean => Reflect.get(pi, "switchTuiMode").call(host, mode, false);
	host.mountInteractiveTui(host.renderer, [document, widgets, dock]);
	tui.setFocus(editor);
	type Widget = Component & { dispose?(): void };
	let widget: Widget | undefined;
	const ctx = {
		mode: "tui", hasUI: true,
		ui: {
			theme, notify: assert.fail,
			onTerminalInput: Reflect.get(pi, "addExtensionTerminalInputListener").bind(host),
			setWidget(_key: string, factory?: (reference: TUI) => Widget) {
				widget?.dispose?.();
				widgets.clear();
				widget = factory?.(tui);
				if (widget) widgets.addChild(widget);
			},
		},
	};
	const events = new Map<string, (event: object, context: object) => void>();
	turnNavigator({ on: events.set.bind(events) } as unknown as ExtensionAPI);
	const shutdown = () => events.get("session_shutdown")!({}, ctx);
	t.after(() => {
		shutdown();
		tui.stop({ preserveScreen: true });
	});
	events.get("session_start")!({}, ctx);
	tui.start();
	const [subscription] = subscriptions;
	assert.ok(subscription);
	const bound = (renderer: Renderer): boolean => Reflect.get(renderer, "inputListeners").has(subscription.handler);
	const send = (data: string) => terminal.input!(data);
	function paint() {
		tui.renderNow();
		tui.renderNow(); // The rail follows the committed transcript frame.
		const renderer = host.renderer;
		const rows = renderer instanceof TuiAltScreen ? renderer.getScreenLines() :
			renderer.captureRenderState().previousLines.slice(-terminal.rows);
		return rows.map(stripTerminalSequences).join("\n");
	}
	paint();
	send(LEFT);
	const cursor = editor.getCursor();
	function idle() {
		assert.doesNotMatch(paint(), /-offscreen/);
		assert.equal(host.renderer.getFocusedComponent(), editor);
		assert.equal(editor.getText(), "keep this draft");
		assert.deepEqual(editor.getCursor(), cursor);
		assert.equal(hasPopup(tui), false);
		assert.equal(host.renderer.hasOverlayEntries, false);
	}
	const seen = new Set<Component>();
	function enter() {
		idle();
		assert.equal(subscriptions.size, 1);
		assert.ok(subscriptions.has(subscription) && bound(host.renderer));
		send(F8);
		const panel = host.renderer.getFocusedComponent();
		assert.ok(panel && isPopupRoot(tui, panel));
		assert.ok(tui.mode === "regular" ? panel instanceof RegularPanel : panel instanceof NavigationPanel);
		assert.ok(!seen.has(panel), "the previous reader was reused after a renderer swap");
		seen.add(panel);
		assert.match(paint(), /last-offscreen/);
		send(UP);
		assert.match(paint(), /first-offscreen/);
		assert.ok(host.renderer.hasOverlayEntries);
	}

	for (const next of ["fullscreen", "regular", "fullscreen"] as const) {
		enter();
		const old = host.renderer;
		// Pi refuses any swap while an overlay exists. Regular must close the
		// panel; fullscreen can keep inline body focus after dismissing the preview.
		assert.equal(switchMode(next), false);
		assert.equal(host.renderer, old);
		send(old instanceof TuiMainScreen ? ESC : "\t");
		assert.doesNotMatch(paint(), /-offscreen/);
		assert.equal(old.hasOverlayEntries, false);
		if (old instanceof TuiAltScreen) assert.ok(old.getFocusedComponent() instanceof NavigationPanel);
		assert.equal(switchMode(next), true);
		await Promise.resolve(); // Pi can restore the retired inline rail before the editor.
		assert.equal(tui.mode, next);
		assert.ok(!bound(old));
		assert.equal(old.getFocusedComponent(), null);
		assert.equal(old.hasOverlayEntries, false);
		idle();
	}
	enter();
	shutdown();
	assert.equal(subscriptions.size, 0);
	assert.ok(!bound(host.renderer));
	send(F8);
	idle();
});
