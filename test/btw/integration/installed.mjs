import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as wait } from "node:timers/promises";
import { abortMain, localConversation } from "./bundle.mjs";
import { host } from "./host.mjs";
import { management, panelsAndTree } from "./lifecycle.mjs";
import { toolCycle } from "./tool-cycle.mjs";

async function conversation(h, scenario) {
	const { session, mode, wire } = h;
	mode.editor.setText("reserved draft");
	wire.plan("Committed answer");
	await session.prompt("Main request");
	await h.shown("Committed answer");
	assert.equal(wire.calls[0].via, scenario);
	assert.ok(wire.calls[0].body.tools.some(tool => tool.type === "web_search"));

	// A visible partial and its new user turn are not a complete exchange.
	const finishMain = wire.plan("Visible fragment", "Visible fragment and final");
	const main = session.prompt("Unfinished question");
	await h.shown("Visible fragment");
	assert.ok(session.isStreaming);
	const before = h.mainState();
	h.button("btw");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 2);
	const activeMain = wire.calls.at(-1);
	const finishSide = wire.planSide("Side question", "Side fin", "Side final");
	h.input("Side question\r");
	await h.shown("Side fin");
	assert.doesNotMatch(h.screen(), /Side final/);
	const side = wire.calls.at(-1);
	assert.match(JSON.stringify(side.body.input), /Main request.*Committed answer.*Side question/);
	assert.doesNotMatch(JSON.stringify(side.body.input), /Unfinished question|Visible fragment/);

	// Hiding does not end a stream. Neither the reply nor a later draft
	// becomes a main turn, a tool execution, or an item in either queue.
	h.click("× ╮");
	assert.equal(h.focus(), mode.editor);
	assert.equal(side.cancelled(), false);
	finishSide();
	await tick();
	h.button("btw");
	await h.shown("Side final");
	h.click("[ Copy ]");
	await tick();
	assert.deepEqual(h.copied, ["Side final"]);
	h.input("second draft");
	const oldEditor = mode.editor;
	await h.bind();
	// terminal-interaction replaces the editor and Pi gives it focus. A
	// passive owner must not steal it back. Reopen the existing lease.
	assert.notEqual(mode.editor, oldEditor);
	assert.equal(h.focus(), mode.editor);
	h.button("btw");
	await h.shown("second draft");
	assert.match(h.screen(), /Side final/);
	assert.equal(wire.calls.length, 3);
	assert.equal(h.mainState(), before);

	wire.planSide("second draft", "Pending answer", "Pending answer and final");
	h.input("\r");
	await h.shown("Pending answer");
	const pending = wire.calls.at(-1);
	assert.match(JSON.stringify(pending.body.input), /Side question.*Side final.*second draft/);
	h.input("\x1b");
	await h.shown("Reply stopped");
	assert.ok(pending.cancelled());
	assert.equal(activeMain.cancelled(), false);
	assert.equal(h.mainState(), before);
	finishMain();
	await main;
	assert.equal(session.isStreaming, false);
	const after = h.mainState();
	assert.match(after, /Visible fragment and final/);
	assert.doesNotMatch(after, /Side question|Side final|second draft|Pending answer/);

	// The main stream has since finished. Rewind across the cancelled reply:
	// the next serialized request must still start at the original snapshot.
	h.input("\x1b\x1b");
	await h.shown("[ Rewind ]");
	h.key("\x1b[A");
	h.input("\r");
	await h.shown("[ Send ]");
	assert.equal(wire.calls.length, 4);
	wire.planSide("Side question edited", "Revised reply");
	h.input(" edited\r");
	await h.shown("Revised reply");
	const rewound = JSON.stringify(wire.calls.at(-1).body.input);
	assert.match(rewound, /Main request.*Committed answer.*Side question edited/);
	assert.doesNotMatch(rewound, /Unfinished question|Visible fragment|Side final|second draft|Pending answer/);
	assert.equal(h.mainState(), after);

	h.click("[ Refresh ]");
	await h.shown("Refresh context?");
	h.input("\t\r");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 5);
	wire.planSide("Fresh question", "Fresh reply");
	h.input("Fresh question");
	h.click("[ Send ]");
	await h.shown("Fresh reply");
	const fresh = wire.calls.at(-1);
	assert.match(JSON.stringify(fresh.body.input), /Unfinished question.*Visible fragment and final.*Fresh question/);
	assert.doesNotMatch(JSON.stringify(fresh.body.input), /Side question|Side final|second draft|Pending answer|Revised reply/);
	assert.equal(h.mainState(), after);
	h.input("\x1b");
	await wait(500);
	assert.equal(h.focus(), mode.editor);
	h.input("!");
	assert.equal(mode.editor.getText(), "reserved draft!");
	assert.equal(wire.calls.length, 6);
}

const scenario = process.argv[2];
if (scenario.endsWith("sdk-tools")) {
	await toolCycle();
} else {
	const h = await host(scenario.endsWith("ws"), scenario === "headless");
	if (["headless", "worker", "guard-child"].includes(scenario)) {
		if (h.mode) {
			assert.equal(h.mode.extensionWidgetsAbove.has("mpep-btw-bridge"), false);
			assert.doesNotMatch(h.screen(), /─ btw /);
		}
		assert.equal(h.wire.calls.length, 0);
		await h.close();
	} else if (scenario.startsWith("bundle-local-")) {
		try {
			await localConversation(h, scenario);
		} finally {
			await h.close();
		}
	} else if (scenario.startsWith("bundle-")) {
		await conversation(h, scenario.slice("bundle-".length));
		await abortMain(h);
		await h.close();
	} else {
		const anchor = h.manager.appendCustomEntry("synthetic-anchor", {});
		await conversation(h, scenario);
		if (scenario === "http") await management(h);
		else await panelsAndTree(h, anchor);
	}
}
console.log(`verified ${scenario}`);
