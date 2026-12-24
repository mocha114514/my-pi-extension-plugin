import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

const timestamp = "2026-01-01T00:00:00.000Z";
const entry = (id: string, message: unknown) => ({ type: "message", id, message, timestamp });
const user = (id: string) => entry(id, { role: "user", content: id, timestamp: 1 });
const cut = { type: "compaction", id: "cut", summary: "summary", tokensBefore: 123, timestamp };
const note = (content: string) => ({ role: "custom", display: true, customType: "status", content, timestamp: 1 });

async function setup(t: TestContext) {
	// Load the theme and fold translations only after isolating the Pi profile.
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/turn-fold", `agent-${process.pid}`);
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { InteractiveMode, AssistantMessageComponent, getMarkdownTheme, initTheme } =
		await import("@earendil-works/pi-coding-agent");
	const { Container, Text, stripTerminalSequences } = await import("@earendil-works/pi-tui");
	const { applyPatches } = await import("../../mpep/turn-fold/core-components-patcher.ts");
	const { installEntryCapture } = await import("../../mpep/turn-fold/capture/entry.ts");
	const { installErrorCapture } = await import("../../mpep/turn-fold/capture/error.ts");
	const { installNotifyCapture } = await import("../../mpep/turn-fold/capture/notify.ts");
	const { getLatestTheme } = await import("../../mpep/turn-fold/view/summary-preview-renderer.ts");
	const state = await import("../../mpep/turn-fold/state/turn-manager.ts");
	initTheme("dark");
	const disposers = [applyPatches(), installNotifyCapture(), installErrorCapture(), installEntryCapture()];
	t.after(() => {
		for (const dispose of disposers.reverse()) dispose();
		state.resetTurnState();
	});

	// Use Pi's actual event, insertion and replay methods, but no application, disk session or terminal.
	const chat = new Container();
	const host = Object.create(InteractiveMode.prototype);
	const session = { isStreaming: false, extensionRunner: { getMessageRenderer: () => undefined } };
	const history = { entries: [] as unknown[], branch: [] as unknown[] };
	const sessionManager = { buildContextEntries: () => history.entries, getBranch: () => history.branch };
	Object.defineProperties(host, {
		session: { value: session },
		sessionManager: { value: sessionManager },
		settingsManager: { value: { getNotices: () => ({ cacheMisses: false }) } },
	});
	Object.assign(host, {
		isInitialized: true,
		chatContainer: chat,
		pendingTools: new Map(),
		entriesRenderedByBoundaryCompaction: new Set(),
		outputPad: 1,
		toolOutputExpanded: false,
		ui: { requestRender() {} },
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		getMarkdownThemeWithSettings: getMarkdownTheme,
		getMarkdownTransformers: () => [],
		createExtensionUIContext: () => ({ getToolsExpanded: () => false, theme: getLatestTheme() }),
	});
	const output = () => stripTerminalSequences(chat.render(96).join("\n"));
	const warning = () => chat.addChild(new Text("startup warning", 0, 0));
	function replay(entries: unknown[], branch = entries) {
		chat.clear();
		history.entries = entries;
		history.branch = branch;
		warning();
		host.renderSessionEntries(entries);
	}
	function start() {
		state.markRunStart();
		const message = fauxAssistantMessage({ type: "thinking", thinking: "working" }, { timestamp: 10 });
		state.observeAssistant(message, true);
		chat.addChild(new AssistantMessageComponent(message));
		return message;
	}
	return { host, chat, history, warning, output, replay, state, start, fauxAssistantMessage, AssistantMessageComponent };
}

test("live compaction gates only kept entries, not the native notice, prelude or second pass", async (t) => {
	const { host, chat, history, warning, output } = await setup(t);
	const kept = user("kept-row");
	const after = user("after-cut");
	history.entries = [cut, kept, after];
	history.branch = [kept, cut, after];
	warning();
	host.renderKeptEntriesBelowNotice([kept], cut.tokensBefore);
	host.addMessageToChat({ ...cut, role: "compactionSummary" });
	host.renderSessionEntries([after]);
	await Promise.resolve(); // The fold waits for the synchronous live banner insertion.
	const folded = output();
	assert.match(folded, /startup warning/);
	assert.match(folded, /earlier messages compacted/);
	assert.doesNotMatch(folded, /kept-row/);
	assert.match(folded, /after-cut/);
	// Warning, then Pi's spacer and notice, then the retained header.
	const header = chat.children[3];
	Reflect.get(header, "setExpanded").call(header, true);
	assert.match(output(), /kept-row/);
});

test("history keeps pre-existing warnings visible and skips empty or absent compaction regions", async (t) => {
	const { chat, history, host, replay, output } = await setup(t);
	const kept = user("kept-row");
	const after = user("after-cut");
	replay([cut, kept, after], [kept, cut, after]);
	await Promise.resolve();
	assert.match(output(), /startup warning/);
	assert.doesNotMatch(output(), /kept-row/);
	assert.match(output(), /after-cut/);
	replay([kept]);
	await Promise.resolve();
	assert.match(output(), /kept-row/);
	chat.clear();
	history.entries = history.branch = [cut];
	host.renderKeptEntriesBelowNotice([], cut.tokensBefore);
	host.addMessageToChat({ ...cut, role: "compactionSummary" });
	await Promise.resolve();
	assert.equal(chat.children.length, 2, "only the native spacer and summary remain");
	assert.doesNotMatch(output(), /earlier messages compacted/);
});

test("old null and missing assistant content survives actual history replay without changing entries", async (t) => {
	const { replay, output, fauxAssistantMessage } = await setup(t);
	const empty = Object.freeze({ ...fauxAssistantMessage([]), content: null });
	const missing = Object.freeze({ role: "assistant", timestamp: 42, stopReason: "stop" });
	replay([entry("a", empty), entry("b", missing), entry("c", fauxAssistantMessage("still visible"))]);
	assert.match(output(), /still visible/);
	assert.equal(empty.content, null);
	assert.ok(!("content" in missing));
});

