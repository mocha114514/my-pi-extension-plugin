import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const call = (path: string, id = "reuse") => ({ type: "toolCall" as const, name: "read", id, arguments: { path } });
const text = (value: string) => ({ type: "text" as const, text: value });
const result = (value: string, toolCallId = "reuse") => ({
	role: "toolResult", toolCallId, toolName: "read", content: [text(value)], isError: false, timestamp: 10,
});

async function setup(t: TestContext, tools?: "native" | "regular" | "fullscreen") {
	// Load Pi only after the memory terminal fixture has isolated its theme and profile.
	const { transcriptFixture, theme } = await import("../shared/transcript-fixture.ts");
	const { InteractiveMode, SettingsManager, ToolExecutionComponent } = await import("@earendil-works/pi-coding-agent");
	const originalContext = Reflect.get(ToolExecutionComponent.prototype, "getRenderContext");
	const { resolve } = await import("import-meta-resolve");
	const agent = resolve("@earendil-works/pi-coding-agent", pathToFileURL("package.json").href);
	const { KeybindingsManager } = await import(new URL("./core/keybindings.js", agent).href);
	const { Container, getKeybindings, setKeybindings, stripTerminalSequences, TuiMainScreen, visibleWidth } =
		await import("@earendil-works/pi-tui");
	const originalMainRender = TuiMainScreen.prototype.render;
	const { fauxAssistantMessage: assistant } = await import("@earendil-works/pi-ai");
	const { default: turnFold } = await import("../../mpep/turn-fold/index.ts");
	const f = transcriptFixture();
	const keys = getKeybindings();
	const handlers = new Map<string, (event: object) => void>();
	let resolveTool: Parameters<ExtensionAPI["registerToolRenderer"]>[0] | undefined;
	const main = tools === "native" || tools === "regular" ? new TuiMainScreen(f.terminal, false) : undefined;
	const tui = main ?? f.tui;
	if (main) {
		f.tui.stop({ preserveScreen: true });
		for (const child of f.tui.children) main.addChild(child);
		main.start();
	}
	t.after(() => {
		tui.stop({ preserveScreen: true });
		handlers.get("session_shutdown")?.({});
		setKeybindings(keys);
		assert.equal(Reflect.get(ToolExecutionComponent.prototype, "getRenderContext"), originalContext);
		assert.equal(TuiMainScreen.prototype.render, originalMainRender);
	});
	if (tools !== "native") {
		turnFold({
			on(name: string, handler: (event: object) => void) {
				const previous = handlers.get(name);
				handlers.set(name, event => { previous?.(event); handler(event); });
			},
			registerToolRenderer(resolve) { resolveTool = resolve; },
		} as ExtensionAPI);
		assert.ok(handlers.has("message_start"));
	}

	f.terminal.rows = 48;
	f.chat.clear();
	f.document.removeChild(f.document.children[0]);
	const [, pendingMessagesContainer, , , editorContainer] = tui.children;
	assert.ok(editorContainer instanceof Container);
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const copied: string[] = [];
	if (tools) {
		const { editorTheme } = await import("../path-links/terminal.ts");
		const { StylizedDesignEditor } = await import("../../mpep/terminal-interaction/terminal-editor-enhancer.ts");
		const draft = new StylizedDesignEditor(tui, editorTheme, keybindings, { paddingX: 1 }, {
			copyText: async value => { copied.push(value); },
		});
		editorContainer.clear();
		editorContainer.addChild(draft);
		t.after(() => draft.dispose());
	}
	const [editor] = editorContainer.children;
	Reflect.set(editor, "keybindings", keybindings);

	// Actual InteractiveMode input, selector, event and replay methods; no agent or tools run.
	const host = Object.create(InteractiveMode.prototype);
	const session = {
		isStreaming: false, autoCompactionEnabled: true, steeringMode: "all", followUpMode: "all",
		modelRuntime: { getAvailableSnapshot: () => [], getModel: () => undefined },
		getToolDefinition: () => undefined,
		extensionRunner: {
			getMessageRenderer: () => undefined, getEntryRenderer: () => undefined,
			resolveToolRenderers(name: string, base: () => ToolRenderers | undefined) {
				return resolveTool ? resolveTool(name, base) : base();
			},
		},
	};
	const entries: object[] = [];
	const history = () => entries;
	const settings = SettingsManager.inMemory({
		markdown: { showLinkUrls: false },
		notices: { cacheMisses: false, cacheWarming: true },
	});
	Object.defineProperties(host, {
		session: { value: session },
		sessionManager: { value: { getCwd: () => ".", getBranch: history, getEntries: history, buildContextEntries: history } },
		settingsManager: { value: settings },
	});
	Object.assign(host, {
		isInitialized: true, ui: tui, renderer: tui, chatContainer: f.chat,
		editorContainer, pendingMessagesContainer, builtInHeader: new Container(), loadedResourcesContainer: new Container(),
		editor, defaultEditor: editor, keybindings, outputPad: 1, toolOutputExpanded: false, hideThinkingBlock: false,
		pendingTools: new Map(), entriesRenderedByBoundaryCompaction: new Set(),
		pendingBashComponents: [], getAllQueuedMessages: () => ({ steering: [], followUp: [] }),
		themeController: { getThemeSelection: () => "dark", getTerminalTheme: () => undefined },
		footer: { invalidate() {} },
		extensionDialogs: [],
		programStatus: { handleEvent() {}, setBlocked() {} },
		getMarkdownTransformers: () => [],
		// Only the renderer comparisons exercise Pi's actual built-in resolution chain.
		...(tools ? {} : { getRegisteredToolDefinition: () => undefined }),
		maybeShowThinkingDropNotice() {}, maybeSuggestBugReport() {},
		createExtensionUIContext: () => ({
			getToolsExpanded: () => host.toolOutputExpanded,
			theme: { ...theme, italic: (s: string) => s },
		}),
	});
	if (tools) {
		const { createInteractiveTuiReference } = await import(new URL("./modes/interactive/tui-renderer.js", agent).href);
		host.ui = createInteractiveTuiReference(() => host.renderer);
	}
	host.setupKeyHandlers();
	tui.setFocus(editor);
	const input = (data: string) => Reflect.get(f.terminal, "input")(data);
	function screen() {
		tui.renderNow();
		const lines = main ? main.captureRenderState().previousLines.map(stripTerminalSequences) : f.screen();
		return lines.map(line => line.replace(/┃$/, "").trimEnd()).filter(Boolean).join("\n");
	}
	function click(label: string, count = 1) {
		f.tui.renderNow();
		const lines = f.screen().slice(0, f.transcript.viewportHeight);
		const y = lines.findIndex(line => line.includes(label));
		assert.ok(y >= 0, `missing ${label} in ${lines.map(line => line.trimEnd()).join("|")}`);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
		for (let i = 0; i < count; i++) {
			f.terminal.mouse(0, x, y);
			f.terminal.mouse(0, x, y, true);
		}
	}
	function toggle(id: "show-link-urls" | "cacheMisses" | "cacheWarming" | "compactionCosts") {
		const value = () => id === "show-link-urls" ? settings.getShowLinkUrls() : settings.getNotices()[id];
		const before = value();
		host.showSettingsSelector();
		host.editorContainer.children[0].getSettingsList().selectItem(id === "show-link-urls" ? id : "notices");
		if (id !== "show-link-urls") {
			input("\r");
			const index = ["cacheMisses", "cacheWarming", "compactionCosts"].indexOf(id);
			for (let i = 0; i < index; i++) input("\x1b[B");
		}
		input("\r");
		assert.equal(value(), !before);
		if (id !== "show-link-urls") input("\x1b");
		input("\x1b");
		assert.equal(host.editorContainer.children[0], editor);
	}
	function persist(message: object) {
		entries.push({ type: "message", id: String(entries.length), timestamp: "2026-01-01T00:00:00Z", message });
	}
	function replay() {
		f.chat.clear();
		host.renderSessionEntries(entries);
	}
	async function send(type: string, data: object = {}) {
		const event = { type, ...data };
		handlers.get(type)?.(event);
		await host.handleEvent(event);
		// Pi appends the message only after notifying the UI, never on a delta.
		if (type === "message_end" && "message" in data) persist(data.message as object);
	}
	async function start(message: ReturnType<typeof assistant>) {
		await send("message_start", { message });
		await send("message_update", { message });
		return host.streamingComponent;
	}
	async function run() {
		replay();
		session.isStreaming = true;
		await send("agent_start");
	}
	function settle() {
		session.isStreaming = false;
		handlers.get("agent_settled")?.({});
	}
	persist({ role: "user", content: "first-question", timestamp: 1 });
	return { ...f, tui, host, assistant, entries, persist, replay, input, screen, click, toggle, send, start, run, settle, copied };
}

