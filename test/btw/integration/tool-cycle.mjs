import assert from "node:assert/strict";
import { host } from "./host.mjs";

/** Pi executes two harmless calls in order. Pause the second one so the
 * branch really contains a tool issuer with only one of its two results. */
export async function toolCycle() {
	const started = Promise.withResolvers();
	const release = Promise.withResolvers();
	let runs = 0;
	const tool = {
		name: "sample_receipt", label: "Receipt", description: "Return a synthetic receipt.",
		parameters: { type: "object", properties: {} }, executionMode: "sequential",
		async execute() {
			const number = ++runs;
			if (number === 2) {
				started.resolve();
				await release.promise;
			}
			return { content: [{ type: "text", text: `Receipt ${number}` }], details: {} };
		},
	};
	const h = await host(false, false, [tool]);
	const { session, manager, wire } = h;
	const results = () => manager.buildSessionProjection().messages.filter(m => m.role === "toolResult");
	async function ask(question, reply) {
		const before = h.mainState();
		wire.planSide(question, reply);
		h.input(`${question}\r`);
		await h.shown(reply);
		assert.equal(h.mainState(), before);
		return JSON.stringify(wire.calls.at(-1).body.input);
	}

	wire.plan("Baseline answer");
	await session.prompt("Baseline question");
	const firstResult = Promise.withResolvers();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "toolResult") firstResult.resolve();
	});
	wire.planTools(tool.name);
	const main = session.prompt("Collect both receipts");
	await Promise.race([Promise.all([firstResult.promise, started.promise]), main]);
	unsubscribe();
	assert.equal(runs, 2);
	assert.equal(results().length, 1);
	h.button("btw");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 2);
	const partial = await ask("Before the pair?", "Previous cycle only");
	assert.match(partial, /Baseline question.*Baseline answer.*Before the pair/);
	assert.doesNotMatch(partial, /Collect both receipts|Receipt 1|Receipt 2/);
	assert.ok(!wire.calls.at(-1).body.input.some(item => item.type === "function_call"));
	h.click("[ Hide ]");

	// Both results now belong to a complete cycle. The next model response
	// is still streaming, so it must not enter even a freshly sampled chat.
	const finish = wire.plan("Unfinished continuation", "Unfinished continuation completed");
	release.resolve();
	await h.shown("Unfinished continuation");
	assert.equal(results().length, 2);
	assert.ok(session.isStreaming);
	h.button("btw");
	await h.shown("Previous cycle only");
	h.click("[ Refresh ]");
	await h.shown("Refresh context?");
	h.input("\t\r");
	await h.shown("Ask a side question");
	assert.equal(wire.calls.length, 4);
	const complete = await ask("After the pair?", "Both receipts available");
	assert.match(complete, /Collect both receipts.*Receipt 1.*Receipt 2.*After the pair/);
	assert.doesNotMatch(complete, /Unfinished continuation|Before the pair|Previous cycle only/);
	finish();
	await main;
	assert.equal(wire.calls.length, 5);

	// Even if the provider emits real calls for a registered main tool, the
	// side conversation must neither execute them nor request another turn.
	const before = h.mainState();
	wire.planTools(tool.name, "An unexpected call");
	h.input("An unexpected call\r");
	await h.shown("Reply failed.");
	assert.equal(h.mainState(), before);
	assert.equal(runs, 2);
	assert.deepEqual(h.executions, [tool.name, tool.name]);
	assert.equal(wire.calls.length, 6);
	await h.close();
}
