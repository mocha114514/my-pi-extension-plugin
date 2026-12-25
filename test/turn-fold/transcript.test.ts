import assert from "node:assert/strict";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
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
	const sessionManager = { getCwd: () => ".", buildContextEntries: () => history.entries, getBranch: () => history.branch };
	Object.defineProperties(host, {
		session: { value: session },
		sessionManager: { value: sessionManager },
		settingsManager: { value: { getNotices: () => ({ cacheMisses: false }), getShowImages: () => false, getImageWidthCells: () => 40 } },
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
		getRegisteredToolDefinition: () => undefined,
		maybeShowThinkingDropNotice() {},
		maybeShowCacheMissNotice() {},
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

const readCall = (path: string, id = "repeat") => ({ type: "toolCall" as const, name: "read", id, arguments: { path } });
const readResult = (text: string) => ({
	role: "toolResult" as const,
	toolCallId: "repeat",
	toolName: "read",
	content: [{ type: "text" as const, text }],
	isError: false,
	timestamp: 30,
});

test("replay binds repeated IDs to each native renderer, including a missing reply and independent clicks", async (t) => {
	const { host, chat, replay, state, output, fauxAssistantMessage } = await setup(t);
	const { registerBuiltInToolRenderers } = await import("../../mpep/turn-fold/builtin-tools-override.ts");
	const { Text, stripTerminalSequences } = await import("@earendil-works/pi-tui");
	let renderer: ToolRenderers | undefined;
	registerBuiltInToolRenderers({
		registerToolRenderer(resolve) {
			renderer = resolve("read", () => ({
				renderCall: (args) => {
					assert.ok(args && typeof args === "object" && "path" in args && typeof args.path === "string");
					return new Text("open " + args.path, 0, 0);
				},
				renderResult: (result) => new Text(result.content.map((c) => c.type === "text" ? c.text : "").join(""), 0, 0),
			}));
		},
	} as ExtensionAPI);
	host.getRegisteredToolDefinition = () => renderer;
	const call = (path: string, timestamp: number) => entry(path, fauxAssistantMessage(readCall(path), { timestamp, stopReason: "toolUse" }));
	const entries = [user("first"), call("alpha", 1), entry("a", readResult("result-A")), user("second"),
		call("missing", 2), call("beta", 3), entry("b", readResult("result-B"))];
	for (let pass = 0; pass < 2; pass++) {
		const discarded = state.toolViews.get("repeat");
		replay(entries);
		state.setAllGlobalExpanded(true);
		const currentViews = [...state.toolViews.values()];
		discarded?.invalidate?.();
		for (const [index, view] of [...state.toolViews.values()].entries()) {
			assert.equal(view, currentViews[index], "a discarded renderer must not replace a replayed view");
		}
		const records = [...state.turnStates.values()].flatMap((group) => [...group.tools.values()]);
		assert.deepEqual(records.map((tool) => [tool.args.path, tool.isError]), [["alpha", false], ["missing", true], ["beta", false]]);
		assert.equal(state.toolViews.size, 3);
		const click = (path: string) => {
			const lines = chat.render(96).map(stripTerminalSequences);
			const y = lines.findIndex((line) => line.includes(path));
			assert.ok(y >= 0);
			chat.handleMouse({
				type: "click", button: "left", x: 3, y, screenX: 3, screenY: y, width: 96, height: lines.length,
				shift: false, alt: false, ctrl: false,
			});
		};
		click("alpha");
		chat.invalidate();
		assert.match(output(), /result-A/);
		assert.doesNotMatch(output(), /result-B/);
		click("beta");
		click("alpha");
		assert.deepEqual(output().match(/result-[AB]/g), ["result-B"]);
		assert.deepEqual(records.map((tool) => tool.isExpanded), [false, false, true]);
	}
});

for (const completion of ["delta", "final message"]) {
	test(`a streamed empty tool ID completed by ${completion} cannot reclaim the finished view`, async t => {
		const { state, host, output, chat, fauxAssistantMessage } = await setup(t);
		const routing = await import("../../mpep/turn-fold/state/tool-instances.ts");
		state.markRunStart();
		const block = readCall("draft-placeholder", "");
		const message = fauxAssistantMessage(block, { timestamp: 1, stopReason: "toolUse" });
		state.observeAssistant(message, true);
		await host.handleEvent({ type: "message_start", message });
		state.observeAssistant(message);
		await host.handleEvent({ type: "message_update", message });
		const placeholder = host.pendingTools.get("");
		assert.ok(placeholder);

		// OpenAI-compatible streams may supply the id after the first argument delta.
		const call = readCall("finished-path");
		message.content = [call];
		if (completion === "delta") {
			state.observeAssistant(message);
			await host.handleEvent({ type: "message_update", message });
		}
		state.finishAssistant(message);
		await host.handleEvent({ type: "message_end", message });
		routing.startExecution(call.id, call.arguments);
		await host.handleEvent({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
		const result = readResult("completed-output");
		state.updateToolInstance(routing.finishExecution(call.id, result), result, false, false);
		await host.handleEvent({ type: "tool_execution_end", toolCallId: call.id, result, isError: false });
		state.updateToolInstance(routing.resultMessageKey(call.id, result.content), result, false, false);
		const key = routing.latestCall(call.id);
		assert.ok(key);
		const finished = state.toolViews.get(key);
		assert.ok(finished);

		// Pi runs setArgsComplete on EVERY remaining pending component, not just
		// the ones introduced by this next assistant message.
		const next = fauxAssistantMessage({ type: "text", text: "done" }, { timestamp: 2 });
		state.observeAssistant(next, true);
		await host.handleEvent({ type: "message_start", message: next });
		state.finishAssistant(next);
		await host.handleEvent({ type: "message_end", message: next });
		assert.equal(state.toolViews.get(key), finished);
		assert.equal(host.pendingTools.size, 0);
		assert.ok(!chat.children.includes(placeholder));
		placeholder.invalidate(); // A late invalidation must not publish the detached view again.
		assert.equal(state.toolViews.get(key), finished);
		state.setAllGlobalExpanded(true);
		assert.deepEqual(output().match(/draft-placeholder|finished-path|completed-output/g), ["finished-path", "completed-output"]);
	});
}

test("live reused IDs: streamed slots, a late prior reply and an interrupted call stay separate", async (t) => {
	const { state, host, output, chat, fauxAssistantMessage } = await setup(t);
	const routing = await import("../../mpep/turn-fold/state/tool-instances.ts");
	state.markRunStart();
	const stream = async (path: string, timestamp: number) => {
		const message = fauxAssistantMessage(readCall("draft"), { timestamp, stopReason: "toolUse" });
		state.observeAssistant(message, true);
		await host.handleEvent({ type: "message_start", message });
		for (const name of ["draft", path]) {
			message.content = [readCall(name)];
			state.observeAssistant(message);
			await host.handleEvent({ type: "message_update", message });
		}
		state.finishAssistant(message);
		await host.handleEvent({ type: "message_end", message });
	};
	const id = "repeat";
	const begin = async (args: object) => {
		routing.startExecution(id, args);
		await host.handleEvent({ type: "tool_execution_start", toolCallId: id });
	};
	const finish = async (text: string) => {
		const result = readResult(text);
		state.updateToolInstance(routing.finishExecution(id, result), result, false, false);
		await host.handleEvent({ type: "tool_execution_end", toolCallId: id, result, isError: false });
		state.updateToolInstance(routing.resultMessageKey(id, result.content), result, false, false);
	};
	const firstArgs = { path: "first-call" };
	await stream("first-call", 1);
	await begin(firstArgs);
	await stream("second-call", 2);
	await finish("result-one");
	assert.equal(host.pendingTools.size, 1);
	const secondArgs = { path: "second-call" };
	await begin(secondArgs);
	assert.equal(routing.executingKey(id, firstArgs), undefined);
	state.updateToolInstance(routing.executingKey(id, secondArgs), readResult("partial"), true, false);
	await finish("result-two");
	await stream("third-call", 3);
	state.updateToolInstance(routing.executingKey(id), readResult("late"), true, false);
	state.endLiveCollection();
	state.setAllGlobalExpanded(true);
	chat.invalidate();
	const records = [...state.turnStates.values()].flatMap((group) => [...group.tools.values()]);
	assert.deepEqual(records.map((tool) => tool.args.path), ["first-call", "second-call", "third-call"]);
	assert.deepEqual(records.slice(0, 2).map((tool) => tool.output), ["result-one", "result-two"]);
	assert.ok(records[2]!.isError && !records[2]!.isPartial);
	assert.deepEqual(output().match(/first-call|second-call|third-call|result-one|result-two/g),
		["first-call", "result-one", "second-call", "result-two", "third-call"]);
});

test("expanded thinking reuses Markdown until the stream, width, owner or theme invalidates it", async (t) => {
	const { host, chat, state, fauxAssistantMessage } = await setup(t);
	const calls: Array<[string, boolean, number]> = [];
	host.getMarkdownTransformers = () => [(text: string, ctx: { isStreaming: boolean; availableWidth: number }) => {
		calls.push([text, ctx.isStreaming, ctx.availableWidth]);
		return text;
	}];
	state.markRunStart();
	const message = fauxAssistantMessage({ type: "thinking", thinking: "alpha" });
	state.observeAssistant(message, true);
	await host.handleEvent({ type: "message_start", message });
	state.setAllGlobalExpanded(true);
	const [group] = state.turnStates.values();
	const thought = group?.activities[0];
	assert.ok(thought?.type === "thinking");
	thought.isExpanded = true;
	for (let frame = 0; frame < 10; frame++) chat.render(80);
	assert.deepEqual(calls, [["alpha", true, 80]]);
	message.content = [{ type: "thinking", thinking: "beta" }];
	state.observeAssistant(message);
	host.streamingComponent.updateContent(message, true);
	chat.render(80);
	state.finishAssistant(message);
	host.streamingComponent.updateContent(message, false);
	chat.render(80);
	chat.render(60);
	thought.isExpanded = false;
	chat.invalidate();
	chat.render(60);
	thought.isExpanded = true;
	chat.render(60);
	chat.render(60);
	assert.deepEqual(calls.slice(1), [
		["beta", true, 80], ["beta", false, 80], ["beta", false, 60], ["beta", false, 60],
	]);

	const { getLatestTheme, setLatestTheme } = await import("../../mpep/turn-fold/view/summary-preview-renderer.ts");
	const previous = getLatestTheme();
	try {
		setLatestTheme({ fg: (_, text) => text, bold: (text) => text, italic: (text) => text });
		chat.render(60);
		chat.render(60);
		assert.deepEqual(calls.slice(5), [["beta", false, 60]]);
	} finally {
		setLatestTheme(previous);
	}
});
