import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import {
	askChildEnv, askReplyPrompt, askResultDetails, createAskCard, createAskChannel,
	getAskBridge, provideAskBridge, readAskChannel, readChildAsk, requireAskReceipt,
} from "../../mpep/shared/ask.ts";

test("Ask protocol: Pi's event bus resolves the active local bridge synchronously, not across runtimes", () => {
	const events = createEventBus();
	const host = { events };
	let active = ["ask"];
	const provider = { events, getActiveTools: () => active };
	assert.equal(getAskBridge(host), undefined);
	const close = provideAskBridge(provider, () => assert.fail("inactive bridge"));
	assert.equal(getAskBridge(host), undefined);
	active = ["ask_reply"];
	const bridge = getAskBridge(host);
	assert.ok(bridge);
	assert.equal(getAskBridge(host), bridge);
	assert.equal(getAskBridge({ events: createEventBus() }), undefined);
	active = [];
	assert.equal(getAskBridge(host), undefined);
	const request = {
		card: createAskCard("Which?"), source: "worker", taskId: "original",
		deliver: async () => "queued" as const,
	};
	assert.equal(bridge.register(request), undefined);
	close();
	active = ["ask_reply"];
	assert.ok(bridge.signal.aborted);
	assert.equal(bridge.register(request), undefined);
	assert.equal(getAskBridge(host), undefined);
});

test("Ask protocol: only the direct child's successful final tool event carries a card", () => {
	const channel = createAskChannel();
	const next = createAskChannel();
	const inherited = askChildEnv(channel);
	assert.notEqual(channel, next);
	assert.equal(readAskChannel({ ...inherited, ...askChildEnv() }), undefined);
	assert.equal(readAskChannel({ ...inherited, ...askChildEnv(next) }), next);
	assert.equal(readAskChannel(askChildEnv("invalid")), undefined);
	const card = createAskCard("Which?\n继续？", ["A", "B"]);
	const event = {
		type: "tool_execution_end", toolName: "ask", toolCallId: "call-1", isError: false,
		result: { details: askResultDetails(channel, card), content: [] },
	};
	assert.deepEqual(readChildAsk(JSON.parse(JSON.stringify(event)), channel), card);
	assert.equal(readChildAsk(event, undefined), undefined);
	assert.equal(readChildAsk(event, next), undefined);
	for (const override of [
		{ type: "message_end" }, { type: "tool_execution_update" }, { toolName: "ask_reply" },
		{ isError: true }, { isError: undefined }, { result: { details: { card } } },
		{ result: { details: { channel, card: { ...card, options: [42] } } } },
		{ result: { details: { channel, card: { ...card, questionId: "" } } } },
	]) assert.equal(readChildAsk({ ...event, ...override }, channel), undefined);
});

test("Ask protocol: reply preserves provenance and exact text, RPC owns the request ID and receipt", () => {
	const card = createAskCard("Which timezone?", ["UTC"]);
	const answer = "UTC+8\n\"local\"";
	const prompt = askReplyPrompt("Christina", card, answer);
	assert.equal(prompt.type, "prompt");
	assert.equal(prompt.streamingBehavior, "steer");
	assert.ok(!("id" in prompt));
	assert.match(prompt.message, /not a user decision or approval/);
	assert.deepEqual(JSON.parse(prompt.message.split("\n")[1]), {
		source: "Christina", questionId: card.questionId, question: card.question, answer,
	});
	for (const disposition of ["queued", "started"]) {
		assert.equal(requireAskReceipt({ disposition }), disposition);
	}
	for (const data of [undefined, null, true, { success: true }, { disposition: "handled" }]) {
		assert.throws(() => requireAskReceipt(data), /did not confirm/);
	}
});