for (const mode of ["native", "regular", "fullscreen"] as const) {
	test(`built-in read: Ctrl+O and individual disclosure on ${mode}`, async t => {
		const f = await setup(t, mode);
		assert.equal(f.host.ui.mode, mode === "fullscreen" ? "fullscreen" : "regular");
		f.persist(f.assistant(call("success.txt", "first"), { timestamp: 2, stopReason: "toolUse" }));
		f.persist(result("READ_SUCCESS", "first"));
		f.persist(f.assistant(call("failure.txt", "second"), { timestamp: 3, stopReason: "toolUse" }));
		// Native read keeps a short error preview when collapsed. Test the actual detail beyond it.
		f.persist({ ...result("error line\n".repeat(11) + "READ_FAILURE", "second"), isError: true });
		f.persist(f.assistant("final-answer", { timestamp: 4 }));
		f.replay();
		const details = () => f.screen().match(/READ_SUCCESS|READ_FAILURE/g) ?? [];
		const both = ["READ_SUCCESS", "READ_FAILURE"];
		assert.deepEqual(details(), []);
		f.host.editor.setText("draft-only");
		f.input("\x01"); // Select the draft before using the host shortcuts.
		f.input("\x0f");
		assert.equal(f.host.toolOutputExpanded, true);
		assert.match(f.screen(), /success\.txt[\s\S]+failure\.txt/);
		assert.deepEqual(details(), mode === "fullscreen" ? [] : both);
		f.input("\x14");
		assert.equal(f.host.hideThinkingBlock, true);
		assert.deepEqual(details(), mode === "fullscreen" ? [] : both);
		f.input("\x03");
		await Promise.resolve();
		assert.deepEqual(f.copied, ["draft-only"]);
		assert.equal(f.host.editor.getText(), "draft-only");
		if (mode === "fullscreen") {
			f.click("success.txt");
			assert.deepEqual(details(), ["READ_SUCCESS"]);
			f.click("failure.txt");
			assert.deepEqual(details(), both);
			f.click("success.txt");
			assert.deepEqual(details(), ["READ_FAILURE"]);
		}
		f.input("\x0f");
		assert.equal(f.host.toolOutputExpanded, false);
		assert.deepEqual(details(), []);
		f.input("\x0f");
		assert.deepEqual(details(), mode === "fullscreen" ? [] : both);
		f.replay();
		assert.deepEqual(details(), mode === "fullscreen" ? [] : both);
	});
}

