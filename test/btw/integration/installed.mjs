import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { abortMain, observeAdapter, rejectDrift, rejectedSource } from "./bundle.mjs";
import { host } from "./host.mjs";
import { management, panelsAndTree } from "./lifecycle.mjs";

function mainState({ session, manager }) {
	return JSON.stringify({
		branch: manager.getBranch(), leaf: manager.getLeafId(), messages: session.messages,
		steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages(),
		tools: session.getActiveToolNames(), streaming: session.isStreaming,
	});
}

function verifySide(main, side, sessionId) {
	const { body } = side;
	assert.equal(body.model, main.body.model);
	assert.equal(body.tool_choice, "none");
	assert.equal(body.store, false);
	assert.equal(body.previous_response_id, undefined);
	assert.deepEqual(body.input.slice(0, main.body.input.length), main.body.input);
	assert.ok(main.body.tools.some(tool => tool.type === "web_search"));
	assert.deepEqual(body.tools, main.body.tools.filter(tool => tool.type === "function"));
	assert.doesNotMatch(JSON.stringify(body), /reserved draft|sk-synthetic/);
	assert.ok(side.session && side.session !== sessionId);
	assert.equal(main.body.prompt_cache_key, sessionId);
	assert.equal(body.prompt_cache_key, sessionId);
	assert.equal(body.prompt_cache_retention, undefined);
}

async function conversation(h, scenario) {
	const { session, manager, mode, wire } = h;
	assert.equal(h.btw().handlers.get("context_with_system").length, 1);
	const overlays = h.overlays();
	mode.editor.setText("reserved draft");
	const finishMain = wire.plan("Visible fragment", "Visible fragment and final");
	const main = session.prompt("Main request");
	await h.shown("Visible fragment");
	assert.ok(session.isStreaming);
	h.button("btw");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 1);
	const before = mainState(h);
	// HTTP completion must extend the visible delta. Keep the WS fixture unchanged.
	const sideFragment = scenario === "http" ? "Side fin" : "Side fragment";
	const finishSide = wire.plan(sideFragment, "Side final");
	h.input("Side question\r");
	await h.shown(sideFragment);
	if (scenario === "http") assert.doesNotMatch(h.screen(), /Side final/);
	const [first, side] = wire.calls;
	verifySide(first, side, manager.getSessionId());
	assert.match(JSON.stringify(side.body.input.at(-2)), /Visible fragment/);
	assert.match(JSON.stringify(side.body.input.at(-1)), /Side question/);
	assert.doesNotMatch(JSON.stringify(side.body.input), /and final/);

	// Hiding does not end a stream. Neither the reply nor a later draft
	// becomes a main turn, a tool execution, or an item in either queue.
	h.click("[ Hide ]");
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
	assert.equal(h.overlays(), overlays);
	assert.equal(wire.calls.length, 2);
	assert.equal(mainState(h), before);

	wire.plan("Pending answer", "Must not appear");
	h.input("\r");
	await h.shown("Pending answer");
	const pending = wire.calls.at(-1);
	assert.equal(pending.session, side.session);
	assert.match(JSON.stringify(pending.body.input), /Side question.*Side final.*second draft/);
	h.input("\x1b");
	await h.shown("Reply stopped");
	assert.ok(pending.cancelled());
	assert.equal(first.cancelled(), false);
	assert.equal(mainState(h), before);
	finishMain();
	await main;
	assert.equal(session.isStreaming, false);
	const after = mainState(h);
	assert.match(after, /Visible fragment and final/);
	assert.doesNotMatch(after, /Side question|Side final|second draft|Pending answer/);

	h.click("[ Refresh ]");
	await h.shown("Refresh context?");
	h.input("\t\r");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 3);
	wire.plan("Fresh reply");
	h.input("Fresh question");
	h.click("[ Send ]");
	await h.shown("Fresh reply");
	const fresh = wire.calls.at(-1);
	verifySide(first, fresh, manager.getSessionId());
	assert.notEqual(fresh.session, side.session);
	assert.match(JSON.stringify(fresh.body.input.at(-2)), /Visible fragment and final/);
	assert.doesNotMatch(JSON.stringify(fresh.body.input), /Side question|Side final|second draft|Pending answer/);
	assert.equal(mainState(h), after);
	h.input("\x1b");
	assert.equal(h.focus(), mode.editor);
	h.input("!");
	assert.equal(mode.editor.getText(), "reserved draft!");
	assert.deepEqual(wire.calls.map(call => call.via), Array(4).fill(scenario));
	for (const { body } of wire.calls) {
		if (scenario === "ws") assert.equal(body.type, "response.create");
		else assert.equal(body.stream, true);
	}
}

const scenario = process.argv[2];
const h = await host(scenario.endsWith("ws"), scenario === "headless");
if (scenario === "bundle-http" || scenario === "bundle-ws") {
	const verifyAdapter = observeAdapter();
	const via = scenario.slice("bundle-".length);
	await conversation(h, via);
	await rejectDrift(h, via);
	await abortMain(h, via);
	verifyAdapter();
	await h.close();
} else if (scenario.startsWith("bundle-")) {
	await rejectedSource(h, scenario);
	await h.close();
} else if (scenario === "http" || scenario === "ws") {
	const anchor = h.manager.appendCustomEntry("synthetic-anchor", {});
	await conversation(h, scenario);
	if (scenario === "http") await management(h);
	else await panelsAndTree(h, anchor);
} else if (scenario === "asset-override") {
	// An asset location is not a trusted SDK resolver. Exercise failure at
	// the first actual verification, without replacing any module or hook.
	process.env.PI_PACKAGE_DIR = "untrusted-relative-assets";
	h.wire.plan("Still available");
	await h.session.prompt("Ordinary request");
	await h.shown("Still available");
	h.button("btw");
	await h.shown("No reliable context");
	h.input("Must not send\r");
	await tick();
	assert.equal(h.wire.calls.length, 1);
	await h.close();
} else {
	assert.equal(h.btw().handlers.size, 0);
	assert.equal(h.overlays(), 1, "Only the original media reader may observe requests");
	if (h.mode) {
		assert.equal(h.mode.extensionWidgetsAbove.has("mpep-btw-bridge"), false);
		assert.doesNotMatch(h.screen(), /─ btw /);
	}
	assert.equal(h.wire.calls.length, 0);
	await h.close();
}
console.log(`verified ${scenario}`);
