import assert from "node:assert/strict";

/** The shared conversation already cancels a side reply under a live main
 * stream. Exercise the reverse direction with the same pinned background. */
export async function abortMain(h) {
	h.wire.plan("Second main stream", "Cancelled main");
	const main = h.session.prompt("Next main request");
	await h.shown("Second main stream");
	h.button("btw");
	await h.shown("Fresh reply");
	const finish = h.wire.planSide("Stay independent", "Independent res", "Independent result");
	h.input("Stay independent\r");
	await h.shown("Independent res");
	assert.doesNotMatch(h.screen(), /Independent result/);
	const side = h.wire.calls.at(-1);
	assert.match(JSON.stringify(side.body.input), /Fresh question.*Fresh reply.*Stay independent/);
	assert.doesNotMatch(JSON.stringify(side.body.input), /Second main stream|Next main request/);
	await h.session.abort();
	await main;
	assert.equal(h.session.isStreaming, false);
	assert.equal(side.cancelled(), false);
	finish();
	await h.shown("Independent result");
	assert.doesNotMatch(JSON.stringify(h.manager.getBranch()), /Stay independent|Independent result/);
}

export async function localConversation(h, scenario) {
	const { session, manager, wire } = h;
	const reload = scenario === "bundle-local-reload";
	const hosted = scenario === "bundle-local-grep-hosted";
	async function main(question, answer) {
		wire.plan(answer);
		await session.prompt(question);
		await h.shown(answer);
		assert.equal(session.messages.at(-1).stopReason, "stop");
		// Check the serialized request, not just the model's opt-in flag.
		const tools = wire.calls.at(-1).body.tools ?? [];
		assert.equal(tools.some(tool => tool.type === "web_search"), hosted);
	}
	async function side(question, answer, expected) {
		const before = h.mainState();
		wire.planSide(question, answer);
		h.input(`${question}\r`);
		await h.shown(answer);
		const { body } = wire.calls.at(-1);
		// Check the conversation, not the encoding or the choice of context source.
		const input = JSON.stringify(body.input);
		assert.match(input, expected);
		assert.doesNotMatch(input, /Sibling|Later main|Discarded draft/);
		assert.equal(h.mainState(), before);
	}

	if (reload) {
		const anchor = manager.appendCustomEntry("synthetic-anchor", {});
		await main("Sibling question", "Sibling answer");
		assert.equal((await session.navigateTree(anchor)).cancelled, false);
	}
	await main("First question", "First answer");
	if (reload) {
		h.mode.resetExtensionUI();
		await session.reload();
	} else {
		const active = session.getActiveToolNames();
		assert.ok(active.includes("codemode") && !active.includes("grep"));
		session.setActiveToolsByName([...active, "grep"]);
		await main("Second question", "Second answer");
		const systems = manager.buildSessionProjection().messages.filter(m => m.role === "system");
		assert.equal(systems.length, 2);
		assert.ok(systems[1].toolsAdded.some(tool => tool.name === "grep"));
	}

	const original = h.mainState();
	h.button("btw");
	await h.shown("Ask a side question");
	assert.equal(h.mainState(), original);
	assert.equal(wire.calls.length, 2);
	if (reload) {
		await side("Side question", "Side answer", /First question.*First answer.*Side question/);
		assert.equal(wire.calls.at(-1).body.reasoning.effort, "high");
		// This model has no extended levels. Cycling past high wraps to off locally.
		h.click("[ high ]");
		await h.shown("[ off ]");
		assert.equal(session.thinkingLevel, "high");
		h.click("× ╮");
		// A newer main turn must not replace an already open side conversation.
		await main("Later main question", "Later main answer");
		h.button("btw");
		await h.shown("Side answer");
		await side(
			"Follow up: keep  both spaces?", "Final answer",
			/First question.*First answer.*Side question.*Side answer.*Follow up/,
		);
		assert.equal(wire.calls.at(-1).body.reasoning.effort, "none");
	} else {
		// A draft makes a successful refresh observable even with unchanged history.
		h.input("Discarded draft");
		h.click("[ Refresh ]");
		await h.shown("Refresh context?");
		h.input("\t\r");
		await h.shown("Ask a side question");
		assert.equal(wire.calls.length, 2);
		assert.equal(h.mainState(), original);
		await side("Side question", "Side answer", /First question.*First answer.*Second question.*Second answer.*Side question/);
	}
	assert.deepEqual(h.executions, []);
}