test("built-in read: remounting the same expanded tree does not transfer global detail into fullscreen", async t => {
	const f = await setup(t, "fullscreen");
	const { TuiMainScreen, stripTerminalSequences } = await import("@earendil-works/pi-tui");
	f.persist(f.assistant([thought("remounted-detail"), call("shared.txt")], { timestamp: 2, stopReason: "toolUse" }));
	f.persist(result("SHARED_DETAIL"));
	f.replay();
	f.input("\x0f");
	assert.doesNotMatch(f.screen(), /SHARED_DETAIL|remounted-detail/);

	// Pi retains both the tool instances and their UI proxy across renderer changes.
	const main = new TuiMainScreen(f.terminal, false);
	f.tui.stop({ preserveScreen: true });
	try {
		f.host.renderer = main;
		for (const child of f.tui.children) main.addChild(child);
		main.invalidate();
		main.start();
		main.renderNow();
		const regular = main.captureRenderState().previousLines.map(stripTerminalSequences).join("\n");
		assert.match(regular, /SHARED_DETAIL/);
		assert.match(regular, /remounted-detail/);
	} finally {
		main.stop({ preserveScreen: true });
		f.host.renderer = f.tui;
		f.tui.invalidate();
		f.tui.start();
	}
	assert.match(f.screen(), /shared\.txt/);
	assert.doesNotMatch(f.screen(), /SHARED_DETAIL|remounted-detail/);
	f.click("shared.txt");
	assert.match(f.screen(), /SHARED_DETAIL/);
});

for (const mode of ["regular", "fullscreen"] as const) {
	test(`built-in read: later partial and final results respect an earlier Ctrl+O on ${mode}`, async t => {
		const f = await setup(t, mode);
		await f.run();
		f.input("\x0f");
		const tool = call("later.txt");
		const event = { toolCallId: tool.id, toolName: tool.name, args: tool.arguments };
		const message = f.assistant(tool, { timestamp: 3, stopReason: "toolUse" });
		await f.start(message);
		await f.send("message_end", { message });
		await f.send("tool_execution_start", event);
		await f.send("tool_execution_update", { ...event, partialResult: result("READ_PARTIAL") });
		assert.match(f.screen(), /later\.txt/);
		assert.equal(f.screen().includes("READ_PARTIAL"), mode === "regular");
		const final = result("READ_FINAL");
		await f.send("tool_execution_end", { ...event, result: final, isError: false });
		await f.send("message_end", { message: final });
		f.settle();
		assert.doesNotMatch(f.screen(), /READ_PARTIAL/);
		assert.equal(f.screen().includes("READ_FINAL"), mode === "regular");
		if (mode === "fullscreen") f.click("later.txt");
		assert.match(f.screen(), /READ_FINAL/);
		f.input("\x0f");
		assert.doesNotMatch(f.screen(), /READ_FINAL/);
	});
}

test("Ctrl+O/T update the attached streaming component synchronously without replay", async t => {
	const f = await setup(t);
	await f.run();
	const row = await f.start(f.assistant({ type: "thinking", thinking: "live-thought" }));
	const children = f.chat.children;
	assert.match(f.screen(), /live-thought/);
	f.input("\x14");
	assert.equal(f.host.hideThinkingBlock, true);
	assert.doesNotMatch(f.screen(), /live-thought/);
	f.input("\x0f");
	assert.equal(f.host.toolOutputExpanded, true);
	f.input("\x0f");
	f.input("\x14");
	assert.equal(f.host.toolOutputExpanded, false);
	assert.match(f.screen(), /live-thought/);
	assert.equal(f.chat.children, children);
	assert.ok(f.chat.children.includes(row));
});

