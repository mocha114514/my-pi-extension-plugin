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
	const { installActivityComponents } = await import("../../mpep/turn-fold/view/activity-components.ts");
	const { installEntryCapture } = await import("../../mpep/turn-fold/capture/entry.ts");
	const state = await import("../../mpep/turn-fold/state/turn-manager.ts");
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
	const { toggleProcessFold } = await import("../../mpep/turn-fold/state/process-fold.ts");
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

test("replacing [thinking, text] with [text] leaves no stale summary or empty disclosure", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const message = fauxAssistantMessage([
		{ type: "thinking", thinking: "draft reasoning" },
		{ type: "text", text: "draft answer" },
	]);
	const view = await finish(message, (final) => {
		final.content = [Object.freeze({ type: "text" as const, text: link })];
		Object.freeze(final.content);
	});
	assert.equal(state.turnStates.size, 0);
	assert.deepEqual(state.getMessageState(message)?.parts, [{ type: "text", index: 0 }]);
	state.endLiveCollection();
	assert.equal(state.getMessageState(message)?.process?.fold, undefined);
	for (const expanded of [false, true]) {
		state.setAllGlobalExpanded(expanded);
		view.invalidate();
		const output = view.render(80).join("\n");
		assert.deepEqual(targets(output), [first]);
		assert.doesNotMatch(output, /draft answer|draft reasoning/);
	}
	const live = view.render(80);
	state.syncFromSessionHistory([{ type: "message", message }]);
	assert.deepEqual(new AssistantMessageComponent(message).render(80), live);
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

const text = (text: string) => ({ type: "text" as const, text });
const thought = (thinking: string) => ({ type: "thinking" as const, thinking });
const call = (id: string) => ({ type: "toolCall" as const, name: "read", id, arguments: { path: id } });

// Check actual settlement, including what escapes the outer disclosure, rather than
// inferring the user-visible answer from the number of groups alone.
function disclosure(
	state: Awaited<ReturnType<typeof setup>>["state"],
	views: { render(width: number): readonly string[] }[],
) {
	const render = () => views.flatMap((view) => view.render(96)).join("\n");
	const collapsed = render();
	assert.doesNotMatch(collapsed, /process-only|secret-/);
	assert.equal(collapsed.match(/final-answer/g)?.length, 1);
	state.setAllGlobalExpanded(true);
	const summaries = render();
	assert.doesNotMatch(summaries, /secret-/);
	assert.equal(summaries.match(/process-only/g)?.length, 1);
	for (const group of state.turnStates.values()) {
		for (const activity of group.activities) {
			if (activity.type === "thinking") activity.isExpanded = true;
		}
	}
	const expanded = render();
	return { collapsed, summaries, expanded };
}

test("rewriting reasoning text at message_end does not turn preceding process text into an answer", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const message = fauxAssistantMessage([text("process-only"), thought("secret-old"), text("final-answer")]);
	let original: unknown;
	const view = await finish(message, (final) => {
		original = state.getMessageState(final)?.blocks.get(1);
		final.content = [text("process-only"), thought("secret-new"), text("final-answer")];
		Object.freeze(final.content);
	});
	view.setHideThinkingBlock(true);
	state.endLiveCollection();
	const live = disclosure(state, [view]);
	assert.equal(state.getMessageState(message)?.blocks.get(1), original);
	assert.deepEqual(live.expanded.match(/process-only|secret-\w+|final-answer/g), [
		"process-only", "secret-new", "final-answer",
	]);
	state.syncFromSessionHistory([{ type: "message", message }]);
	assert.deepEqual(live, disclosure(state, [new AssistantMessageComponent(message, true)]));
});

test("inserting text between two thoughts splits the summary and keeps both records expandable", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const message = fauxAssistantMessage([thought("secret-a"), thought("secret-b"), text("final-answer")]);
	let first: unknown;
	let second: unknown;
	const view = await finish(message, (final) => {
		const blocks = state.getMessageState(final)!.blocks;
		first = blocks.get(0);
		second = blocks.get(1);
		final.content = [thought("secret-a"), text("process-only"), thought("secret-b"), text("final-answer")];
	});
	view.setHideThinkingBlock(true);
	state.endLiveCollection();
	const live = disclosure(state, [view]);
	const groups = [...state.turnStates.values()];
	assert.deepEqual(groups.map((group) => group.activities.length), [1, 1]);
	assert.equal(groups[0].activities[0], first);
	assert.equal(groups[1].activities[0], second);
	assert.deepEqual(live.expanded.match(/process-only|secret-\w+|final-answer/g), [
		"secret-a", "process-only", "secret-b", "final-answer",
	]);
	state.syncFromSessionHistory([{ type: "message", message }]);
	assert.deepEqual(live, disclosure(state, [new AssistantMessageComponent(message, true)]));
});

