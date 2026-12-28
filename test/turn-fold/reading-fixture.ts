import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import type { TestContext } from "node:test";
import type { ExtensionAPI, KeybindingsManager, ToolRenderers } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Component, TUI, TuiInputListener } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };
import type { ReadingBlock, ReadingTarget } from "../../mpep/shared/reading/targets.ts" with { "resolution-mode": "import" };

type Widget = Component & { dispose?(): void };
export function fold(target: ReadingTarget | undefined) {
	assert.ok(target && target.kind === "fold");
	assert.ok(target.current(), `stale ${target.label}`);
	return target;
}

export async function setup(t: TestContext, mode: ReadingBlock["mode"], navigation = false) {
	// Isolate the profile before importing Pi, the manager or the extensions.
	const { theme } = await import("../shared/transcript-fixture.ts");
	const { MemoryTerminal, editorTheme } = await import("../path-links/terminal.ts");
	const { resolve } = await import("import-meta-resolve");
	const agent = resolve("@earendil-works/pi-coding-agent", pathToFileURL("package.json").href);
	const { createInteractiveTuiReference } = await import(new URL("./modes/interactive/tui-renderer.js", agent).href);
	const pi = await import("@earendil-works/pi-coding-agent");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { Container, ScrollView, TuiMainScreen, TuiAltScreen, VStack, stripTerminalSequences } = await import("@earendil-works/pi-tui");
	const { default: turnFold } = await import("../../mpep/turn-fold/index.ts");
	const { readingProvider } = await import("../../mpep/shared/reading/targets.ts");
	const state = await import("../../mpep/turn-fold/state/turn-manager.ts");
	const terminal = new MemoryTerminal(88, 36);
	const renderer = mode === "regular" ? new TuiMainScreen(terminal, false) :
		new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const tui: TUI = createInteractiveTuiReference(() => renderer);
	const document = new Container();
	const chat = new Container();
	document.addChild(new Container());
	document.addChild(new Container());
	document.addChild(chat);
	const widgets = new Container();
	const dock = new Container();
	const editor = new pi.CustomEditor(tui, editorTheme, { matches: () => false } as unknown as KeybindingsManager);
	editor.setText("still editing");
	dock.addChild(editor);
	for (const section of [document, widgets, dock]) renderer.addChild(section);
	if (renderer instanceof TuiAltScreen) {
		const transcript = new ScrollView(document, { primary: true, follow: "end" });
		renderer.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, widgets, dock]));
	}
	renderer.setFocus(editor);
	const mounted = new Map<string, Widget>();
	const ctx = {
		hasUI: true, mode: "tui",
		ui: {
			theme, notify: assert.fail,
			onTerminalInput: (listener: TuiInputListener) => tui.addInputListener(listener),
			setWidget(name: string, factory?: (host: TUI) => Widget) {
				const old = mounted.get(name);
				if (old) {
					old.dispose?.();
					mounted.delete(name);
					widgets.removeChild(old);
				}
				if (!factory) return;
				const widget = factory(tui);
				mounted.set(name, widget);
				widgets.addChild(widget);
			},
		},
	};
	let resolveTool: Parameters<ExtensionAPI["registerToolRenderer"]>[0] | undefined;
	function load(extension: (api: ExtensionAPI) => void) {
		const callbacks = new Map<string, (() => void)[]>();
		extension({
			on(name: string, fn: (event: object, context: object) => void) {
				const list = callbacks.get(name) ?? [];
				list.push(() => fn({}, ctx));
				callbacks.set(name, list);
			},
			registerToolRenderer(resolver) { resolveTool = resolver; },
		} as ExtensionAPI);
		for (const start of callbacks.get("session_start")!) start();
		let active = true;
		const shutdown = () => {
			if (!active) return;
			active = false;
			for (const stop of callbacks.get("session_shutdown")!) stop();
		};
		t.after(shutdown);
		return shutdown;
	}
	const shutdown = load(turnFold);
	if (navigation) load((await import("../../mpep/turn-navigator/index.ts")).default);
	const provider = () => readingProvider(tui, "turn-fold");
	assert.ok(provider());
	assert.equal(readingProvider(renderer, "turn-fold"), undefined, "mount on the stable proxy, not its renderer");
	renderer.start();
	t.after(() => renderer.stop({ preserveScreen: true }));
	const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
	function paint() {
		renderer.renderNow();
		renderer.renderNow();
		if (renderer instanceof TuiAltScreen) return plain(renderer.getScreenLines());
		const focus = renderer.getFocusedComponent();
		return plain(focus && focus !== editor ? focus.render(terminal.columns) : renderer.render(terminal.columns));
	}
	function read(component: Component, visit = {}) {
		const cache = Reflect.get(chat, "childLines");
		const rows = cache.entries[cache.children.indexOf(component)].lines as readonly string[];
		assert.ok(rows.length);
		const width = mode === "regular" ? terminal.columns - 1 : cache.width;
		const block = { component, document, lines: rows, width, visit, mode };
		const projection = provider()!(block);
		const lines = projection?.lines ?? rows;
		const targets = projection?.targets ?? [];
		for (const target of targets) assert.ok(stripTerminalSequences(lines[target.row]).includes(target.label));
		return { block, lines, targets, retained: projection?.retained, text: plain(lines) };
	}
	function work(hidden = false, definition?: ToolRenderers) {
		state.markRunStart();
		const call = { type: "toolCall" as const, name: "read", id: "one", arguments: { path: "./visible.txt" } };
		const message = fauxAssistantMessage([
			{ type: "thinking", thinking: "private-source" }, call,
			{ type: "thinking", thinking: "never-disclose", redacted: true },
			{ type: "text", text: "final-answer" },
		]);
		state.observeAssistant(message, true);
		const assistant = new pi.AssistantMessageComponent(message, hidden, undefined, undefined, 1, [
			(value, context) => context.messageType === "assistant-thinking" ? "filtered-thought" : value,
		]);
		chat.addChild(assistant);
		state.finishAssistant(message);
		const tool = new pi.ToolExecutionComponent("read", "one", call.arguments, {},
			resolveTool!("read", () => definition ?? pi.createReadToolDefinition(".") as ToolRenderers), tui, ".");
		chat.addChild(tool);
		const result = { content: [{ type: "text", text: "tool-detail" }], isError: false };
		tool.updateResult(result);
		state.observeToolResult("one", result, false, false);
		state.endLiveCollection();
		const group = [...state.turnStates.values()][0];
		const process = state.getMessageState(message)!.process!;
		return { assistant, tool, process, group, message };
	}
	function send(...keys: string[]) { for (const key of keys) terminal.input!(key); }
	return {
		pi, state, chat, document, renderer, tui, editor, provider, plain, work, read, send, paint, shutdown,
		reload: () => load(turnFold), unmount: () => ctx.ui.setWidget("turn-fold-reading"),
	};
}