const thought = (thinking: string) => ({ type: "thinking" as const, thinking });

for (const mode of ["regular", "fullscreen"] as const) {
	test(`completed thinking follows Ctrl+O and Ctrl+T only on the regular screen: ${mode}`, async t => {
		const f = await setup(t, mode);
		await f.run();
		const message = f.assistant([thought("sample-detail"), text("sample-answer")], { timestamp: 2 });
		await f.start(message);
		await f.send("message_end", { message });
		f.settle();

		const rows = () => f.screen().match(/sample-detail|Thinking\.\.\.|sample-answer/g);
		const closed = ["sample-answer"];
		const placeholder = ["Thinking...", "sample-answer"];
		const open = mode === "regular" ? ["sample-detail", "sample-answer"] : placeholder;
		assert.deepEqual(rows(), closed);
		f.input("\x0f");
		assert.deepEqual(rows(), open);
		f.input("\x14");
		assert.deepEqual(rows(), placeholder);
		f.replay();
		assert.deepEqual(rows(), placeholder);
		f.input("\x14");
		assert.deepEqual(rows(), open);
		f.replay();
		assert.deepEqual(rows(), open);
		if (mode === "fullscreen") {
			f.click("Thinking...");
			assert.deepEqual(rows(), ["sample-detail", "sample-answer"]);
		}
		f.input("\x0f");
		assert.deepEqual(rows(), closed);
	});
}

test("regular disclosure requires a known, visible source for each thought in a shared group", async t => {
	const f = await setup(t, "regular");
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	f.persist(f.assistant([thought("sample-one"), call("sample.txt")], { timestamp: 2, stopReason: "toolUse" }));
	f.persist(result("SAMPLE_RESULT"));
	f.persist(f.assistant([
		thought("sample-two"),
		{ ...thought("redaction-placeholder"), redacted: true },
		text("sample-answer"),
	], { timestamp: 3 }));
	f.input("\x0f");
	f.replay();
	const owners = f.chat.children.filter(child => child instanceof AssistantMessageComponent);
	assert.equal(owners.length, 2);
	const rows = () => f.screen().match(/sample-one|sample-two|redaction-placeholder|SAMPLE_RESULT|sample-answer/g);
	const firstOnly = ["sample-one", "SAMPLE_RESULT", "sample-answer"];
	assert.deepEqual(rows(), ["sample-one", "SAMPLE_RESULT", "sample-two", "sample-answer"]);
	owners[1].setHideThinkingBlock(true);
	assert.deepEqual(rows(), firstOnly);
	Reflect.set(owners[1], "hideThinkingBlock", undefined);
	assert.deepEqual(rows(), firstOnly);
	owners[1].setHideThinkingBlock(false);
	owners[0].setHideThinkingBlock(true);
	assert.deepEqual(rows(), ["SAMPLE_RESULT", "sample-two", "sample-answer"]);

	// Pi can mount the transcript in multiple passes. The second owner is not present yet.
	f.chat.clear();
	f.host.renderSessionEntries(f.entries.slice(0, -1));
	assert.deepEqual(rows(), ["sample-one", "SAMPLE_RESULT"]);
	const mode = f.tui.mode;
	try {
		Reflect.set(f.tui, "mode", "unknown");
		assert.doesNotMatch(f.screen(), /sample-one|sample-two|redaction-placeholder/);
	} finally {
		Reflect.set(f.tui, "mode", mode);
	}
});

for (const choice of ["default", "before first reply", "during reply", "collapse again"] as const) {
	test(`new process matches Pi's expansion on settlement and replay: ${choice}`, async t => {
		const f = await setup(t);
		await f.run();
		if (choice === "before first reply") f.input("\x0f");
		const work = [text("process-step"), thought("details")];
		await f.start(f.assistant(work, { timestamp: 2 }));
		if (choice === "during reply" || choice === "collapse again") f.input("\x0f");
		if (choice === "collapse again") f.host.setToolsExpanded(false);
		const expanded = choice === "before first reply" || choice === "during reply";
		assert.equal(f.host.toolOutputExpanded, expanded);
		const message = f.assistant([...work, text("answer-42")], { timestamp: 2 });
		await f.send("message_end", { message });
		f.settle();

		// Pi's transient status is not in history. Compare the actual disclosure and its contents.
		const visible = () => f.screen().match(/[▶▼] Cooking process|process-step|Thinking\.\.\.|details|answer-42/g);
		const live = visible();
		f.replay();
		const replay = visible();
		assert.deepEqual(replay, expanded
			? ["▼ Cooking process", "process-step", "Thinking...", "answer-42"]
			: ["▶ Cooking process", "answer-42"]);
		assert.deepEqual(live, replay);
	});
}

