import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionContext, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container, stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth,
	type Component, type TUI, type TuiInputListener,
} from "@earendil-works/pi-tui";
import type { BtwRequest, BtwResult, BtwThinking } from "../../../mpep/btw/core/contracts.ts";
import type { BtwServices } from "../../../mpep/btw/host/host.ts";
import type { AskCard } from "../../../mpep/shared/ask.ts";
import { editorTheme, MemoryTerminal } from "../../path-links/terminal.ts";

// No user settings, actual editor shortcuts, filesystem sessions or clipboard.
const root = join(tmpdir(), `btw-host-${randomUUID()}`);
Object.assign(process.env, { PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1", HOME: root, USERPROFILE: root });
const { initTheme, SessionManager } = await import("@earendil-works/pi-coding-agent");
const { theme } = await import("../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
const { createChatViewport } = await import("../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js");
const { createInteractiveTuiReference } = await import("../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js");
const { StylizedDesignEditor } = await import("../../../mpep/terminal-interaction/terminal-editor-enhancer.ts");
const { installAskWidget } = await import("../../../mpep/ask/widget.ts");
const { installListWidget } = await import("../../../mpep/list/widget.ts");
const { createList } = await import("../../../mpep/list/model.ts");
const { reloadLanguageSettings } = await import("../../../mpep/shared/i18n/index.ts");
export const { BtwHost } = await import("../../../mpep/btw/host/host.ts");
initTheme("dark");

export const f1 = "\x1bOP";
export const f2 = "\x1bOQ";
export const session = () => SessionManager.inMemory(root, { id: "fixture" });
export const card = (id: string): AskCard => ({ questionId: id, question: `Question ${id}`, options: [] });

export function transport(getThinking?: () => BtwThinking) {
	const calls: { request: BtwRequest; reply: PromiseWithResolvers<BtwResult> }[] = [];
	const released: number[] = [];
	const copies: string[] = [];
	let count = 0;
	const services: BtwServices = {
		capture: () => {
			const id = ++count;
			return {
				thinking: getThinking?.(),
				respond: request => {
					const reply = Promise.withResolvers<BtwResult>();
					calls.push({ request, reply });
					return reply.promise;
				},
				release: () => released.push(id),
			};
		},
		copy: text => { copies.push(text); return true; },
	};
	return { calls, released, copies, services, captures: () => count };
}

type Widget = Component & { dispose?(): void };

/** Only the extension registration calls are synthetic. Pi paints the actual
 * dock, routes SGR mouse sequences and keys, and owns all focus transitions. */
export function screen(t: TestContext, manager = session(), locale = "en", mode: TUI["mode"] = "fullscreen") {
	process.env.LANGUAGE = process.env.LC_ALL = locale;
	reloadLanguageSettings();
	const terminal = new MemoryTerminal(92, 28);
	const escaped: string[] = [];
	const renderer = mode === "regular"
		? new TuiMainScreen(terminal)
		: new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			wheelScrollLines: 6,
			copySelection: async () => { escaped.push("host copy"); return false; },
			openUrl: () => escaped.push("open"),
			onRightClickPaste: () => escaped.push("paste"),
		});
	const tui = createInteractiveTuiReference(() => renderer);
	const keys = {
		getKeys: (name: string) => name === "app.clear" ? ["ctrl+c"] : [],
		matches: (data: string, name: string) => name === "app.clear" && data === "fixture:warn",
	} as unknown as AppKeys;
	const editor = new StylizedDesignEditor(tui, editorTheme, keys, { embedWorkingStatus: true });
	editor.onSubmit = () => escaped.push("main submit");
	editor.setText("main-draft");
	const slot = new Container();
	slot.addChild(editor);
	const widgets = new Container();
	const mounted = new Map<string, Widget>();
	if (renderer instanceof TuiAltScreen) {
		const viewport = createChatViewport({
			document: new Container(), pendingMessages: new Container(), status: new Container(),
			widgetsAbove: widgets, editor: slot, footer: { render: () => ["footer"], invalidate() {} },
		});
		tui.addChild(viewport.root);
		renderer.setLayoutRoot(viewport.root);
	} else {
		tui.addChild(widgets);
		tui.addChild(slot);
	}
	tui.setFocus(editor);
	const notices: string[] = [];
	let subscriptions = 0;
	const ui = {
		theme,
		setWidget(key: string, factory?: (tui: TUI) => Widget) {
			mounted.get(key)?.dispose?.();
			mounted.delete(key);
			if (factory) mounted.set(key, factory(tui));
			widgets.clear();
			for (const widget of mounted.values()) widgets.addChild(widget);
			tui.requestRender();
		},
		onTerminalInput(listener: TuiInputListener) {
			const off = tui.addInputListener(listener);
			subscriptions++;
			return () => {
				subscriptions--;
				off();
			};
		},
		notify: (message: string) => notices.push(message),
	};
	const ctx = { mode: "tui", hasUI: true, sessionManager: manager, ui } as unknown as ExtensionContext;
	const pending: AskCard[] = [];
	const answers: [string, string][] = [];
	let ask: ReturnType<typeof installAskWidget> | undefined;
	let list: ReturnType<typeof installListWidget> | undefined;
	function peers() {
		const state = createList("fixture", "Checklist", "Long plan", Array.from({ length: 58 }, (_, index) => ({
			id: String(index + 1), title: `Step-${String(index + 1).padStart(2, "0")}`, description: `Details-${index + 1}`,
		})));
		list = installListWidget(ctx, () => state);
		ask = installAskWidget(ctx, () => pending, (id, answer) => {
			answers.push([id, answer]);
			pending.shift();
			ask!.changed();
		});
		return { ask, list };
	}
	function add(...cards: AskCard[]) {
		pending.push(...cards);
		ask?.changed();
	}
	function rawLines() {
		return renderer instanceof TuiAltScreen
			? renderer.getScreenLines()
			: renderer.captureRenderState().previousLines;
	}
	function lines() {
		tui.renderNow();
		return rawLines().map(stripTerminalSequences);
	}
	function frame() { return lines().join("\n"); }
	function point(text: string, dx = 0) {
		const rows = lines();
		const y = rows.findIndex(row => row.includes(text));
		assert.ok(y >= 0, `Missing ${text}:\n${rows.join("\n")}`);
		return { x: visibleWidth(rows[y].slice(0, rows[y].indexOf(text))) + dx, y };
	}
	function input(...data: string[]) {
		for (const key of data) terminal.input!(key);
	}
	function press(text: string, dx = 0) {
		const { x, y } = point(text, dx);
		const sgr = `\x1b[<0;${x + 1};${y + 1}`;
		input(sgr + "M");
		return () => input(sgr + "m");
	}
	function click(text: string, dx = 0) { press(text, dx)(); }
	function button(name: "btw" | "ask" | "list") { click(`── ${name}`, 3); }
	function wheel(text: string, down = true) {
		const { x, y } = point(text);
		input(`\x1b[<${down ? 65 : 64};${x + 1};${y + 1}M`);
	}
	async function settle() { await tick(); return frame(); }
	async function resize(columns: number, rows: number) {
		terminal.columns = columns;
		terminal.rows = rows;
		tui.renderNow(true);
		return settle();
	}
	tui.start();
	t.after(() => {
		ask?.dispose();
		list?.dispose();
		for (const widget of mounted.values()) widget.dispose?.();
		editor.dispose();
		tui.stop();
		assert.deepEqual(escaped, []);
	});
	return {
		tui, renderer, ctx, editor, slot, mounted, terminal, notices, answers, pending,
		peers, add, frame, rawLines, lines, point, input, press, click, button, wheel, settle, resize,
		subscriptions: () => subscriptions,
	};
}