test("a rewrite matching the next thought cannot steal its identity or manual expansion", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const message = fauxAssistantMessage([thought("secret-a"), thought("secret-b"), text("final-answer")]);
	let opened: unknown;
	await finish(message, (final) => {
		const second = state.getMessageState(final)!.blocks.get(1);
		assert.ok(second && second !== "text" && second.type === "thinking");
		second.isExpanded = true;
		opened = second;
		final.content = [
			Object.freeze(thought("secret-b")),
			text("process-only"),
			Object.freeze(thought("secret-b")),
			text("final-answer"),
		];
	});
	const blocks = state.getMessageState(message)!.blocks;
	assert.equal(blocks.get(2), opened);
	assert.notEqual(blocks.get(0), opened);
	assert.equal(state.turnStates.size, 2);
});

test("splitting consecutive tool calls preserves results, IDs and the next assistant's group", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const message = fauxAssistantMessage([call("left"), call("right")], { stopReason: "toolUse", timestamp: 1 });
	const result = (toolCallId: string) => ({
		role: "toolResult",
		toolCallId,
		content: [text(toolCallId + " result")],
		isError: false,
	});
	let rightRecord: unknown;
	let rightActivity: unknown;
	const view = await finish(message, (final) => {
		const original = state.turnStates.get(state.getTurnId("right")!)!;
		state.observeToolResult("right", result("right"), false, false);
		rightRecord = original.tools.get("right");
		rightActivity = original.activities[1];
		final.content = [call("left"), text("process-only"), call("right")];
	});
	const left = state.turnStates.get(state.getTurnId("left")!)!;
	const right = state.turnStates.get(state.getTurnId("right")!)!;
	assert.notEqual(left.id, right.id);
	assert.deepEqual([...left.tools.keys()], ["left"]);
	assert.deepEqual([...right.tools.keys()], ["right"]);
	assert.equal(right.activities[0], rightActivity);
	assert.equal(right.tools.get("right"), rightRecord);
	state.observeToolResult("left", result("left"), false, false);
	state.observeToolResult("right", { content: [text("late partial")] }, true, false);
	assert.equal(left.tools.get("left")?.output, "left result");
	assert.equal(right.tools.get("right")?.output, "right result");
	const next = fauxAssistantMessage([thought("secret-next"), text("final-answer")], { timestamp: 2 });
	const follow = await finish(next);
	assert.equal(right.activities.at(-1), state.getMessageState(next)?.blocks.get(0));
	state.endLiveCollection();
	const live = disclosure(state, [view, follow]);
	assert.deepEqual(live.expanded.match(/read left|process-only|read right|secret-next|final-answer/g), [
		"read left", "process-only", "read right", "secret-next", "final-answer",
	]);
	const history = [message, result("left"), result("right"), next];
	state.syncFromSessionHistory(history.map((message) => ({ type: "message", message })));
	assert.deepEqual(live, disclosure(state, [new AssistantMessageComponent(message), new AssistantMessageComponent(next)]));
});

test("a cached tool view follows its call when a late text boundary splits the group", async (t) => {
	const { state, finish, fauxAssistantMessage } = await setup(t);
	const { createToolMouseRegion } = await import("../../mpep/turn-fold/view/mouse-interaction-handler.ts");
	const message = fauxAssistantMessage([call("left"), call("right")], { stopReason: "toolUse" });
	let region: ReturnType<typeof createToolMouseRegion> | undefined;
	await finish(message, (final) => {
		region = createToolMouseRegion(
			{ render: () => ["read right    "], invalidate() {} },
			"right",
			state.getTurnId("right")!,
		);
		final.content = [call("left"), text("process-only"), call("right")];
	});
	assert.ok(region);
	state.setAllGlobalExpanded(true);
	region.render(14);
	region.handleMouse({
		type: "click",
		button: "left",
		clickCount: 2,
		shift: false,
		alt: false,
		ctrl: false,
		x: 12,
		y: 0,
		screenX: 12,
		screenY: 0,
		width: 14,
		height: 1,
	});
	assert.equal(state.turnStates.get(state.getTurnId("left")!)?.expanded, true);
	assert.equal(state.turnStates.get(state.getTurnId("right")!)?.expanded, false);
});