test("a new process inherits global expansion without reopening a manually closed earlier one", async t => {
	const f = await setup(t);
	f.persist(f.assistant([thought("old-details"), text("old-answer")], { timestamp: 2 }));
	f.persist({ role: "user", content: "second-question", timestamp: 3 });
	await f.run();
	f.input("\x0f");
	assert.match(f.screen(), /▼ Cooking process/);
	f.click("Cooking process", 2);
	assert.match(f.screen(), /▶ Cooking process/);
	const message = f.assistant([thought("new-details"), text("new-answer")], { timestamp: 4 });
	await f.start(message);
	f.click("Thinking...");
	assert.match(f.screen(), /new-details/);
	await f.send("message_end", { message });
	f.settle();
	assert.deepEqual(f.screen().match(/[▶▼] Cooking process|\w+-(?:details|answer)/g), [
		"▶ Cooking process", "old-answer", "▼ Cooking process", "new-details", "new-answer",
	]);
});

test("Ctrl+T closes prior individual thoughts only on entering hidden mode", async t => {
	const f = await setup(t);
	f.persist(f.assistant([thought("first-secret"), text("between"), thought("second-secret"), text("final-answer")]));
	f.replay();
	f.input("\x0f");
	f.click("Thinking...");
	f.click("Thinking...");
	const visible = () => f.screen().match(/\w+-secret|Thinking\.\.\.|between|final-answer/g);
	assert.deepEqual(visible(), ["first-secret", "between", "second-secret", "final-answer"]);
	f.input("\x14");
	assert.equal(f.host.hideThinkingBlock, true);
	assert.deepEqual(visible(), ["Thinking...", "between", "Thinking...", "final-answer"]);

	f.click("Thinking...");
	f.host.updateThinkingBlockVisibility(); // Same setting, not another hide transition.
	f.chat.invalidate();
	f.terminal.columns = 54;
	assert.deepEqual(visible(), ["first-secret", "between", "Thinking...", "final-answer"]);
	f.input("\x14");
	assert.match(f.screen(), /first-secret/);
	f.input("\x14");
	assert.doesNotMatch(f.screen(), /first-secret|second-secret/);
});

test("Pi's settings selector hides an open live thought without vetoing a later click or delta", async t => {
	const f = await setup(t);
	await f.run();
	const message = f.assistant(thought("live-secret"), { timestamp: 2 });
	const row = await f.start(message);
	f.host.setToolsExpanded(true);
	f.click("Thinking...");
	assert.match(f.screen(), /live-secret/);
	f.host.showSettingsSelector();
	f.host.editorContainer.children[0].getSettingsList().selectItem("hide-thinking");
	f.input("\r");
	f.input("\x1b");
	assert.equal(f.host.hideThinkingBlock, true);
	assert.doesNotMatch(f.screen(), /live-secret/);
	f.click("Thinking...");
	const update = f.assistant(thought("live-secret-more"), { timestamp: 2 });
	await f.send("message_update", { message: update });
	assert.equal(f.host.streamingComponent, row);
	assert.match(f.screen(), /live-secret-more/);
});

for (const setting of ["show-link-urls", "cacheWarming"] as const) {
	test(setting + " retains the active assistant through deltas, completion and the next message", async t => {
		const f = await setup(t);
		f.persist(f.assistant("old-answer", { timestamp: 2 }));
		f.persist({ role: "user", content: "second-question", timestamp: 3 });
		await f.run();
		const row = await f.start(f.assistant("draft-answer", { timestamp: 4 }));
		assert.match(f.screen(), /draft-answer/);
		f.toggle(setting);
		await f.send("message_update", { message: f.assistant("current-answer", { timestamp: 4 }) });
		assert.deepEqual(f.screen().match(/\w+-answer/g), ["old-answer", "current-answer"]);
		assert.equal(f.chat.children.filter(child => child === row).length, 1);
		await f.send("message_end", { message: f.assistant("final-answer", { timestamp: 4 }) });
		assert.deepEqual(f.screen().match(/\w+-answer/g), ["old-answer", "final-answer"]);
		f.toggle(setting);
		await f.start(f.assistant("next-answer", { timestamp: 5 }));
		assert.deepEqual(f.screen().match(/\w+-answer/g), ["old-answer", "final-answer", "next-answer"]);
	});
}

test("a final error, independent status and diagnostic survive a display change", async t => {
	const f = await setup(t);
	await f.run();
	const draft = f.assistant({ type: "thinking", thinking: "checking" });
	await f.start(draft);
	f.input("\x0f");
	f.host.showExtensionNotify("independent-status", "info");
	f.host.showExtensionNotify("independent-error", "error");
	f.host.showExtensionNotify("visible-warning", "warning");
	assert.match(f.screen(), /independent-error/);
	f.toggle("cacheWarming");
	await f.send("message_end", { message: { ...draft, stopReason: "error", errorMessage: "provider-error" } });
	assert.match(f.screen(), /visible-warning/);
	const diagnostics = () => f.screen().match(/independent-status|independent-error|provider-error/g);
	const expected = ["independent-status", "independent-error", "provider-error"];
	assert.deepEqual(diagnostics(), expected);
	f.settle();
	assert.doesNotMatch(f.screen(), /Cooking process/);
	assert.deepEqual(diagnostics(), expected);
});

