import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	TuiAltScreen,
	TuiMainScreen,
	TUI_KEYBINDINGS,
	type TuiInputListener,
} from "@earendil-works/pi-tui";
import { createJiti } from "jiti";
import { claimPopup } from "../../mpep/shared/exclusive-popup.ts";
import { getShortcutHintMode, setShortcutHintMode } from "../../mpep/shared/interaction/hints.ts";
import { readPanelNavigation } from "../../mpep/shared/interaction/navigation.ts";
import { INTERACTION_KEYS, registerInteraction } from "../../mpep/shared/interaction/shortcuts.ts";
import { MemoryTerminal } from "../path-links/terminal.ts";

// Only import Pi's renderer adapter after isolating its theme environment.
const root = join(tmpdir(), `mpep-interaction-${randomUUID()}`);
Object.assign(process.env, { PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1" });
const { createInteractiveTuiReference } = await import(
	"../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js"
);

const F1 = "\x1bOP";
const F2 = "\x1bOQ";
const F3 = "\x1bOR";
const ESC = "\x1b";

function surface() {
	const received: string[] = [];
	return {
		received,
		focused: false,
		render: () => ["fixture"],
		invalidate() {},
		handleInput(data: string) { received.push(data); },
	};
}

/** Use Pi's real renderer, listener order, focus stack and stable widget reference. */
function screen(t: TestContext) {
	const previous = getShortcutHintMode();
	setShortcutHintMode("auto");
	const terminal = new MemoryTerminal();
	let renderer: TuiMainScreen | TuiAltScreen = new TuiMainScreen(terminal);
	const tui = createInteractiveTuiReference(() => renderer);
	const editor = { ...surface(), isInPaste: false, isShowingAutocomplete: () => false };
	const subscriptions = new Map<TuiInputListener, () => void>();
	const ui = {
		onTerminalInput(listener: TuiInputListener) {
			subscriptions.set(listener, tui.addInputListener(listener));
			return () => {
				subscriptions.get(listener)?.();
				subscriptions.delete(listener);
			};
		},
	};
	function mount() {
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
	}
	function fullscreen() {
		tui.stop();
		tui.setFocus(null);
		renderer = new TuiAltScreen(terminal, false, undefined, { mouse: false });
		mount();
		// InteractiveMode rebinds ui.onTerminalInput, not direct renderer listeners.
		for (const [listener, off] of subscriptions) {
			off();
			subscriptions.set(listener, tui.addInputListener(listener));
		}
	}
	mount();
	t.after(() => {
		for (const off of subscriptions.values()) off();
		tui.stop();
		setShortcutHintMode(previous);
	});
	const send = (...keys: string[]) => keys.forEach(key => terminal.input!(key));
	return { tui, ui, editor, getEditor: () => editor, subscriptions, send, fullscreen };
}

test("shared interaction: separate extension loads share one router and live hint preference", async t => {
	const other = createJiti(import.meta.url, {
		moduleCache: false,
		fsCache: false,
		tryNative: false,
		virtualModules: { "@earendil-works/pi-tui": await import("@earendil-works/pi-tui") },
	});
	const manager = await other.import<typeof import("../../mpep/shared/interaction/hints.ts")>(
		"../../mpep/shared/interaction/hints.ts",
	);
	const peer = await other.import<typeof import("../../mpep/shared/interaction/shortcuts.ts")>(
		"../../mpep/shared/interaction/shortcuts.ts",
	);
	const { tui, ui, getEditor, subscriptions, send, fullscreen } = screen(t);
	const calls: string[] = [];
	const bind = (name: string) => ({ getEditor, onKey() { calls.push(name); return true; } });
	const stale = registerInteraction(tui, ui, "btw", bind("stale"));
	const ask = peer.registerInteraction(tui, ui, "ask", bind("ask"));
	const btw = registerInteraction(tui, ui, "btw", bind("btw"));
	stale.dispose();
	assert.equal(subscriptions.size, 1);
	assert.equal(stale.hint(), "");
	assert.equal(btw.label("btw"), "btw F1");
	assert.equal(ask.label("ask 2"), "ask 2 F2");
	assert.equal(btw.label(""), "");
	manager.setShortcutHintMode("never");
	assert.equal(btw.label("btw"), "btw");
	send(F1);
	manager.setShortcutHintMode("auto");
	fullscreen();
	assert.equal(ask.hint(), "");
	send(F2);
	manager.setShortcutHintMode("always");
	assert.equal(ask.hint(), "F2");
	btw.dispose();
	send(F1, F2);
	assert.deepEqual(calls, ["btw", "ask", "ask"]);
	ask.dispose();
	assert.equal(subscriptions.size, 0);
	assert.deepEqual(INTERACTION_KEYS, {
		btw: "f1", ask: "f2", list: "f3", christina: "f4",
		subagent: "f5", git: "f6", stderr: "f7", reading: "f8",
	});
});

test("shared interaction: live Pi conflicts, unavailable actions and non-press input pass through", t => {
	const original = getKeybindings();
	const keys = new KeybindingsManager(TUI_KEYBINDINGS);
	setKeybindings(keys);
	t.after(() => setKeybindings(original));
	const { tui, ui, editor, getEditor, send } = screen(t);
	let available = false;
	let attempts = 0;
	const binding = registerInteraction(tui, ui, "list", {
		getEditor,
		canHandle: () => available,
		onKey: () => ++attempts > 1,
	});
	assert.equal(binding.hint(), "");
	send(F3);
	available = true;
	keys.setUserBindings({ "tui.select.cancel": ["escape", "f3"] });
	assert.equal(binding.conflict(), "tui.select.cancel");
	assert.equal(binding.hint(), "");
	send(F3, "\x1b[20~");
	keys.setUserBindings({});
	editor.isShowingAutocomplete = () => true;
	send(F3);
	editor.isShowingAutocomplete = () => false;
	editor.isInPaste = true;
	send(F3);
	editor.isInPaste = false;
	assert.equal(binding.hint(), "F3");
	const paste = `\x1b[200~${F3}\x1b[201~`;
	send(paste, "\x1b[13;2~", "\x1b[13;1:2~", "\x1b[13;1:3~");
	assert.equal(attempts, 0);
	send(F3, "\x1b[13~");
	assert.equal(attempts, 2);
	// Pi itself filters key releases. The first onKey declined the action.
	assert.deepEqual(editor.received, [F3, F3, "\x1b[20~", F3, F3, paste, "\x1b[13;2~", "\x1b[13;1:2~", F3]);
	binding.dispose();
});

for (const mode of ["regular", "fullscreen"]) {
	test(`shared interaction: ${mode} panel receives its own key, not its child's or approval's`, t => {
		const { tui, ui, editor, getEditor, send, fullscreen } = screen(t);
		if (mode === "fullscreen") fullscreen();
		const panel = surface();
		const calls: string[] = [];
		const visit = claimPopup(tui, panel, () => {});
		const overlay = mode === "fullscreen" ? tui.showOverlay(panel, { nonCapturing: true }) : undefined;
		let busy = false;
		const ask = registerInteraction(tui, ui, "ask", {
			getEditor,
			getPanel: () => panel,
			canHandle: () => !busy,
			allowSwitch: () => true,
			onKey(from) {
				calls.push(from);
				if (from === "panel") {
					visit.release();
					if (overlay) overlay.hide();
					else tui.setFocus(editor);
				} else if (overlay) overlay.focus();
				else tui.setFocus(panel);
				return true;
			},
		});
		const list = registerInteraction(tui, ui, "list", {
			getEditor,
			onKey(from) { calls.push(from); return true; },
		});
		const selector = surface();
		tui.setFocus(selector);
		send(F2);
		assert.deepEqual(selector.received, [F2]);
		tui.setFocus(editor);
		send(F2, "x", ESC);
		assert.deepEqual(panel.received, ["x", ESC]);
		busy = true;
		send(F2, F3);
		assert.deepEqual(panel.received, ["x", ESC, F2, F3]);
		busy = false;
		const child = surface();
		visit.include(child);
		const detail = tui.showOverlay(child);
		send(F2, F3, ESC);
		assert.deepEqual(child.received, [F2, F3, ESC]);
		detail.hide();
		const approval = surface();
		const modal = tui.showOverlay(approval);
		send(F2, F3, "\r");
		assert.deepEqual(approval.received, [F2, F3, "\r"]);
		modal.hide();
		send(F3, F2);
		assert.deepEqual(calls, ["editor", "peer", "panel"]);
		assert.ok(editor.focused);
		ask.dispose();
		list.dispose();
	});
}

test("shared interaction: a fullscreen controller can take and release focus without an overlay", t => {
	const { tui, ui, editor, getEditor, send, fullscreen } = screen(t);
	fullscreen();
	const controller = surface();
	let visit: ReturnType<typeof claimPopup> | undefined;
	function close() {
		visit?.release();
		visit = undefined;
		if (controller.focused) tui.setFocus(editor);
	}
	const reading = registerInteraction(tui, ui, "reading", {
		getEditor,
		getPanel: () => controller,
		onKey(from) {
			if (from === "panel") close();
			else {
				visit = claimPopup(tui, controller, close);
				tui.setFocus(controller);
			}
			return true;
		},
	});
	const btw = registerInteraction(tui, ui, "btw", { getEditor, onKey: () => assert.fail("did not yield") });
	const F8 = "\x1b[19~";
	send(F8, F1);
	assert.equal(tui.hasOverlay(), false);
	assert.deepEqual(controller.received, [F1]);
	send(F8);
	assert.ok(editor.focused);
	reading.dispose();
	btw.dispose();
});

test("shared interaction: an unfocused approval still blocks shortcuts; navigation is panel-local", t => {
	const { tui, ui, editor, getEditor, send } = screen(t);
	const binding = registerInteraction(tui, ui, "btw", { getEditor, onKey: () => assert.fail("stole focus") });
	const modal = tui.showOverlay(surface());
	tui.setFocus(editor);
	assert.equal(binding.hint(), "");
	send(F1);
	modal.hide();
	binding.dispose();
	assert.equal(readPanelNavigation(ESC), "cancel");
	assert.equal(readPanelNavigation("\x1b[6~"), "pageDown");
	assert.equal(readPanelNavigation("\x1b[1;1:2A"), "up");
	assert.equal(readPanelNavigation("\x1b[13;1:2u"), undefined);
	assert.equal(readPanelNavigation("a"), undefined);
});
