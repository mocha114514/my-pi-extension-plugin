import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

const first = "file:///C:/offline%20images/one.png";
const second = "file:///C:/offline%20images/two.png";
const link = `[one.png](<${first}>)`;

// Check the actual OSC 8 targets, not just the presence of a filename in plain text.
function targets(output: string): string[] {
	return Array.from(output.matchAll(/\x1b\]8;;(file:[^\x1b]+)\x1b\\/g), (match) => match[1]);
}

async function setup(t: TestContext) {
	// The fold labels consult the language preference lazily. Never use a real Pi profile.
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/img-fold", `agent-${process.pid}`);
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});

	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { AssistantMessageComponent, InteractiveMode, initTheme } = await import("@earendil-works/pi-coding-agent");
	const { setCapabilities, resetCapabilitiesCache } = await import("@earendil-works/pi-tui");
	const { installActivityComponents } = await import("../../mpep/turn-fold/activity_components.ts");
	const { installEntryCapture } = await import("../../mpep/turn-fold/entry_capture.ts");
	const state = await import("../../mpep/turn-fold/turn_state_manager.ts");
	initTheme("dark");
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const disposeActivity = installActivityComponents();
	const disposeEntry = installEntryCapture();
	t.after(() => {
		disposeEntry();
		disposeActivity();
		state.resetTurnState();
		resetCapabilitiesCache();
	});
	state.markRunStart();

	// Use Pi's real message_end dispatch and Markdown renderer without starting a terminal.
	type Message = ReturnType<typeof fauxAssistantMessage>;
	async function finish(message: Message, replacement?: string | ((message: Message) => void)) {
		state.observeAssistant(message, true);
		const component = new AssistantMessageComponent();
		component.updateContent(message, true);
		state.finishAssistant(message);
		// A later extension returns a new message. Pi applies it to the same object
		// before notifying the TUI, so comparing the message references is insufficient.
		if (typeof replacement === "string") message.content = [...message.content, { type: "text", text: replacement }];
		else replacement?.(message);
		await Reflect.get(InteractiveMode.prototype, "handleEvent").call({
			isInitialized: true,
			streamingComponent: component,
			pendingTools: new Map(),
			footer: { invalidate() {} },
			programStatus: { handleEvent() {} },
			ui: { requestRender() {} },
			maybeShowThinkingDropNotice() {},
			maybeShowCacheMissNotice() {},
		}, { type: "message_end", message });
		return component;
	}

	return { state, finish, fauxAssistantMessage, AssistantMessageComponent };
}

test("a late Markdown link can be the entire assistant answer", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const component = await finish(fauxAssistantMessage([]), link);
	assert.deepEqual(targets(component.render(80).join("\n")), [first]);
	state.endLiveCollection();
	component.invalidate();
	assert.deepEqual(targets(component.render(60).join("\n")), [first]);
});

test("late links follow the signed closing text once, folded or expanded", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const signed = { type: "text" as const, text: "All done.", textSignature: "signed" };
	const message = fauxAssistantMessage([{ type: "thinking", thinking: "work" }, signed]);
	const component = await finish(message, `${link}\n\n[two.png](<${second}>)`);
	state.endLiveCollection();
	for (const expanded of [false, true, false]) {
		state.setAllGlobalExpanded(expanded);
		component.invalidate();
		const output = component.render(80).join("\n");
		assert.equal(output.match(/All done\./g)?.length, 1);
		assert.deepEqual(targets(output), [first, second]);
		assert.ok(output.indexOf("All done.") < output.indexOf("one.png"));
	}
	assert.deepEqual(message.content[1], { type: "text", text: "All done.", textSignature: "signed" });
});

test("hidden feedback and a follow-up keep the original link inside the process on live and history redraws", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const { toggleProcessFold } = await import("../../mpep/turn-fold/process_fold_state.ts");
	const image = fauxAssistantMessage([{ type: "thinking", thinking: "prepare" }], { timestamp: 1 });
	const answer = fauxAssistantMessage([
		{ type: "thinking", thinking: "review" },
		{ type: "text", text: "Finished." },
	], { timestamp: 2 });
	const feedback = { type: "custom_message", display: false };
	const original = await finish(image, link);
	state.observeCustomMessage(feedback);
	const followUp = await finish(answer);
	state.endLiveCollection();

	function check(views: InstanceType<typeof AssistantMessageComponent>[]) {
		const process = state.getMessageState(image)?.process;
		assert.ok(process?.fold);
		assert.equal(process.messages.length, 2);
		for (const expanded of [false, true, false, true]) {
			// Opening the outer process alone should suffice, even with thinking hidden.
			if (process.expanded !== expanded) toggleProcessFold(process);
			for (const view of views) view.invalidate();
			const output = views.flatMap((view) => view.render(80)).join("\n");
			assert.equal(output.match(/Finished\./g)?.length, 1);
			assert.deepEqual(targets(output), expanded ? [first] : []);
		}
	}
	check([original, followUp]);
	state.syncFromSessionHistory([{ type: "message", message: image }, feedback, { type: "message", message: answer }]);
	check([new AssistantMessageComponent(image), new AssistantMessageComponent(answer)]);
});