test("live UI-only custom messages and extension events bind once each, even in the same millisecond", async (t) => {
	const { host, state, output, start, fauxAssistantMessage, AssistantMessageComponent, chat, replay } = await setup(t);
	const first = start();
	state.finishAssistant(first);
	const a = note("note-alpha");
	const b = note("note-beta");
	state.observeCustomMessage(a);
	await host.handleEvent({ type: "message_start", message: a });
	// triggerTurn:false flushes directly to UI subscribers, with no extension message_start.
	await host.handleEvent({ type: "message_start", message: b });
	const last = fauxAssistantMessage("final text", { timestamp: 11 });
	state.observeAssistant(last, true);
	state.finishAssistant(last);
	chat.addChild(new AssistantMessageComponent(last));
	state.endLiveCollection();
	function check() {
		assert.doesNotMatch(output(), /note-alpha|note-beta/);
		state.setAllGlobalExpanded(true);
		assert.deepEqual(output().match(/note-alpha|note-beta/g), ["note-alpha", "note-beta"]);
	}
	assert.deepEqual([...state.customClaims.keys()], [a, b]);
	check();
	const notes = [a, b].map((message, index) => ({ ...message, type: "custom_message", id: `n${index}`, timestamp }));
	replay([entry("first", first), ...notes, entry("last", last)]);
	assert.deepEqual([...state.customClaims.keys()], ["n0", "n1"]);
	check();
});

test("uncontinued notes return to chat at settlement or before a new user", async (t) => {
	const { host, start, state, output } = await setup(t);
	state.finishAssistant(start());
	const draft = { ...note("boundary-note"), type: "custom_message", id: "n", timestamp };
	await host.handleEvent({ type: "entry_appended", entry: draft });
	assert.doesNotMatch(output(), /boundary-note/);
	state.endLiveCollection();
	assert.match(output(), /boundary-note/);
	state.markRunStart();
	await host.handleEvent({ type: "message_start", message: note("pending-note") });
	state.releaseTrailingCustomMessages();
	start();
	assert.equal(state.customClaims.size, 0);
	assert.match(output(), /pending-note/);
});

test("suppressed status batches retain A, error, B and only rewrite the last consecutive status", async (t) => {
	const { host, state, output, start, chat } = await setup(t);
	start();
	host.showStatus("info-alpha");
	host.showError("error-middle");
	host.showStatus("info-beta");
	assert.doesNotMatch(output(), /info-alpha|error-middle|info-beta/);
	state.setAllGlobalExpanded(true);
	const notices = () => output().match(/info-\w+|error-middle/g);
	assert.deepEqual(notices(), ["info-alpha", "error-middle", "info-beta"]);
	host.showStatus("info-gamma");
	chat.invalidate();
	assert.deepEqual(notices(), ["info-alpha", "error-middle", "info-gamma"]);
});

test("hide thinking suppresses the live preview but retains the count and deliberate expansion", async (t) => {
	const { host, state, output, fauxAssistantMessage } = await setup(t);
	state.markRunStart();
	const message = fauxAssistantMessage({ type: "thinking", thinking: "stream-secret" });
	state.observeAssistant(message, true);
	const flags: boolean[] = [];
	host.getMarkdownTransformers = () => [(markdown: string, context: { isStreaming: boolean }) => {
		flags.push(context.isStreaming);
		return markdown;
	}];
	host.hideThinkingBlock = true;
	await host.handleEvent({ type: "message_start", message });
	assert.doesNotMatch(output(), /stream-secret/);
	assert.match(output(), /1/);
	host.hideThinkingBlock = false;
	host.updateThinkingBlockVisibility();
	assert.match(output(), /stream-secret/);
	host.hideThinkingBlock = true;
	host.updateThinkingBlockVisibility();
	assert.doesNotMatch(output(), /stream-secret/);
	state.setAllGlobalExpanded(true);
	assert.doesNotMatch(output(), /stream-secret/);
	const [group] = state.turnStates.values();
	const thought = group.activities[0];
	assert.ok(thought.type === "thinking");
	assert.deepEqual(flags, [], "hidden and preview-only text must not run Markdown transformers");
	thought.isExpanded = true;
	assert.match(output(), /stream-secret/);
	assert.equal(flags.at(-1), true);
	state.finishAssistant(message);
	host.streamingComponent.updateContent(message, false);
	assert.match(output(), /stream-secret/);
	assert.equal(flags.at(-1), false);
});

test("expanded reasoning uses its own message metadata and continues after transformer errors", async (t) => {
	const { replay, host, output, state, fauxAssistantMessage } = await setup(t);
	const contexts: unknown[] = [];
	host.getMarkdownTransformers = () => [
		(markdown: string) => `begin ${markdown}`,
		() => { throw new Error("broken transformer"); },
		(markdown: string, context: unknown) => {
			contexts.push(context);
			return `${markdown} end`;
		},
	];
	const thought = (thinking: string) => fauxAssistantMessage({ type: "thinking", thinking });
	replay([entry("one", thought("first")), entry("two", thought("second"))]);
	state.setAllGlobalExpanded(true);
	const [group] = state.turnStates.values();
	const second = group.activities[1];
	assert.ok(second.type === "thinking");
	second.isExpanded = true;
	assert.match(output(), /begin second end/);
	assert.deepEqual(contexts.at(-1), {
		messageType: "assistant-thinking",
		isStreaming: false,
		availableWidth: 96,
		messageId: "two",
		timestamp,
	});
});