test("a split inside a group anchored on the preceding message cannot move that message's activities", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const prior = fauxAssistantMessage(thought("secret-prior"), { timestamp: 1 });
	const first = await finish(prior);
	const original = state.getMessageState(prior)!.blocks.get(0);
	const message = fauxAssistantMessage([thought("secret-a"), thought("secret-b"), text("final-answer")], { timestamp: 2 });
	const second = await finish(message, (final) => {
		final.content = [thought("secret-a"), text("process-only"), thought("secret-b"), text("final-answer")];
	});
	state.endLiveCollection();
	const live = disclosure(state, [first, second]);
	const groups = [...state.turnStates.values()];
	assert.equal(groups[0].activities[0], original);
	assert.deepEqual(groups.map((group) => group.activities.length), [2, 1]);
	assert.deepEqual(state.getMessageState(prior)?.parts, [{ type: "group", groupId: groups[0].id }]);
	assert.deepEqual(state.getMessageState(message)?.parts, [
		{ type: "text", index: 1 }, { type: "group", groupId: groups[1].id }, { type: "text", index: 3 },
	]);
	state.syncFromSessionHistory([prior, message].map((message) => ({ type: "message", message })));
	assert.deepEqual(live, disclosure(state, [new AssistantMessageComponent(prior), new AssistantMessageComponent(message)]));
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

test("final thoughts replace only their own records in shared and local groups, exactly as on replay", async (t) => {
	const { state, finish, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const prior = fauxAssistantMessage([thought("secret-same"), call("held")], { timestamp: 1, stopReason: "toolUse" });
	const firstView = await finish(prior);
	const result = { role: "toolResult", toolCallId: "held", content: [text("done")], isError: false };
	state.observeToolResult("held", result, false, false);
	const inherited = state.turnStates.get(state.getTurnId("held")!)!;
	const original = [...inherited.activities];
	const tool = inherited.tools.get("held");
	const message = fauxAssistantMessage([
		thought("secret-same"), thought("secret-keep"), text("process-only"),
		thought("secret-drop"), thought("secret-local"), text("final-answer"),
	], { timestamp: 2 });
	const secondView = await finish(message, (final) => {
		const blocks = state.getMessageState(final)!.blocks;
		assert.notEqual(blocks.get(0), original[0]);
		final.content = [final.content[1]!, final.content[2]!, final.content[4]!, final.content[5]!];
		Object.freeze(final.content);
	});
	state.observeFinalAssistantText(message);
	const slots = state.getMessageState(message)!.blocks;
	assert.deepEqual(inherited.activities, [...original, slots.get(0)]);
	assert.equal(inherited.activities[0], original[0]);
	assert.equal(inherited.tools.get("held"), tool);
	assert.equal(tool?.output, "done");
	assert.deepEqual([...state.turnStates.values()].map((group) => group.activities.length), [3, 1]);
	state.endLiveCollection();
	const live = disclosure(state, [firstView, secondView]);
	assert.deepEqual(live.expanded.match(/secret-\w+/g), ["secret-same", "secret-keep", "secret-local"]);
	state.syncFromSessionHistory([prior, result, message].map((entry) => ({ type: "message", message: entry })));
	assert.deepEqual(live, disclosure(state, [new AssistantMessageComponent(prior), new AssistantMessageComponent(message)]));
});

test("an early replacement preserves shifted thought identity and independent activities, even on a later blank rewrite", async (t) => {
	const { state, fauxAssistantMessage, AssistantMessageComponent } = await setup(t);
	const draft = fauxAssistantMessage(thought("secret-old"), { timestamp: 3 });
	state.observeAssistant(draft, true);
	const notice = state.observeNotification({ render: () => ["notice-stays"], invalidate() {} })!;
	draft.content.push(thought("secret-kept"), call("independent"));
	state.observeAssistant(draft);
	const slots = state.getMessageState(draft)!.blocks;
	const kept = slots.get(1);
	assert.ok(kept && kept !== "text" && kept.type === "thinking");
	kept.isExpanded = true;
	const group = notice.group!;
	const tool = group.tools.get("independent");
	Object.freeze(draft.content);
	const replacement = { ...draft, content: draft.content.slice(1) };
	Object.freeze(replacement.content);
	state.finishAssistant(replacement);
	assert.equal(state.getMessageState(replacement)?.blocks.get(0), kept);
	assert.equal(kept.isExpanded, true);
	assert.deepEqual(group.activities, [notice.activity, kept, slots.get(2)]);

	// The UI can receive a further replacement after the extension event.
	const final = { ...replacement, content: [thought("   "), text("final-answer")] };
	Object.freeze(final.content);
	state.observeFinalAssistantText(final, replacement);
	state.observeFinalAssistantText(final);
	state.observeToolResult("independent", { content: [text("late-result")] }, false, false);
	assert.deepEqual(group.activities, [notice.activity, slots.get(2)]);
	assert.equal(group.tools.get("independent"), tool);
	assert.equal(tool?.output, "late-result");
	assert.deepEqual(draft.content[0], thought("secret-old"));
	assert.deepEqual(replacement.content[0], thought("secret-kept"));
	state.endLiveCollection();
	state.setAllGlobalExpanded(true);
	const output = new AssistantMessageComponent(final).render(96).join("\n");
	assert.match(output, /notice-stays/);
	assert.match(output, /final-answer/);
	assert.doesNotMatch(output, /secret-/);
});

test("a tool first delivered in place of a streamed thought stays before the answer", async (t) => {
	const { state, fauxAssistantMessage } = await setup(t);
	const message = fauxAssistantMessage(thought("secret-transient"));
	state.observeAssistant(message, true);
	message.content = [call("first-seen"), text("final-answer")];
	Object.freeze(message.content);
	state.finishAssistant(message);
	const groupId = state.getTurnId("first-seen");
	assert.ok(groupId);
	assert.deepEqual(state.getMessageState(message)?.parts, [
		{ type: "group", groupId },
		{ type: "text", index: 1 },
	]);
	assert.equal(state.turnStates.size, 1);
	assert.deepEqual(state.turnStates.get(groupId)?.activities.map((activity) => activity.type), ["tool"]);
});