test("a failed process folds on the next user message, not settlement or an extension notice", async t => {
	const f = await setup(t);
	await f.run();
	const step = f.assistant([text("earlier-step"), call("notes.txt")], { timestamp: 2, stopReason: "toolUse" });
	await f.start(step);
	await f.send("message_end", { message: step });
	await f.send("message_end", { message: result("notes") });
	const failure = f.assistant([], { timestamp: 11, stopReason: "error", errorMessage: "provider-failure" });
	await f.start(failure);
	await f.send("message_end", { message: failure });
	f.settle();

	const rows = () => f.screen().match(/[▶▼] Cooking process(?: ❗)?|earlier-step|error 1|provider-failure|next-question|new-answer/g);
	assert.deepEqual(rows(), ["earlier-step", "error 1"]);
	await f.send("message_start", {
		message: { role: "custom", customType: "notice", content: "status", display: true, timestamp: 12 },
	});
	await f.send("agent_start");
	assert.deepEqual(rows(), ["earlier-step", "error 1"]);

	const user = { role: "user", content: "next-question", timestamp: 13 };
	await f.send("message_start", { message: user });
	assert.deepEqual(rows(), ["▶ Cooking process ❗", "next-question"]);
	await f.send("message_end", { message: user });
	const answer = f.assistant([thought("new-work"), text("new-answer")], { timestamp: 14 });
	await f.start(answer);
	await f.send("message_end", { message: answer });
	f.settle();

	const expected = ["▶ Cooking process ❗", "next-question", "▶ Cooking process", "new-answer"];
	assert.deepEqual(rows(), expected);
	f.replay();
	assert.deepEqual(rows(), expected);
	f.click("Cooking process ❗", 2);
	f.click("error 1", 2);
	assert.deepEqual(rows(), [
		"▼ Cooking process ❗", "earlier-step", "error 1", "provider-failure",
		"next-question", "▶ Cooking process", "new-answer",
	]);
});

test("replay keeps the latest failure visible after a failed continuation", async t => {
	const f = await setup(t);
	f.persist(f.assistant("first-attempt", { timestamp: 2, stopReason: "error", errorMessage: "timeout" }));
	f.persist({ role: "user", content: "继续", timestamp: 3 });
	f.persist(f.assistant("second-attempt", { timestamp: 4, stopReason: "error", errorMessage: "offline" }));
	f.replay();
	assert.deepEqual(f.screen().match(/[▶▼] Cooking process(?: ❗)?|\w+-attempt|继续|error 1/g), [
		"▶ Cooking process ❗", "继续", "second-attempt", "error 1",
	]);
});

test("a pending call and an executing row keep their identity, partial result and reused ID", async t => {
	const f = await setup(t);
	f.persist(f.assistant(call("old-task"), { timestamp: 2, stopReason: "toolUse" }));
	f.persist(result("old-result"));
	f.persist({ role: "user", content: "new-question", timestamp: 3 });
	await f.run();
	f.input("\x0f");
	const tool = call("new-task");
	const event = { toolCallId: tool.id, toolName: tool.name, args: tool.arguments };
	const message = f.assistant(tool, { timestamp: 4, stopReason: "toolUse" });
	await f.start(message);
	const pending = f.host.pendingTools.get(tool.id);
	assert.ok(pending);
	f.toggle("show-link-urls");
	assert.ok(f.host.pendingTools.get(tool.id) === pending);
	await f.send("message_end", { message });
	await f.send("tool_execution_start", event);
	await f.send("tool_execution_update", { ...event, partialResult: result("partial-result") });
	assert.match(f.screen(), /partial-result/);
	f.toggle("cacheMisses");
	assert.ok(f.host.pendingTools.get(tool.id) === pending);
	assert.match(f.screen(), /partial-result/);
	const final = result("new-result");
	await f.send("tool_execution_end", { ...event, result: final, isError: false });
	await f.send("message_end", { message: final });
	assert.equal(f.host.pendingTools.size, 0);
	const marks = () => f.screen().match(/\w+-(?:task|result)/g);
	const expected = ["old-task", "old-result", "new-task", "new-result"];
	assert.deepEqual(marks(), expected);
	f.settle();
	assert.deepEqual(marks(), expected);
	f.replay();
	assert.ok(!f.chat.children.includes(pending));
	assert.deepEqual(marks(), expected);
});

