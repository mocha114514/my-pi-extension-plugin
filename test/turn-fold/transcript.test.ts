import assert from "node:assert/strict";
import type {
	EntryRenderer,
	ExtensionAPI,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

async function entryFixture(t: TestContext, renderer?: EntryRenderer) {
	const f = await setup(t);
	const { createEventBus, createExtensionRuntime, ExtensionRunner, SessionManager } =
		await import("@earendil-works/pi-coding-agent");
	const manager = SessionManager.inMemory(".");
	const runtime = createExtensionRuntime();
	type RunnerArgs = ConstructorParameters<typeof ExtensionRunner>;
	const extensions: RunnerArgs[0] = [];
	if (renderer) {
		const { resolve } = await import("import-meta-resolve");
		const agent = resolve("@earendil-works/pi-coding-agent", pathToFileURL("package.json").href);
		const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", agent).href);
		extensions.push(await loadExtensionFromFactory((pi: ExtensionAPI) => {
			pi.registerEntryRenderer("panel", renderer);
		}, ".", createEventBus(), runtime));
	}
	// Use Pi's actual registry and context entries. No model or tool execution is needed.
	const runner = new ExtensionRunner(extensions, runtime, ".", manager, {} as RunnerArgs[4]);
	t.after(() => runner.invalidate());
	f.host.session.extensionRunner = runner;
	manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
	const replay = (entries = manager.buildContextEntries()) => f.replay(entries, manager.getBranch());
	return { ...f, manager, replay };
}

test("archive-only entries leave a direct answer identical to replay without those entries", async t => {
	const f = await entryFixture(t);
	f.manager.appendCustomEntry("archive-only", { checkpoint: 1 });
	f.manager.appendCustomEntry("archive-only", { checkpoint: 2 });
	f.manager.appendMessage(f.fauxAssistantMessage("direct-answer", { timestamp: 2 }));
	const entries = f.manager.buildContextEntries();
	const original = structuredClone(entries);
	assert.equal(entries.filter(item => item.type === "custom").length, 2);

	f.replay(entries.filter(item => item.type !== "custom"));
	const direct = f.output();
	assert.match(direct, /direct-answer/);
	f.replay();
	assert.equal(f.output(), direct);
	f.state.setAllGlobalExpanded(true);
	assert.equal(f.output(), direct);
	assert.equal(f.state.turnStates.size, 0);
	assert.deepEqual(f.manager.buildContextEntries(), original);
});

test("live archive appends cannot create an empty group before or during a plain reply", async t => {
	const f = await entryFixture(t);
	const append = async () => {
		const id = f.manager.appendCustomEntry("archive-only", { checkpoint: true });
		await f.host.handleEvent({ type: "entry_appended", entry: f.manager.getEntry(id) });
	};
	f.state.markRunStart();
	await append();
	const message = f.fauxAssistantMessage("live-answer", { timestamp: 2 });
	f.state.observeAssistant(message, true);
	await f.host.handleEvent({ type: "message_start", message });
	await append();
	f.state.finishAssistant(message);
	await f.host.handleEvent({ type: "message_end", message });
	f.state.endLiveCollection();
	assert.match(f.output(), /live-answer/);
	assert.doesNotMatch(f.output(), /Cooking process|double-click/);
	assert.equal(f.state.turnStates.size, 0);
});

test("a bound entry that paints no rows yet can reveal its content inside the fold later", async t => {
	let ready = false;
	const f = await entryFixture(t, () => ({
		invalidate() {},
		render: () => ready ? ["deferred-panel"] : [],
	}));
	f.manager.appendCustomEntry("archive-only");
	f.manager.appendCustomEntry("panel");
	f.manager.appendMessage(f.fauxAssistantMessage("final-answer", { timestamp: 2 }));
	f.replay();
	assert.match(f.output(), /Cooking process/);
	f.state.setAllGlobalExpanded(true);
	assert.doesNotMatch(f.output(), /deferred-panel/);
	await Promise.resolve();
	ready = true;
	assert.deepEqual(f.output().match(/deferred-panel|final-answer/g), ["deferred-panel", "final-answer"]);
});

test("Pi alone invokes a live entry renderer and its diagnostic remains available inside the group", async t => {
	let calls = 0;
	const f = await entryFixture(t, () => {
		calls++;
		throw new Error("panel-failed");
	});
	const message = f.start();
	const id = f.manager.appendCustomEntry("panel");
	await f.host.handleEvent({ type: "entry_appended", entry: f.manager.getEntry(id) });
	assert.equal(calls, 1);
	f.state.finishAssistant(message);
	f.state.endLiveCollection();
	assert.doesNotMatch(f.output(), /panel-failed/);
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(f.output().match(/panel-failed/g), ["panel-failed"]);
});

test("archives neither split nor suppress mixed tools, hidden reasoning, notices and errors", async t => {
	const f = await entryFixture(t);
	f.host.hideThinkingBlock = true;
	f.manager.appendCustomEntry("archive-only");
	f.manager.appendMessage(f.fauxAssistantMessage([
		{ type: "thinking", thinking: "hidden-reasoning" },
		readCall("visible-task"),
	], { timestamp: 10, stopReason: "toolUse" }));
	f.manager.appendMessage(readResult("visible-result"));
	f.manager.appendCustomEntry("archive-only");
	f.manager.appendCustomMessageEntry("archive-only", "visible-note", true);
	f.manager.appendMessage(f.fauxAssistantMessage([], {
		timestamp: 40, stopReason: "error", errorMessage: "visible-diagnostic",
	}));
	f.replay();
	f.state.setAllGlobalExpanded(true);
	assert.equal(f.state.turnStates.size, 1);
	const lines = f.output().split("\n");
	const y = lines.findIndex(line => line.includes("Thinking..."));
	assert.ok(y >= 0);
	assert.doesNotMatch(lines.join(""), /hidden-reasoning/);
	f.chat.handleMouse({
		type: "click", button: "left", x: 3, y, screenX: 3, screenY: y, width: 96, height: lines.length,
		shift: false, alt: false, ctrl: false,
	});
	assert.deepEqual(f.output().match(/hidden-reasoning|visible-[a-z]+/g), [
		"hidden-reasoning", "visible-task", "visible-result", "visible-note", "visible-diagnostic",
	]);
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

// Pi mutates the original assistant after extension handlers, before the UI and
// persistence see it. Use the actual session replacement and UI dispatch paths.
async function replacementFixture(t: TestContext) {
	const fixture = await setup(t);
	const { host, state, fauxAssistantMessage, replay } = fixture;
	const { AgentSession } = await import("@earendil-works/pi-coding-agent");
	const routing = await import("../../mpep/turn-fold/state/tool-instances.ts");
	const session = Object.create(AgentSession.prototype);
	const history: ReturnType<typeof entry>[] = [];
	type Message = ReturnType<typeof fauxAssistantMessage>;
	host.maybeSuggestBugReport = () => {};
	state.markRunStart();

	async function stream(message: Message) {
		state.observeAssistant(message, true);
		await host.handleEvent({ type: "message_start", message });
		state.observeAssistant(message);
		await host.handleEvent({ type: "message_update", message });
	}

	async function finish(draft: Message, final: Message, early = false) {
		// The last streamed delta and the provider's final object need not be identical.
		const message = { ...draft };
		session._extensionRunner = {
			async emitMessageEnd(event: { message: Message }) {
				state.finishAssistant(early ? final : event.message);
				return final;
			},
		};
		const event = { type: "message_end", message };
		await session._emitExtensionEvent(event);
		assert.equal(message.content, final.content);
		await host.handleEvent(event);
		history.push(entry(String(history.length), message));
		return message;
	}

	async function execute(call: ReturnType<typeof readCall>, output: string) {
		const { id, name, arguments: args } = call;
		routing.startExecution(id, args);
		await host.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
		const result = { ...readResult(output), toolCallId: id, toolName: name };
		state.updateToolInstance(routing.finishExecution(id, result), result, false, false);
		await host.handleEvent({ type: "tool_execution_end", toolCallId: id, result, isError: false });
		state.updateToolInstance(routing.resultMessageKey(id, result.content), result, false, false);
		history.push(entry(String(history.length), result));
	}

	function snapshot() {
		return history.flatMap(({ message }) => {
			const assistant = message as Message;
			if (assistant.role !== "assistant") return [];
			return state.getMessageState(assistant)!.parts.map(part => {
				if (part.type === "text") return assistant.content[part.index];
				const group = state.turnStates.get(part.groupId)!;
				const activities = group.activities.map(activity => {
					if (activity.type !== "tool") return activity;
					assert.equal(state.getTurnId(activity.key), group.id);
					const tool = group.tools.get(activity.key)!;
					return [activity.toolCallId, tool.name, tool.args, tool.output, tool.isError, tool.isPartial];
				});
				return { activities, count: group.tools.size };
			});
		});
	}

	function compareReplay() {
		state.endLiveCollection();
		const live = snapshot();
		replay(history);
		assert.deepEqual(live, snapshot());
	}
	return { ...fixture, stream, finish, execute, compareReplay, routing };
}

for (const id of ["repeat", ""]) {
	test("a final-only tool never takes the prior result for ID " + JSON.stringify(id), async t => {
		const f = await replacementFixture(t);
		const first = readCall("earlier-task", id);
		const prior = f.fauxAssistantMessage(first, { timestamp: 1, stopReason: "toolUse" });
		await f.stream(prior);
		await f.finish(prior, { ...prior });
		await f.execute(first, "earlier-result");
		const draft = f.fauxAssistantMessage("new task", { timestamp: 2, stopReason: "toolUse" });
		const added = readCall("later-task", id);
		await f.stream(draft);
		await f.finish(draft, { ...draft, content: [...draft.content, added] });
		await f.execute(added, "later-result");
		f.state.setAllGlobalExpanded(true);
		assert.deepEqual(f.output().match(/(?:earlier|later)-(?:task|result)/g), [
			"earlier-task", "earlier-result", "later-task", "later-result",
		]);
		f.compareReplay();
	});
}

for (const early of [false, true]) {
	test((early ? "early" : "late") + " final tool replacement reconciles native rows, order and ownership", async t => {
		const f = await replacementFixture(t);
		const first = readCall("first-draft", "one");
		const removed = readCall("withdrawn", "two");
		const kept = readCall("retained", "three");
		const draft = f.fauxAssistantMessage([first, removed, kept], { timestamp: 1, stopReason: "toolUse" });
		await f.stream(draft);
		const old = f.host.pendingTools.get(removed.id);
		assert.ok(old);
		const changed = readCall("first-final", first.id);
		const added = readCall("inserted", "four");
		await f.finish(draft, { ...draft, content: [kept, { type: "text", text: "middle" }, added, changed] }, early);
		assert.equal(f.host.pendingTools.has(removed.id), false);
		assert.ok(!f.chat.children.includes(old));
		assert.equal(f.routing.latestCall(removed.id), undefined);
		assert.equal(f.state.getTurnId(removed.id), undefined);
		assert.equal(f.state.toolViews.has(removed.id), false);
		for (const call of [kept, added, changed]) await f.execute(call, "output-" + call.id);
		f.state.setAllGlobalExpanded(true);
		assert.deepEqual(f.output().match(/withdrawn|retained|middle|inserted|first-\w+|output-\w+/g), [
			"retained", "output-three", "middle", "inserted", "output-four", "first-final", "output-one",
		]);
		f.compareReplay();
	});
}

for (const [before, after] of [
	["stop", "error"], ["error", "error"], ["error", "stop"], ["error", "length"], ["error", "aborted"],
] as const) {
	test("only the final assistant failure is folded: " + before + " to " + after, async t => {
		const f = await replacementFixture(t);
		const draft = f.fauxAssistantMessage("answer", { timestamp: 1, stopReason: before, errorMessage: "draft-error" });
		await f.stream(draft);
		const message = await f.finish(draft, { ...draft, stopReason: after, errorMessage: "final-error" });
		f.state.observeFinalAssistantText(message);
		f.state.setAllGlobalExpanded(true);
		const output = f.output();
		assert.doesNotMatch(output, /draft-error/);
		assert.equal(output.match(/final-error/g)?.length ?? 0, after === "error" ? 1 : 0);
		if (after === "length") assert.match(output, /Response was truncated before completion/);
		if (after === "aborted") assert.match(output, /Operation aborted/);
		f.compareReplay();
	});
}

test("withdrawal keeps a started call, a finished result, a notification and an independent diagnostic", async t => {
	const f = await replacementFixture(t);
	const done = readCall("completed-task", "done");
	const active = readCall("running-task", "running");
	const draft = f.fauxAssistantMessage([done, active, readCall("unused", "unused")], { timestamp: 1 });
	await f.stream(draft);
	await f.execute(done, "independent-result");
	f.routing.startExecution(active.id, active.arguments);
	await f.host.handleEvent({ type: "tool_execution_start", toolCallId: active.id, toolName: active.name, args: active.arguments });
	f.host.showStatus("independent-notice");
	f.host.showError("independent-error");
	await f.finish(draft, { ...draft, content: [{ type: "text", text: "done" }] });
	f.state.setAllGlobalExpanded(true);
	const output = f.output();
	assert.match(output, /independent-result/);
	assert.match(output, /running-task/);
	assert.match(output, /independent-notice/);
	assert.match(output, /independent-error/);
	assert.doesNotMatch(output, /unused/);
	assert.ok(f.host.pendingTools.has(active.id));
});

test("a tool withdrawn before the first delta leaves no synthetic failure or route back to the old task", async t => {
	const f = await replacementFixture(t);
	const earlier = readCall("old-task");
	const prior = f.fauxAssistantMessage(earlier, { timestamp: 1, stopReason: "toolUse" });
	await f.stream(prior);
	await f.finish(prior, { ...prior });
	await f.execute(earlier, "old-result");
	const oneShot = f.fauxAssistantMessage(readCall("never-started"), { timestamp: 2 });
	f.state.observeAssistant(oneShot, true);
	await f.host.handleEvent({ type: "message_start", message: oneShot });
	await f.finish(oneShot, { ...oneShot, content: [{ type: "text", text: "instead" }] });
	assert.equal(f.routing.latestCall(earlier.id), undefined);
	const later = readCall("new-task");
	const next = f.fauxAssistantMessage(later, { timestamp: 3, stopReason: "toolUse" });
	await f.stream(next);
	await f.finish(next, { ...next });
	await f.execute(later, "new-result");
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(f.output().match(/(?:old|new)-(?:task|result)|never-started/g), [
		"old-task", "old-result", "new-task", "new-result",
	]);
	f.compareReplay();
});

test("a renamed pending call uses the final renderer, not its old native tool definition", async t => {
	const f = await replacementFixture(t);
	const call = readCall("provisional-name");
	const draft = f.fauxAssistantMessage(call, { timestamp: 1, stopReason: "toolUse" });
	await f.stream(draft);
	const renamed = { ...readCall("resolved-name"), name: "memory_lookup" };
	await f.finish(draft, { ...draft, content: [renamed] });
	await f.execute(renamed, "renamed-output");
	f.state.setAllGlobalExpanded(true);
	assert.doesNotMatch(f.output(), /\bread\b|provisional-name/);
	assert.match(f.output(), /renamed-output/);
	f.compareReplay();
});

test("a final replacement keeps a notification queued after the last stream delta", async t => {
	const f = await replacementFixture(t);
	const draft = f.fauxAssistantMessage([], { timestamp: 1 });
	await f.stream(draft);
	f.host.showStatus("queued-late-notice");
	await f.finish(draft, { ...draft, content: [{ type: "text", text: "final-answer" }] });
	f.state.endLiveCollection();
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(f.output().match(/queued-late-notice|final-answer/g), ["queued-late-notice", "final-answer"]);
});

test("a status after the last text delta cannot hide a direct answer at settlement", async t => {
	const f = await replacementFixture(t);
	const draft = f.fauxAssistantMessage("direct-answer", { timestamp: 1 });
	await f.stream(draft);
	f.host.showExtensionNotify("late-notice", "info");
	await f.finish(draft, { ...draft });
	f.state.endLiveCollection();

	const rows = () => f.output().match(/direct-answer|late-notice/g);
	assert.deepEqual(rows(), ["direct-answer"]);
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(rows(), ["direct-answer", "late-notice"]);
	f.state.setAllGlobalExpanded(false);
	assert.deepEqual(rows(), ["direct-answer"]);
});

test("a display notification between answer slices stays in order without promoting earlier work", async t => {
	const f = await replacementFixture(t);
	const { toggleProcessFold } = await import("../../mpep/turn-fold/state/process-fold.ts");
	const draft = f.fauxAssistantMessage([
		{ type: "text", text: "work-before" },
		{ type: "thinking", thinking: "reasoning" },
		{ type: "text", text: "answer-one" },
	], { timestamp: 1 });
	await f.stream(draft);
	f.host.showStatus("old-notice");
	f.host.showStatus("new-notice");
	const next = { ...draft, content: [...draft.content, { type: "text" as const, text: "answer-two" }] };
	f.state.observeAssistant(next);
	await f.host.handleEvent({ type: "message_update", message: next });
	const message = await f.finish(next, { ...next });
	f.state.endLiveCollection();

	const process = f.state.getMessageState(message)!.process!;
	const rows = () => f.output().match(/work-before|answer-\w+|\w+-notice/g);
	assert.deepEqual(rows(), ["answer-one", "answer-two"]);
	toggleProcessFold(process);
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(rows(), ["work-before", "answer-one", "new-notice", "answer-two"]);
	toggleProcessFold(process);
	assert.deepEqual(rows(), ["answer-one", "answer-two"]);
});

test("a notice followed by a real tool remains a process boundary", async t => {
	const f = await replacementFixture(t);
	const draft = f.fauxAssistantMessage("work-before", { timestamp: 1 });
	await f.stream(draft);
	f.host.showStatus("tool-notice");
	const call = readCall("real-tool");
	const next = { ...draft, content: [...draft.content, call] };
	f.state.observeAssistant(next);
	await f.host.handleEvent({ type: "message_update", message: next });
	await f.finish(next, { ...next, content: [...next.content, { type: "text", text: "final-answer" }] });
	f.state.endLiveCollection();

	const rows = () => f.output().match(/work-before|tool-notice|real-tool|final-answer/g);
	assert.deepEqual(rows(), ["final-answer"]);
	f.state.setAllGlobalExpanded(true);
	assert.deepEqual(rows(), ["work-before", "tool-notice", "real-tool", "final-answer"]);
});

test("a superseded truncation cannot cut the following assistant away from the final tool", async t => {
	const f = await replacementFixture(t);
	const call = readCall("resumed-task");
	const draft = f.fauxAssistantMessage(call, { timestamp: 1, stopReason: "length" });
	await f.stream(draft);
	await f.finish(draft, { ...draft, stopReason: "toolUse" });
	await f.execute(call, "resumed-result");
	const next = f.fauxAssistantMessage({ type: "thinking", thinking: "next" }, { timestamp: 2 });
	await f.stream(next);
	await f.finish(next, { ...next });
	f.compareReplay();
});

test("cancelling argument generation keeps Pi's abort notice without counting an execution", async t => {
	const f = await replacementFixture(t);
	const draft = f.fauxAssistantMessage([
		{ type: "text", text: "partial response" },
		readCall("unfinished.txt"),
	], { timestamp: 1 });
	await f.stream(draft);
	const message = await f.finish(draft, { ...draft, stopReason: "aborted" });
	f.state.endLiveCollection();

	function check() {
		assert.doesNotMatch(f.output(), /Operation aborted/);
		f.state.setAllGlobalExpanded(true);
		const expanded = f.output();
		assert.deepEqual(expanded.match(/[!✓⋯] read \d+(?: \d+)?/g), ["! read 0"]);
		assert.match(expanded, /partial response[\s\S]*unfinished\.txt/);
		assert.deepEqual(expanded.match(/Operation aborted/g), ["Operation aborted"]);
		assert.equal(message.content[1].type, "toolCall");
	}
	check();
	f.replay([entry("cancelled", message)]);
	check();
});

test("a later abort with a reused tool ID leaves the earlier failed result intact", async t => {
	const f = await setup(t);
	const earlier = f.fauxAssistantMessage(readCall("earlier.txt"), { timestamp: 1, stopReason: "toolUse" });
	const cancelled = f.fauxAssistantMessage(readCall("unfinished.txt"), { timestamp: 2, stopReason: "aborted" });
	const failure = { ...readResult("independent failure"), isError: true };
	f.replay([entry("earlier", earlier), entry("failure", failure), entry("cancelled", cancelled)]);
	f.state.setAllGlobalExpanded(true);
	const expanded = f.output();
	assert.deepEqual(expanded.match(/[!✓⋯] read \d+(?: \d+)?/g), ["! read 0 1"]);
	assert.match(expanded, /independent failure[\s\S]*unfinished\.txt[\s\S]*Operation aborted/);
});

test("an independent tool error is evidence even on an aborted response", async t => {
	const f = await setup(t);
	const message = f.fauxAssistantMessage(readCall("actual.txt"), { timestamp: 1, stopReason: "aborted" });
	const failure = { ...readResult("Operation aborted"), isError: true };
	f.replay([entry("assistant", message), entry("result", failure)]);
	f.state.setAllGlobalExpanded(true);
	assert.match(f.output(), /read 0 1/);
	const [group] = f.state.turnStates.values();
	assert.equal(group.tools.get("repeat")?.hasResult, true);
});

test("a final cancellation still reaches the pending native diagnostic after a tool rename", async t => {
	const f = await replacementFixture(t);
	const draft = f.fauxAssistantMessage(readCall("interrupted"), { timestamp: 1, stopReason: "error" });
	await f.stream(draft);
	const renamed = { ...readCall("interrupted"), name: "memory_lookup" };
	await f.finish(draft, { ...draft, content: [renamed], stopReason: "aborted" });
	f.state.setAllGlobalExpanded(true);
	assert.match(f.output(), /Operation aborted/);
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
