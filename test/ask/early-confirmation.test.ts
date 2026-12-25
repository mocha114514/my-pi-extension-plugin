import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { assistant } from "../shared/compaction-fixture.ts";
import { setup } from "./fixture.ts";

type Outcome = "ok" | "missing" | "error" | "replaced" | "revoked" | "rpc";

/** Pi 1.11 finalizes each parallel call before Promise.all, but appends the
 * ordered toolResult messages only after the last sibling has finished. The
 * run signal can therefore be aborted despite an already successful Ask. */
async function interruptedBatch(t: TestContext, partial = false, outcome: Outcome = "ok") {
	const h = setup(t);
	const run = new AbortController();
	h.setIdle(false);
	Object.defineProperty(h.ctx, "signal", { get: () => h.ctx.isIdle() ? undefined : run.signal });

	const message = assistant("toolUse");
	const questions = partial ? ["First?", "Second?"] : ["First?"];
	message.content = questions.map((question, index) => ({
		type: "toolCall", id: `ask-${index}`, name: "ask", arguments: { question },
	}));
	message.content.push({ type: "toolCall", id: "slow", name: "slow", arguments: {} });
	const messageEntryId = h.manager.appendMessage(message);
	const results = await Promise.all(questions.map(async (question, index) => {
		const toolCallId = `ask-${index}`;
		const result = await h.call("ask", { question }, run.signal, toolCallId);
		h.emit("tool_execution_end", { toolName: "ask", toolCallId, result, isError: false });
		return { toolCallId, result };
	}));
	const [first, second] = h.view().read();
	h.view().confirm(first.questionId, "early answer");
	assert.equal(h.manager.getLeafId(), messageEntryId, "the click alone is not a receipt");
	assert.equal(h.notices.length, 0);

	run.abort();
	const failure = { content: [{ type: "text" as const, text: "aborted" }], details: {} };
	h.emit("tool_execution_end", { toolName: "slow", toolCallId: "slow", result: failure, isError: true });
	const toolResultEntryIds: string[] = [];
	for (const { toolCallId, result } of results) {
		if (outcome === "missing") continue;
		// Pi forwards result.details by reference; an in-place replacement must
		// not rewrite the identity of the card the user actually answered.
		const details = result.details as { card: { question: string }; channel?: string };
		if (outcome === "replaced") details.card.question = "Replacement?";
		if (outcome === "rpc") details.channel = "expired";
		const id = h.manager.appendMessage({
			role: "toolResult", toolName: "ask", toolCallId, content: result.content, details,
			isError: outcome === "error", timestamp: 2,
		});
		if (outcome === "revoked") h.manager.appendContextEdit(id, null);
		toolResultEntryIds.push(id);
	}
	toolResultEntryIds.push(h.manager.appendMessage({
		role: "toolResult", toolName: "slow", toolCallId: "slow", ...failure, isError: true, timestamp: 3,
	}));
	h.emit("turn_end", { message, messageEntryId, toolResultEntryIds, context: { pendingMessages: [] } });
	h.setIdle(true);
	h.emit("agent_settled", { aborted: true });
	assert.equal(h.notices.length, 0, "saving an early click must not steer or wake the aborted run");
	return { h, second };
}

function confirmations(h: ReturnType<typeof setup>) {
	return h.manager.getBranch().filter(e => e.type === "custom" && e.customType === "mpep.ask.local-confirmation.v1");
}

test("Ask: a successful parallel receipt survives sibling abort without scheduling a wake", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { h } = await interruptedBatch(t);
	assert.equal(confirmations(h).length, 1);
	assert.deepEqual(h.view().read(), []);
	t.mock.timers.tick(1_000);
	assert.equal(h.notices.length, 0, "no delayed idle wake");
	const projected = h.context();
	assert.equal(projected.length, 1);
	assert.match(String(projected[0].content), /early answer/);
	h.finish("stop");
	h.emit("agent_settled", { aborted: false });
	assert.deepEqual(h.context(), []);
	assert.equal(h.notices.length, 0);
	h.dispose();
	const restored = setup(t, "tui", undefined, h.manager);
	assert.deepEqual(restored.view().read(), []);
	assert.deepEqual(restored.context(), []);
	assert.equal(restored.notices.length, 0);
});

test("Ask: an early partial answer joins the remaining card after sibling abort and restore", async t => {
	const { h, second } = await interruptedBatch(t, true);
	assert.equal(confirmations(h).length, 1);
	assert.deepEqual(h.view().read(), [second]);
	h.dispose();
	const restored = setup(t, "tui", undefined, h.manager);
	assert.deepEqual(restored.view().read(), [second]);
	assert.deepEqual(restored.context(), [], "partial answers stay private");
	restored.view().confirm(second.questionId, "later answer");
	assert.equal(restored.notices.length, 1);
	assert.match(String(restored.notices[0].content), /early answer.*later answer/);
});

for (const outcome of ["missing", "error", "replaced", "revoked", "rpc"] as const) {
	test(`Ask: sibling abort cannot authorize an invalid local receipt (${outcome})`, async t => {
		const { h } = await interruptedBatch(t, false, outcome);
		assert.equal(confirmations(h).length, 0);
		assert.deepEqual(h.context(), []);
		h.emit("session_tree");
		assert.deepEqual(h.context(), []);
		assert.equal(h.notices.length, 0);
	});
}