test("an in-flight tool keeps receiving partial and final results after its assistant finished", async t => {
	const f = await setup(t);
	await f.run();
	const tool = call("running-task");
	const event = { toolCallId: tool.id, toolName: tool.name, args: tool.arguments };
	const message = f.assistant(tool, { stopReason: "toolUse" });
	await f.start(message);
	await f.send("message_end", { message });
	f.input("\x0f");
	await f.send("tool_execution_start", event);
	const pending = f.host.pendingTools.get(tool.id);
	await f.send("tool_execution_update", { ...event, partialResult: result("partial-result") });
	assert.match(f.screen(), /partial-result/);
	f.toggle("cacheWarming");
	assert.match(f.screen(), /partial-result/);
	assert.ok(pending && pending === f.host.pendingTools.get(tool.id));
	await f.send("tool_execution_end", { ...event, result: result("finished-result"), isError: false });
	assert.deepEqual(f.screen().match(/\w+-result/g), ["finished-result"]);
});

test("the live refresh applies link settings and Pi's derived notices immediately", async t => {
	const f = await setup(t);
	f.entries.push({
		type: "usage", kind: "cache_warm", id: "warm", note: "warm-record",
		usage: { input: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.125 } },
	});
	await f.run();
	const row = await f.start(f.assistant("current-answer"));
	assert.match(f.screen(), /warm-record/);
	f.toggle("cacheWarming");
	assert.doesNotMatch(f.screen(), /warm-record/);
	f.toggle("show-link-urls");
	assert.equal(row.markdownTheme.showLinkUrls, true);
	f.toggle("cacheWarming");
	assert.deepEqual(f.screen().match(/warm-record|current-answer/g), ["warm-record", "current-answer"]);
	f.toggle("show-link-urls");
	assert.equal(row.markdownTheme.showLinkUrls, false);
});

test("replay after settlement still replaces the completed rows and restores a single final error", async t => {
	const f = await setup(t);
	await f.run();
	const message = f.assistant("kept-answer", { stopReason: "error", errorMessage: "final-failure" });
	const row = await f.start(message);
	await f.send("message_end", { message });
	f.settle();
	f.input("\x0f");
	const expected = ["kept-answer", "final-failure"];
	assert.deepEqual(f.screen().match(/kept-answer|final-failure/g), expected);
	f.toggle("show-link-urls");
	assert.ok(!f.chat.children.includes(row));
	assert.deepEqual(f.screen().match(/kept-answer|final-failure/g), expected);
});

test("link targets change in painted history and the streaming slice, without opening a link", async t => {
	const f = await setup(t);
	const { getCapabilities, setCapabilities } = await import("@earendil-works/pi-tui");
	const caps = getCapabilities();
	setCapabilities({ ...caps, hyperlinks: true });
	t.after(() => setCapabilities(caps));
	f.persist(f.assistant("[old](https://history.invalid)", { timestamp: 3 }));
	await f.run();
	const row = await f.start(f.assistant("[current](https://current.invalid)", { timestamp: 4 }));
	const targets = () => f.screen().match(/\w+\.invalid/g);
	assert.equal(targets(), null);
	f.toggle("show-link-urls");
	assert.deepEqual(targets(), ["history.invalid", "current.invalid"]);
	await f.send("message_update", { message: f.assistant("[later](https://later.invalid)", { timestamp: 4 }) });
	assert.deepEqual(targets(), ["history.invalid", "later.invalid"]);
	f.toggle("show-link-urls");
	assert.equal(targets(), null);
	assert.equal(f.host.streamingComponent, row);
});

test("enabling cache misses uses persisted usage and leaves the live row and widgets alone", async t => {
	const f = await setup(t);
	const first = f.assistant("first-answer", { timestamp: 2 });
	const second = f.assistant("next-answer", { timestamp: 3 });
	first.usage = { ...first.usage, input: 40000, cacheRead: 5000 };
	second.usage = { ...second.usage, input: 40000, cacheRead: 0 };
	f.persist(first);
	f.persist({ role: "user", content: "second-question", timestamp: 2 });
	f.persist(second);
	await f.run();
	const row = await f.start(f.assistant("pending-answer", { timestamp: 4 }));
	const { Text } = await import("@earendil-works/pi-tui");
	const approval = new Text("approval-widget", 0, 0);
	f.widgetsAbove.addChild(approval);
	const marks = () => f.screen().match(/\w+-answer|Cache miss|approval-widget/g);
	const hidden = ["first-answer", "next-answer", "pending-answer", "approval-widget"];
	assert.deepEqual(marks(), hidden);
	for (let i = 0; i < 2; i++) {
		f.toggle("cacheMisses");
		assert.deepEqual(marks(), ["first-answer", "next-answer", "Cache miss", "pending-answer", "approval-widget"]);
		f.toggle("cacheMisses");
		assert.deepEqual(marks(), hidden);
	}
	assert.ok(f.chat.children.includes(row));
	assert.equal(f.widgetsAbove.children[0], approval);
});