test("replacing [thinking, text] with [text] keeps the answer visible through settlement", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const message = fauxAssistantMessage([
		{ type: "thinking", thinking: "draft reasoning" },
		{ type: "text", text: "draft answer" },
	]);
	const view = await finish(message, (final) => {
		final.content = [{ type: "text", text: link }];
	});
	state.endLiveCollection();
	for (const expanded of [false, true]) {
		state.setAllGlobalExpanded(expanded);
		view.invalidate();
		const output = view.render(80).join("\n");
		assert.deepEqual(targets(output), [first]);
		assert.doesNotMatch(output, /draft answer/);
	}
});

test("late text in an empty slot before a tool is not a trailing answer", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const tool = { type: "toolCall" as const, id: "read-one", name: "read", arguments: {} };
	const message = fauxAssistantMessage([{ type: "text", text: " " }, tool]);
	const view = await finish(message, (final) => {
		final.content = [{ type: "text", text: "before tool" }, tool, { type: "text", text: "after tool" }];
	});
	const groupId = state.getTurnId(tool.id);
	assert.ok(groupId);
	assert.deepEqual(state.getMessageState(message)?.parts, [
		{ type: "text", index: 0 },
		{ type: "group", groupId },
		{ type: "text", index: 2 },
	]);
	state.endLiveCollection();
	const output = view.render(80).join("\n");
	assert.doesNotMatch(output, /before tool/);
	assert.match(output, /after tool/);
});

test("moving a tool across text preserves its results and later replacements do not duplicate text", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const tool = { type: "toolCall" as const, id: "move", name: "read", arguments: {} };
	const message = fauxAssistantMessage([tool, { type: "text", text: "old" }]);
	const view = await finish(message, (final) => {
		final.content = [{ type: "text", text: "intro" }, tool];
	});
	message.content.push({ type: "text", text: link });
	state.observeFinalAssistantText(message);
	state.observeFinalAssistantText(message);
	state.observeToolResult(tool.id, { content: [{ type: "text", text: "result" }] }, false, false);
	const [group] = state.turnStates.values();
	assert.equal(state.turnStates.size, 1);
	assert.equal(group.tools.get(tool.id)?.output, "result");
	assert.deepEqual(state.getMessageState(message)?.parts, [
		{ type: "text", index: 0 },
		{ type: "group", groupId: group.id },
		{ type: "text", index: 2 },
	]);
	view.invalidate();
	assert.deepEqual(targets(view.render(80).join("\n")), [first]);
});

test("swapping tools around an unchanged text slot moves the live continuation, not their results", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const tool = (id: string) => ({ type: "toolCall" as const, id, name: "read", arguments: {} });
	const text = { type: "text" as const, text: "middle" };
	const message = fauxAssistantMessage([tool("a"), text, tool("b")], { stopReason: "toolUse" });
	await finish(message, (final) => {
		final.content = [tool("b"), text, tool("a")];
	});
	assert.deepEqual(state.getMessageState(message)?.parts, [
		{ type: "group", groupId: state.getTurnId("b") },
		{ type: "text", index: 1 },
		{ type: "group", groupId: state.getTurnId("a") },
	]);
	await finish(fauxAssistantMessage(tool("c"), { stopReason: "toolUse" }));
	assert.equal(state.getTurnId("c"), state.getTurnId("a"));
	assert.notEqual(state.getTurnId("c"), state.getTurnId("b"));
});

test("the final UI event cannot overwrite an unrelated message sharing its timestamp", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const original = fauxAssistantMessage("original", { timestamp: 1 });
	await finish(original);
	state.observeFinalAssistantText(fauxAssistantMessage([], { timestamp: 1 }));
	assert.equal(state.getMessageState(original)?.message, original);
	assert.deepEqual(state.getMessageState(original)?.parts, [{ type: "text", index: 0 }]);
});

test("late plain text separates tool groups without reassigning the tool result", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const call = (id: string) => fauxAssistantMessage([
		{ type: "toolCall", id, name: "read", arguments: {} },
	], { stopReason: "toolUse" });
	const view = await finish(call("a"), "Extra text.");
	state.observeToolResult("a", { content: [{ type: "text", text: "result" }] }, false, false);
	await finish(call("b"));
	view.invalidate();
	assert.equal(view.render(80).join("\n").match(/Extra text\./g)?.length, 1);
	const [before, after] = state.turnStates.values();
	assert.deepEqual([...before.tools.keys()], ["a"]);
	assert.equal(before.tools.get("a")?.output, "result");
	assert.deepEqual([...after.tools.keys()], ["b"]);
});
