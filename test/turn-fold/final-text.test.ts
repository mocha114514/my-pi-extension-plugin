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
	async function finish(message: ReturnType<typeof fauxAssistantMessage>, appended?: string) {
		state.observeAssistant(message, true);
		const component = new AssistantMessageComponent();
		component.updateContent(message, true);
		state.finishAssistant(message);
		// A later extension returns a new message. Pi applies it to the same object
		// before notifying the TUI, so comparing the message references is insufficient.
		if (appended) message.content = [...message.content, { type: "text", text: appended }];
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