test("the final message can still withdraw and insert a call after a settings change", async t => {
	const f = await setup(t);
	await f.run();
	const draft = f.assistant(call("withdrawn-task", "gone"), { timestamp: 2, stopReason: "toolUse" });
	await f.start(draft);
	f.toggle("show-link-urls");
	const tool = call("inserted-task", "added");
	const message = { ...draft, content: [text("final-text"), tool] };
	await f.send("message_end", { message });
	assert.equal(f.host.pendingTools.size, 0);
	const data = { toolCallId: tool.id, toolName: tool.name, args: tool.arguments };
	await f.send("tool_execution_start", data);
	const pending = f.host.pendingTools.get(tool.id);
	assert.ok(pending);
	f.toggle("cacheWarming");
	const final = result("inserted-result", tool.id);
	await f.send("tool_execution_end", { ...data, result: final, isError: false });
	f.toggle("show-link-urls"); // Result delivered to Pi, but not persisted yet.
	await f.send("message_end", { message: final });
	f.input("\x0f");
	const marks = () => f.screen().match(/final-text|\w+-(?:task|result)/g);
	const expected = ["final-text", "inserted-task", "inserted-result"];
	assert.deepEqual(marks(), expected);
	f.settle();
	f.replay();
	assert.deepEqual(marks(), expected);
});

test("a real rebuild without a setting change is never mistaken for a display refresh", async t => {
	const f = await setup(t);
	await f.run();
	const row = await f.start(f.assistant("stale-answer"));
	f.toggle("show-link-urls");
	f.entries.length = 0;
	f.persist({ role: "user", content: "new-session", timestamp: 4 });
	f.host.showSettingsSelector(); // A selector alone is not evidence of a display change.
	f.host.rebuildChatFromMessages();
	assert.ok(!f.chat.children.includes(row));
	assert.deepEqual(f.screen().match(/new-session|stale-answer|first-question/g), ["new-session"]);
});

test("toggling notices does not duplicate a live cache miss separated by a status", async t => {
	const f = await setup(t);
	const first = f.assistant("first-answer", { timestamp: 2 });
	first.usage = { ...first.usage, input: 40000, cacheRead: 5000 };
	f.persist(first);
	await f.run();
	f.toggle("cacheMisses");
	const second = f.assistant("second-answer", { timestamp: 3 });
	second.usage = { ...second.usage, input: 40000, cacheRead: 0 };
	await f.start(second);
	f.host.showStatus("between-rows");
	await f.send("message_end", { message: second });
	const misses = () => f.screen().match(/Cache miss/g) ?? [];
	assert.equal(misses().length, 1);
	f.toggle("cacheMisses");
	assert.equal(misses().length, 0);
	f.toggle("cacheMisses");
	assert.equal(misses().length, 1);
});

test("derived costs and aggregated warming stay on their side of a retained compaction", async t => {
	const f = await setup(t);
	const usage = { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.125 } };
	const warm = { type: "usage", kind: "cache_warm", note: "kept-warm", usage };
	const cut = { type: "compaction", id: "cut", timestamp: "2026-01-01T00:00:00Z", summary: "summary", tokensBefore: 75, usage };
	f.entries.push({ ...warm, id: "one" }, { ...warm, id: "two" }, cut);
	f.host.sessionManager.buildContextEntries = () => [cut, ...f.entries.slice(0, -1)];
	await f.run();
	const row = await f.start(f.assistant("current-answer"));
	assert.doesNotMatch(f.screen(), /kept-warm|tokens billed/);
	f.toggle("compactionCosts");
	assert.match(f.screen(), /tokens billed/);
	assert.doesNotMatch(f.screen(), /kept-warm/);
	f.toggle("cacheWarming");
	f.toggle("cacheWarming");
	assert.doesNotMatch(f.screen(), /kept-warm/);
	f.input("\x0f");
	assert.deepEqual(f.screen().match(/kept-warm|\$0\.250|tokens billed|current-answer/g), [
		"kept-warm", "$0.250", "tokens billed", "current-answer",
	]);
	assert.ok(f.chat.children.includes(row));
});

test("a permission prompt takes focus after the refresh; Ctrl+O does not answer it", async t => {
	const f = await setup(t);
	await f.run();
	const message = f.assistant(call("approval-task"), { stopReason: "toolUse" });
	await f.start(message);
	await f.send("message_end", { message });
	const pending = f.host.pendingTools.get("reuse");
	assert.ok(pending);
	f.host.showSettingsSelector();
	f.host.editorContainer.children[0].getSettingsList().selectItem("show-link-urls");
	f.input("\r");
	const decision = f.host.showExtensionConfirm("permission-check", "in-memory only");
	assert.match(f.screen(), /permission-check/);
	f.input("\x0f");
	assert.equal(f.host.toolOutputExpanded, true);
	assert.equal(f.host.extensionDialogs.length, 1);
	assert.match(f.screen(), /permission-check/);
	assert.ok(pending === f.host.pendingTools.get("reuse"));
	f.input("\x1b");
	assert.equal(await decision, false);
	assert.equal(f.host.extensionDialogs.length, 0);
	assert.equal(f.host.editorContainer.children[0], f.host.editor);
});
