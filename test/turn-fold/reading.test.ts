import assert from "node:assert/strict";
import test from "node:test";
import { fold, setup } from "./reading-fixture.ts";

const F8 = "\x1b[19~";
const RIGHT = "\x1b[C";
const ENTER = "\r";
const ESC = "\x1b";

for (const mode of ["fullscreen", "regular"] as const) {
	test(`F8 ${mode}: real host walks process, group, thought and built-in tool`, async t => {
		const f = await setup(t, mode, true);
		f.chat.addChild(new f.pi.UserMessageComponent("question"));
		const { assistant, process, group, tool } = f.work();
		const children = f.chat.children.slice();
		const original = f.paint();
		const initial = f.read(assistant);
		assert.deepEqual(initial.targets.map(item => item.id), [process]);
		assert.doesNotMatch(original, /filtered-thought|tool-detail|visible\.txt/);
		f.send(F8, ENTER);
		f.paint();
		assert.notEqual(f.renderer.getFocusedComponent(), f.editor);
		function next() {
			f.send(RIGHT, ENTER);
			return f.paint();
		}
		assert.match(next(), /thinking/i);
		const opened = next();
		assert.match(opened, /visible\.txt/);
		assert.doesNotMatch(opened, /filtered-thought|tool-detail|never-disclose/);
		assert.match(next(), /filtered-thought/);
		const result = next();
		assert.match(result, /tool-detail/);
		assert.doesNotMatch(result, /private-source|never-disclose/);
		const fullscreen = mode === "fullscreen";
		assert.equal(process.expanded, fullscreen);
		assert.equal(group.expanded, fullscreen);
		assert.equal(group.tools.get("one")!.isExpanded, fullscreen);
		assert.equal(Reflect.get(tool, "expanded"), fullscreen);
		assert.equal(f.state.liveState.globalExpanded, false);
		f.send(ENTER);
		assert.doesNotMatch(f.paint(), /tool-detail/);
		f.send(ESC);
		const after = f.paint();
		assert.equal(f.renderer.getFocusedComponent(), f.editor);
		assert.equal(f.editor.getText(), "still editing");
		assert.deepEqual(f.chat.children, children);
		if (fullscreen) assert.match(after, /filtered-thought/);
		else {
			assert.equal(after, original);
			f.send(F8, ENTER);
			assert.doesNotMatch(f.paint(), /filtered-thought|visible\.txt|tool-detail/);
			f.send(ESC);
		}
	});

	test(`${mode}: parent visibility, stable IDs and revoked thought permissions`, async t => {
		const f = await setup(t, mode);
		const { assistant, process, group, message } = f.work();
		const visit = {};
		const read = () => f.read(assistant, visit);
		f.paint();
		fold(read().targets[0]).toggle();
		if (mode === "fullscreen") f.paint();
		assert.deepEqual(read().targets.map(item => item.id), [process, group]);
		fold(read().targets[1]).toggle();
		if (mode === "fullscreen") f.paint();
		const expanded = read();
		const thought = fold(expanded.targets[2]);
		assert.equal(thought.id, group.activities[0]);
		assert.equal(expanded.targets.length, 4, "redacted placeholder is not actionable");
		const first = message.content[0];
		assert.equal(first.type, "thinking");
		first.redacted = true;
		assert.equal(thought.current(), false);
		thought.toggle();
		assert.doesNotMatch(read().text, /filtered-thought|private-source/);
		first.redacted = false;
		assistant.setHideThinkingBlock(true);
		f.paint();
		const hidden = read();
		assert.equal(hidden.targets.some(item => item.id === thought.id), false);
		const oldTool = fold(hidden.targets.at(-1));
		fold(hidden.targets[1]).toggle();
		assert.equal(oldTool.current(), false);
		oldTool.toggle();
		if (mode === "fullscreen") f.paint();
		assert.deepEqual(read().targets.map(item => item.id), [process, group]);
		assert.equal(group.tools.get("one")!.isExpanded, false);
	});
}

test("a never-painted opaque card keeps its summary without an empty action or a fallback to raw text", async t => {
	const f = await setup(t, "regular");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const note = { role: "custom" as const, customType: "private", display: true, content: "raw-card", timestamp: 1 };
	f.state.markRunStart();
	assert.ok(f.state.observeCustomMessage(note));
	let paints = 0;
	const card = new f.pi.CustomMessageComponent(note, () => ({
		render() { paints++; return ["filtered-card"]; }, invalidate() {},
	}));
	f.chat.addChild(card);
	const message = fauxAssistantMessage("final-answer");
	f.state.observeAssistant(message, true);
	const assistant = new f.pi.AssistantMessageComponent(message);
	f.chat.addChild(assistant);
	f.state.finishAssistant(message);
	f.state.endLiveCollection();
	f.paint();
	const visit = {};
	const read = () => f.read(assistant, visit);
	fold(read().targets[0]).toggle();
	assert.match(read().text, /note/i);
	assert.doesNotMatch(read().text, /raw-card|filtered-card/);
	assert.equal(read().targets.length, 1);
	assert.equal(paints, 0);

	// A real main paint can authorize the card. A subsequent rebuild revokes it.
	f.state.setAllGlobalExpanded(true);
	assert.match(f.paint(), /filtered-card/);
	f.state.setAllGlobalExpanded(false);
	f.paint();
	const before = paints;
	fold(read().targets[1]).toggle();
	assert.match(read().text, /filtered-card/);
	assert.equal(paints, before);
	card.invalidate();
	assert.doesNotMatch(read().text, /raw-card|filtered-card/);
	assert.equal(read().targets.length, 1);
});

test("a detached assistant, replaced widget or late shutdown cannot act on a replacement", async t => {
	const f = await setup(t, "fullscreen");
	const { assistant, process } = f.work();
	f.paint();
	const old = fold(f.read(assistant).targets[0]);
	f.chat.children[0] = new f.pi.UserMessageComponent("replacement");
	assert.equal(old.current(), false);
	old.toggle();
	assert.equal(process.expanded, false);
	const previous = f.provider();
	const release = f.reload();
	assert.notEqual(f.provider(), previous);
	const fresh = f.provider();
	f.shutdown();
	assert.equal(f.provider(), fresh);
	f.unmount();
	assert.equal(f.provider(), undefined);
	release();
});

test("regular: reuse a filtered renderer and never paint a live component to measure it", async t => {
	const f = await setup(t, "regular");
	const { Text } = await import("@earendil-works/pi-tui");
	const { assistant, tool } = f.work(false, {
		renderCall: () => new Text("masked-call", 0, 0),
		renderResult: () => new Text("\x1b]8;;file:///safe.txt\x07safe-label\x1b]8;;\x07", 0, 0),
	});
	f.paint();
	const visit = {};
	const read = () => f.read(assistant, visit);
	const old = tool.render;
	tool.render = () => assert.fail("the real tool was rendered");
	try {
		fold(read().targets[0]).toggle();
		fold(read().targets[1]).toggle();
		fold(read().targets.at(-1)).toggle();
		const expanded = read();
		assert.match(expanded.lines.join("\n"), /file:\/\/\/safe\.txt/);
		assert.match(expanded.text, /masked-call/);
		assert.doesNotMatch(expanded.text, /tool-detail|never-disclose/);
		assert.equal(f.read(assistant).targets.length, 1, "a second visit has independent folds");
	} finally {
		tool.render = old;
	}
});
