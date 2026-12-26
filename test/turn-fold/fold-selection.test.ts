import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const ctrlO = "\x0f";
const ctrlT = "\x14";
const text = (value: string) => ({ type: "text" as const, text: value });
const thought = { type: "thinking" as const, thinking: "inner-thought" };
const tail = "surviving-answer\n\nline-after-answer\n\nlast-line-of-answer";

async function setup(t: TestContext) {
	const { editorTheme } = await import("../path-links/terminal.ts");
	const { transcriptFixture, theme } = await import("../shared/transcript-fixture.ts");
	const { InteractiveMode, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const { fauxAssistantMessage: assistant } = await import("@earendil-works/pi-ai");
	const { Container, Text, getKeybindings, setKeybindings, visibleWidth, stripTerminalSequences } =
		await import("@earendil-works/pi-tui");
	const { resolve } = await import("import-meta-resolve");
	const agent = resolve("@earendil-works/pi-coding-agent", pathToFileURL("package.json").href);
	const { KeybindingsManager } = await import(new URL("./core/keybindings.js", agent).href);
	const { StylizedDesignEditor } = await import("../../mpep/terminal-interaction/terminal-editor-enhancer.ts");
	const { applyPatches } = await import("../../mpep/turn-fold/core-components-patcher.ts");
	const { installSelectionCopy } = await import("../../mpep/shared/selection/copy.ts");
	const state = await import("../../mpep/turn-fold/state/turn-manager.ts");
	const f = transcriptFixture();
	const { tui, terminal, chat, transcript } = f;
	terminal.rows = 42;
	const [, pendingMessagesContainer, , , editorContainer] = tui.children;
	assert.ok(editorContainer instanceof Container);
	const originalKeys = getKeybindings();
	const keys = new KeybindingsManager();
	setKeybindings(keys);
	const copied: string[] = [];
	Reflect.set(tui, "copySelection", async (value: string) => { copied.push(value); return true; });
	const editor = new StylizedDesignEditor(tui, editorTheme, keys, { paddingX: 1 }, {
		copyText: async value => { copied.push(value); },
	});
	editorContainer.clear();
	editorContainer.addChild(editor);
	tui.setFocus(editor);
	const dispose = applyPatches();
	const release = installSelectionCopy();
	t.after(() => {
		editor.dispose();
		tui.stop({ preserveScreen: true });
		release();
		dispose();
		state.resetTurnState();
		setKeybindings(originalKeys);
	});

	const entries: object[] = [];
	const history = () => entries;
	const host = Object.create(InteractiveMode.prototype);
	Object.defineProperties(host, {
		session: { value: { isStreaming: false } },
		sessionManager: { value: { getCwd: () => ".", getBranch: history, getEntries: history, buildContextEntries: history } },
		settingsManager: { value: SettingsManager.inMemory() },
	});
	Object.assign(host, {
		ui: tui, renderer: tui, chatContainer: chat, documentContainer: f.document, transcriptScrollView: transcript,
		loadedResourcesContainer: new Container(), builtInHeader: new Container(), pendingMessagesContainer,
		editor, defaultEditor: editor, editorContainer, keybindings: keys,
		outputPad: 1, toolOutputExpanded: false, hideThinkingBlock: false, pendingTools: new Map(),
		getMarkdownTransformers: () => [], getRegisteredToolDefinition: () => undefined,
		createExtensionUIContext: () => ({
			getToolsExpanded: () => host.toolOutputExpanded,
			theme: { ...theme, italic: (s: string) => s },
		}),
	});
	host.setupKeyHandlers();
	function paint() {
		tui.renderNow();
		return f.screen();
	}
	function replay(...messages: object[]) {
		chat.clear();
		entries.length = 0;
		for (const message of messages) {
			entries.push({ type: "message", id: String(entries.length), timestamp: "2026-01-01T00:00:00Z", message });
		}
		host.renderSessionEntries(entries);
		paint();
	}
	const input = (key: string) => Reflect.get(terminal, "input")(key);
	function key(data: string) {
		input(data);
		paint();
	}
	function point(value: string, occurrence = 0) {
		const lines = f.screen();
		const y = lines.flatMap((line, i) => line.includes(value) ? [i] : [])[occurrence];
		assert.notEqual(y, undefined, `missing ${value}: ${lines.map(line => line.replace(/┃$/, "").trimEnd()).filter(Boolean).join("|")}`);
		const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(value)));
		return { x, y, end: x + visibleWidth(value) - 1 };
	}
	function drag(from: { x: number; y: number }, to: { x: number; y: number }) {
		terminal.mouse(0, from.x, from.y);
		terminal.mouse(32, to.x, to.y);
		terminal.mouse(0, to.x, to.y, true);
		paint();
	}
	function select(value: string, occurrence = 0) {
		const p = point(value, occurrence);
		drag(p, { ...p, x: p.end });
		assert.equal(active(), value);
		return p;
	}
	function click(p: { x: number; y: number }) {
		terminal.mouse(0, p.x, p.y);
		terminal.mouse(0, p.x, p.y, true);
		paint();
	}
	const active = () => Reflect.get(tui, "getActiveSelectionText").call(tui);
	const highlights = () => tui.getScreenLines().slice(0, transcript.viewportHeight).flatMap((line, y) => {
		const spans = [...line.matchAll(/\x1b\[7m(.*?)\x1b\[27m/g)];
		return spans.map(match => ({ y, value: stripTerminalSequences(match[1]) }));
	});
	async function verify(value?: string) {
		assert.equal(active(), value);
		const before = copied.length;
		assert.equal(await tui.copyActiveSelectionToClipboard(), value !== undefined);
		assert.deepEqual(copied.slice(before), value === undefined ? [] : [value]);
		if (!value) assert.deepEqual(highlights(), []);
	}
	function process(answer = tail, inner = "hidden-inline") {
		return assistant([text(inner), thought, text(answer)], { timestamp: 42 });
	}
	return {
		...f, host, state, editor, assistant, process, replay, Text,
		paint, input, key, point, drag, select, click, active, highlights, copied, verify,
	};
}

test("Ctrl+O follows the final slice of the same assistant through repeated folds and reverse selection", async t => {
	const f = await setup(t);
	f.replay(f.process());
	const p = f.point("surviving-answer");
	f.drag({ ...p, x: p.end }, p);
	for (let i = 0; i < 4; i++) {
		f.key(ctrlO);
		const y = f.point("surviving-answer").y;
		if (!i) assert.ok(y > p.y);
		assert.deepEqual(f.highlights(), [{ y, value: "surviving-answer" }]);
		assert.equal(f.active(), "surviving-answer");
	}
	await f.verify("surviving-answer");
});

test("a hidden slice cannot transfer its selection to identical text left in the same assistant", async t => {
	const f = await setup(t);
	f.replay(f.process("duplicate-text\n\nduplicate-text", "duplicate-text"));
	f.key(ctrlO);
	f.select("duplicate-text", 0);
	f.key(ctrlO);
	f.point("duplicate-text");
	await f.verify();
	f.key(ctrlO);
	assert.equal(f.active(), undefined);
});

test("a repeated answer below the disclosure retains the selected occurrence, not the first match", async t => {
	const f = await setup(t);
	f.replay(f.process("same-copy\n\nsame-copy\n\nsame-copy"));
	f.select("same-copy", 1);
	f.key(ctrlO);
	assert.deepEqual(f.highlights(), [{ y: f.point("same-copy", 1).y, value: "same-copy" }]);
	await f.verify("same-copy");
});

test("a selection crossing an inserted or removed body is not stretched over the gap", async t => {
	const f = await setup(t);
	f.replay({ role: "user", content: "above-process", timestamp: 1 }, f.process());
	for (let i = 0; i < 2; i++) {
		const end = f.point("surviving-answer");
		f.drag(f.point("above-process"), { ...end, x: end.end });
		assert.match(f.active(), /above-process[\s\S]+surviving-answer/);
		f.key(ctrlO);
		await f.verify();
	}
});

test("Pi double-click disclosure keeps the original answer selected without hijacking a later drag", async t => {
	const f = await setup(t);
	f.replay(f.process());
	f.select("surviving-answer");
	const header = f.point("▶");
	f.click(header);
	f.click(header);
	f.point("hidden-inline");
	assert.equal(f.active(), "surviving-answer");
	f.select("line-after-answer");
	await f.verify("line-after-answer");
});

test("a change to a prior activity shifts a later message even when it leaves the viewport", async t => {
	const f = await setup(t);
	f.terminal.rows = 18;
	f.replay(f.process("surviving-answer", "large-body\n\n".repeat(15).trim()),
		{ role: "user", content: "below-item", timestamp: 44 });
	f.transcript.scrollTo(0, { disableFollow: true });
	f.paint();
	f.select("below-item");
	f.key(ctrlO);
	assert.ok(!f.screen().some(line => line.includes("below-item")));
	assert.deepEqual(f.highlights(), []);
	assert.equal(f.active(), "below-item");
	f.transcript.scrollToEnd();
	f.paint();
	assert.deepEqual(f.highlights(), [{ y: f.point("below-item").y, value: "below-item" }]);
	await f.verify("below-item");
});

test("Ctrl+T moves a selection below a live thinking preview and clears a hidden preview", async t => {
	const f = await setup(t);
	f.replay();
	f.state.markRunStart();
	const message = f.assistant(thought);
	f.state.observeAssistant(message, true);
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	f.chat.addChild(new AssistantMessageComponent(message));
	f.chat.addChild(new f.Text("after-preview\n\nother-row\n\nother-row\nother-row", 0, 0));
	f.paint();
	const p = f.select("after-preview");
	f.key(ctrlT);
	assert.ok(f.point("after-preview").y < p.y);
	assert.equal(f.active(), "after-preview");
	f.key(ctrlT);
	f.select("inner-thought");
	f.key(ctrlT);
	await f.verify();
});

async function livePreview(t: TestContext, kind: "thinking" | "tool", initial: string) {
	const f = await setup(t);
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	f.replay();
	f.state.markRunStart();
	const call = { type: "toolCall" as const, id: "live", name: "read", arguments: { path: "memory" } };
	const block = (value: string) => kind === "tool" ? call : { ...thought, thinking: value };
	const message = f.assistant(block(initial));
	f.state.observeAssistant(message, true);
	const component = new AssistantMessageComponent(message);
	f.chat.addChild(component);
	const update = (value: string, finish = false) => {
		if (kind === "tool") f.state.observeToolResult(call.id, { content: [text(value)] }, !finish, false);
		const next = { ...message, content: [block(value), ...(finish ? [text("Z999 late answer\nY888 next line")] : [])] };
		f.state.observeAssistant(next);
		component.updateContent(next, true);
		f.paint();
	};
	update(initial);
	f.tui.setCopyOnSelect(true);
	function hold(value: string, occurrence = 0, pressOnly = false) {
		const p = f.point(value, occurrence);
		f.terminal.mouse(0, p.x, p.y);
		if (!pressOnly) f.terminal.mouse(32, p.end, p.y);
		f.paint();
		if (!pressOnly) assert.deepEqual(f.highlights(), [{ y: p.y, value }]);
		return async (expected?: string) => {
			assert.equal(f.active(), expected);
			if (!expected) assert.deepEqual(f.highlights(), []);
			f.terminal.mouse(0, p.end, p.y, true);
			await Promise.resolve();
			f.paint();
			assert.deepEqual(f.copied, expected ? [expected] : []);
			assert.equal(f.active(), expected);
		};
	}
	return { ...f, update, hold, component, message };
}

const previewLines = "A001\nB002\nC003\nD004";
for (const kind of ["thinking", "tool"] as const) {
	test(`${kind} preview: a stationary drag follows its original row through append and rollover`, async t => {
		const f = await livePreview(t, kind, previewLines);
		const release = f.hold("B002");
		const y = f.point("B002").y;
		f.update(previewLines + "-more");
		assert.deepEqual(f.highlights(), [{ y, value: "B002" }]);
		f.update(previewLines + "-more\n \nE005");
		assert.deepEqual(f.highlights(), [{ y: y - 1, value: "B002" }]);
		await release("B002");
	});

	test(`${kind} preview: eviction cancels the gesture even when an identical row takes its place`, async t => {
		const repeated = "A001\nA001\nB002\nC003";
		const f = await livePreview(t, kind, repeated);
		const release = f.hold("A001");
		f.update(repeated + "\nD004");
		f.point("A001");
		await release();
	});

	test(`${kind} preview: appending to the selected last line preserves just the selected prefix`, async t => {
		const f = await livePreview(t, kind, previewLines);
		const release = f.hold("D004");
		f.update(previewLines + "-more");
		assert.deepEqual(f.highlights(), [{ y: f.point("D004-more").y, value: "D004" }]);
		await release("D004");
	});

	test(`${kind} preview: a new source cannot inherit identical output at the same position`, async t => {
		const f = await livePreview(t, kind, previewLines);
		const y = f.point("B002").y;
		const release = f.hold("B002");
		const other = kind === "tool"
			? { type: "toolCall" as const, id: "other", name: "read", arguments: { path: "memory" } }
			: { ...thought, thinking: previewLines };
		const next = { ...f.message, content: [...f.message.content, other] };
		f.state.observeAssistant(next);
		if (kind === "tool") f.state.observeToolResult("other", { content: [text(previewLines)] }, true, false);
		f.component.updateContent(next, true);
		f.paint();
		assert.equal(f.point("B002").y, y);
		await release();
	});

	test(`${kind} preview: closing into answer text cancels the drag before release`, async t => {
		const f = await livePreview(t, kind, previewLines);
		const release = f.hold("A001");
		f.update(previewLines, true);
		f.point("Z999");
		await release();
	});
}

test("preview: a drag spanning the rolling tail and a fixed row cannot stretch on rollover", async t => {
	const f = await livePreview(t, "tool", previewLines);
	f.chat.addChild(new f.Text("outside-preview", 0, 0));
	f.paint();
	const start = f.point("B002");
	const end = f.point("outside-preview");
	f.terminal.mouse(0, start.x, start.y);
	f.terminal.mouse(32, end.end, end.y);
	f.paint();
	assert.match(f.active(), /B002[\s\S]+outside-preview/);
	f.update(previewLines + "\nE005");
	assert.deepEqual(f.highlights(), []);
	f.terminal.mouse(0, end.end, end.y, true);
	await Promise.resolve();
	assert.deepEqual(f.copied, []);
	await f.verify();
	f.select("outside-preview");
	assert.deepEqual(f.copied, ["outside-preview"]);
});

test("preview: a rewrite cannot preserve a matching row by text alone", async t => {
	const f = await livePreview(t, "tool", previewLines);
	f.select("B002");
	f.update("NEW1\nB002\nC003\nD004");
	await f.verify();
});

test("preview: an off-screen measurement is not evidence for the last painted drag", async t => {
	const f = await livePreview(t, "thinking", previewLines);
	const release = f.hold("B002");
	f.component.render(40);
	f.update(previewLines + "\nE005");
	await release();
});

test("preview: a press with no range cannot start a drag from an evicted anchor", async t => {
	const f = await livePreview(t, "thinking", previewLines);
	const release = f.hold("A001", 0, true);
	f.update(previewLines + "\nE005");
	const p = f.point("B002");
	f.terminal.mouse(32, p.end, p.y);
	await release();
});

test("preview: an editor mouse selection is not part of the rolling transcript", async t => {
	const f = await livePreview(t, "tool", previewLines);
	f.editor.setText("editor-only");
	f.paint();
	f.select("editor-only");
	f.update(previewLines + "\nE005");
	await f.verify("editor-only");
});

test("wide graphemes and a soft-wrapped code selection retain exact clipboard text and highlight", async t => {
	const f = await setup(t);
	const { applyCodeBlockPatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	t.after(applyCodeBlockPatch());
	f.terminal.columns = 35;
	const source = "  code-1234567890123456789界e\u0301-tail  ";
	f.replay(f.process("\u0060\u0060\u0060\n" + source + "\n\u0060\u0060\u0060"));
	const start = f.point("code-");
	const end = f.point("tail");
	assert.ok(end.y > start.y);
	f.drag({ ...start, x: start.x - 2 }, { ...end, x: end.end + 2 });
	const original = f.highlights().map(h => h.value);
	assert.equal(f.active(), source);
	f.key(ctrlO);
	assert.deepEqual(f.highlights().map(h => h.value), original);
	assert.equal(f.highlights()[0].y, f.point("code-").y);
	await f.verify(source);
});

test("direct host folds leave the editor logical Ctrl+A and native mouse range alone", async t => {
	const f = await setup(t);
	f.replay(f.process());
	f.editor.setText("editor-only");
	f.key("\x01");
	f.host.toggleToolOutputExpansion();
	f.paint();
	f.host.toggleThinkingBlockVisibility();
	f.paint();
	f.input("\x03");
	await Promise.resolve();
	assert.deepEqual(f.copied, ["editor-only"]);
	f.paint();
	f.select("editor-only");
	f.host.toggleToolOutputExpansion();
	f.paint();
	f.host.toggleThinkingBlockVisibility();
	f.paint();
	await f.verify("editor-only");
});

test("a separate overlay selection is never interpreted as a chat row", async t => {
	const f = await setup(t);
	f.replay(f.process());
	const overlay = f.tui.showOverlay(new f.Text("overlay-only", 0, 0), { width: 30 });
	t.after(() => overlay.hide());
	f.paint();
	f.select("overlay-only");
	f.host.toggleToolOutputExpansion();
	f.paint();
	await f.verify("overlay-only");
});

test("a same-text replacement is not the same source even at the identical row", async t => {
	const f = await setup(t);
	f.replay(f.process());
	const item = new f.Text("kept-marker", 0, 0);
	f.chat.addChild(item);
	f.paint();
	f.select("kept-marker");
	f.chat.children[f.chat.children.indexOf(item)] = new f.Text("kept-marker", 0, 0);
	f.key(ctrlT);
	await f.verify();
});

test("a click on selectable thinking text retains a later wide selection even with a paint between press and release", async t => {
	const f = await setup(t);
	f.replay(f.process("A界e\u0301🙂B"));
	f.key(ctrlO);
	const value = "界e\u0301🙂";
	const p = f.point(value);
	f.drag({ ...p, x: p.x + 1 }, { ...p, x: p.end });
	assert.equal(f.active(), value);
	const target = f.point("Thinking...");
	f.terminal.mouse(0, target.x, target.y);
	f.paint();
	f.terminal.mouse(0, target.x, target.y, true);
	f.paint();
	f.point("inner-thought");
	assert.equal(f.active(), value);
	assert.deepEqual(f.highlights(), [{ y: f.point(value).y, value }]);
	f.input("\x03");
	await Promise.resolve();
	assert.deepEqual(f.copied, [value]);
});

test("a direct activity fold retains an unchanged selection spanning two later text slices", async t => {
	const f = await setup(t);
	f.replay(f.assistant([thought, text("first-slice"), text("second-slice")]));
	f.key(ctrlO);
	const start = f.point("first-slice");
	const end = f.point("second-slice");
	f.drag(start, { ...end, x: end.end });
	const original = f.active();
	assert.match(original, /first-slice\n+ *second-slice/);
	const [group] = f.state.turnStates.values();
	f.state.toggleTurnExpanded(group.id);
	f.paint();
	assert.ok(f.point("first-slice").y < start.y);
	await f.verify(original);
});

test("automatic process folding at settlement follows the answer but not the preceding work", async t => {
	const f = await setup(t);
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	for (const value of ["surviving-answer", "hidden-inline"]) {
		f.replay();
		f.state.markRunStart();
		const message = f.process();
		f.state.observeAssistant(message, true);
		f.chat.addChild(new AssistantMessageComponent(message));
		f.state.finishAssistant(message);
		f.paint();
		f.select(value);
		f.state.endLiveCollection();
		f.paint();
		await f.verify(value === "hidden-inline" ? undefined : value);
	}
});

test("a stationary release after Ctrl+O must not recapture the old screen row or auto-copy other text", async t => {
	const f = await setup(t);
	f.replay(f.process());
	f.tui.setCopyOnSelect(true);
	const p = f.point("surviving-answer");
	f.terminal.mouse(0, p.x, p.y);
	f.terminal.mouse(32, p.end, p.y);
	f.paint();
	f.key(ctrlO);
	assert.equal(f.active(), "surviving-answer");
	f.terminal.mouse(0, p.end, p.y, true);
	await Promise.resolve();
	assert.deepEqual(f.copied, ["surviving-answer"]);
});

test("a nested thought follows a different disclosure, then disappears when its own group closes", async t => {
	const f = await setup(t);
	const first = { ...thought, thinking: "first-thought\n\nmore-thought" };
	f.replay(f.assistant([first, text("between"), thought, text("final")]));
	f.key(ctrlO);
	f.click(f.point("Thinking...", 1));
	const y = f.select("inner-thought").y;
	f.click(f.point("Thinking..."));
	assert.ok(f.point("inner-thought").y > y);
	assert.equal(f.active(), "inner-thought");
	const summary = f.point("thinking 1", 1);
	f.click(summary);
	f.click(summary);
	await f.verify();
});

test("unchanged visible text in a retained region needs the same occurrence, not its twin below the banner", async t => {
	const f = await setup(t);
	const user = { role: "user", content: "same-retained", timestamp: 1 };
	f.replay(user, { ...user, timestamp: 2 });
	const cut = { type: "compaction", id: "cut", timestamp: "2026-01-01T00:00:00Z", summary: "cut summary", tokensBefore: 30 };
	const [kept, later] = f.host.sessionManager.getEntries();
	f.host.sessionManager.getBranch = () => [kept, cut, later];
	f.host.sessionManager.buildContextEntries = () => [cut, kept, later];
	f.host.rebuildChatFromMessages();
	await Promise.resolve();
	f.paint();
	f.select("same-retained");
	const header = f.point("▶");
	f.click(header);
	f.click(header);
	assert.deepEqual(f.highlights(), [{ y: f.point("same-retained", 1).y, value: "same-retained" }]);
	f.select("same-retained");
	f.click(header);
	f.click(header);
	await f.verify();
});

test("Ctrl+X copies the projected chat range through Pi without cutting editor text", async t => {
	const f = await setup(t);
	f.replay(f.process());
	f.editor.setText("untouched-input");
	f.paint();
	f.select("surviving-answer");
	f.key(ctrlO);
	f.input("\x18");
	await Promise.resolve();
	assert.deepEqual(f.copied, ["surviving-answer"]);
	assert.equal(f.editor.getText(), "untouched-input");
});

test("a tool selection cannot move to the text below its collapsed group", async t => {
	const f = await setup(t);
	const call = { type: "toolCall" as const, id: "read-id", name: "read", arguments: { path: "selected-task" } };
	f.replay(f.assistant([call, text("below-the-tool\n\nabcdefghijklmnopqrstuvwxyz\n\n1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ")]));
	f.key(ctrlO);
	f.select("selected-task");
	const row = f.point("ctrl+o");
	f.click(row);
	f.click(row);
	assert.ok(!f.screen().some(line => line.includes("selected-task")));
	await f.verify();
});

test("an equal-width substitution in the same component is not a valid projection", async t => {
	const f = await setup(t);
	f.replay(f.process());
	const item = new f.Text("same-width-甲", 0, 0);
	f.chat.addChild(item);
	f.paint();
	f.select("same-width-甲");
	item.setText("same-width-乙");
	f.key(ctrlO);
	await f.verify();
});

test("Ctrl+T cannot discard a still visible live tool preview", async t => {
	const f = await setup(t);
	f.replay();
	f.state.markRunStart();
	const message = f.assistant({ type: "toolCall", id: "pending", name: "read", arguments: { path: "unchanged-task" } });
	f.state.observeAssistant(message, true);
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	f.chat.addChild(new AssistantMessageComponent(message));
	f.paint();
	f.select("unchanged-task");
	f.key(ctrlT);
	f.point("unchanged-task");
	await f.verify("unchanged-task");
});
