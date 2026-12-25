import assert from "node:assert/strict";
import test from "node:test";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAskCard } from "../../mpep/shared/ask.ts";
import { assistant } from "../shared/compaction-fixture.ts";
import { setup } from "./fixture.ts";

function privateEntries(manager: SessionManager) {
	return manager.getBranch().filter(entry => entry.type === "custom" && entry.customType.startsWith("mpep.ask."));
}

test("Ask history: partial answers survive fork and reload in question order, not confirmation order", async t => {
	const h = setup(t);
	await h.ask("First?");
	await h.ask("Second?");
	const [first, second] = h.view().read();
	h.view().confirm(second.questionId, "second answer");
	const { manager } = h;
	assert.equal(h.notices.length, 0);
	assert.equal(privateEntries(manager).length, 1);
	assert.ok(!JSON.stringify(manager.buildSessionProjection().messages).includes("second answer"));
	const forkAt = manager.getLeafId()!;
	h.view().confirm(first.questionId, "not on the fork");
	manager.createBranchedSession(forkAt);
	const size = manager.getEntries().length;
	h.start();
	assert.equal(manager.getEntries().length, size);
	assert.deepEqual(h.view().read(), [first]);
	h.shutdown();
	const restored = setup(t, "tui", undefined, manager);
	assert.equal(manager.getEntries().length, size);
	assert.deepEqual(restored.view().read(), [first]);
	assert.deepEqual(restored.context(), []);
	restored.view().confirm(first.questionId, "first answer");
	assert.equal(restored.notices.length, 1);
	assert.match(String(restored.notices[0].content), /first answer.*second answer/);
	assert.doesNotMatch(String(restored.notices[0].content), /not on the fork/);
	manager.appendCompaction("summary without answers", null, 250);
	restored.shutdown();
	const again = setup(t, "tui", undefined, manager);
	assert.deepEqual(again.view().read(), []);
	assert.deepEqual(again.context(), [], "formal delivery survives a context cut");
	assert.equal(again.notices.length, 0);
});

test("Ask history: confirming an older card while a new result is pending cannot split a batch", async t => {
	const h = setup(t);
	await h.ask("Older?");
	const [first] = h.view().read();
	const result = await h.call("ask", { question: "Arriving?" });
	h.view().confirm(first.questionId, "older answer");
	assert.equal(privateEntries(h.manager).length, 1);
	assert.equal(h.notices.length, 0);
	const receipt = h.manager.appendMessage({
		role: "toolResult", toolName: "ask", toolCallId: "tool-call", timestamp: 3,
		content: [], isError: false, details: JSON.parse(JSON.stringify(result.details)),
	});
	h.emit("turn_end", { toolResultEntryIds: [receipt], context: { pendingMessages: [] } });
	h.emit("session_tree");
	assert.deepEqual(h.context(), []);
	const [second] = h.view().read();
	assert.equal(second.question, "Arriving?");
	h.view().confirm(second.questionId, "later answer");
	assert.equal(h.notices.length, 1);
	assert.match(String(h.notices[0].content), /older answer.*later answer/);
});

for (const phase of ["held", "queued"] as const) {
	test(`Ask history: ${phase} answers belong to a specific confirmation, not the shared question`, async t => {
		const h = setup(t);
		const { manager } = h;
		await h.ask("Shared ancestor?");
		const origin = manager.getLeafId()!;
		const original = h.view();
		const [card] = original.read();
		h.setIdle(false);
		if (phase === "held") h.emit("session_before_tree");
		original.confirm(card.questionId, "branch A");
		const confirmed = manager.getLeafId()!;
		assert.equal(h.notices.length, phase === "held" ? 0 : 1);
		if (phase === "queued") h.emit("session_before_tree");
		manager.branch(origin);
		h.emit("session_tree");
		original.confirm(card.questionId, "stale frame");
		assert.deepEqual(h.view().read(), [card]);
		assert.deepEqual(h.context(), []);
		if (phase === "queued") {
			const message = { ...h.notices[0], role: "custom", timestamp: 2 };
			h.emit("message_start", { message });
			const result = h.emit("message_end", { message }) as { message: typeof message };
			assert.ok(!JSON.stringify(result.message).includes("branch A"));
			assert.deepEqual(h.context([structuredClone(message)]), []);
		}
		h.setIdle(true);
		h.view().confirm(card.questionId, "branch B");
		const b = manager.getLeafId()!;
		const sent = h.notices.length;
		manager.branch(confirmed);
		h.emit("session_tree");
		assert.deepEqual(h.view().read(), []);
		assert.equal(h.notices.length, sent, "navigation cannot wake the agent");
		const projected = h.context();
		assert.equal(projected.length, 1);
		assert.match(String(projected[0].content), /branch A/);
		assert.doesNotMatch(String(projected[0].content), /branch B/);
		manager.branch(b);
		h.emit("session_tree");
		assert.deepEqual(h.context(), []);
		manager.branch(manager.getEntry(origin)!.parentId!);
		h.emit("session_tree");
		assert.deepEqual(h.view().read(), [], "the assistant tool call alone is not a question");
		assert.deepEqual(h.context(), []);
		assert.equal(h.notices.length, sent);
	});
}

test("Ask history: recover a dropped batch only on request and receipt only a retained assistant attempt", async t => {
	const h = setup(t);
	const { manager } = h;
	await h.ask("Where?");
	h.setIdle(false);
	h.view().confirm(h.view().read()[0].questionId, "carry this");
	h.dispose();
	manager.appendCompaction("cut", null, 200);
	const restored = setup(t, "tui", undefined, manager);
	assert.deepEqual(restored.view().read(), []);
	assert.equal(restored.notices.length, 0);
	const readBranch = t.mock.method(manager, "getBranch");
	for (const reason of ["error", "aborted", "length"] as const) {
		assert.equal(restored.context()[0].content, h.notices[0].content);
		const id = restored.finish(reason);
		if (reason === "length") {
			assert.equal(readBranch.mock.callCount(), 0);
			// Pi itself reads the branch once to validate the edit target.
			manager.appendContextEdit(id, null);
		}
		restored.emit("agent_settled", { aborted: reason === "aborted" });
	}
	assert.equal(restored.context().length, 1);
	restored.finish("stop");
	restored.emit("agent_settled", { aborted: true });
	assert.equal(readBranch.mock.callCount(), 1, "ordinary requests must not rescan the branch");
	assert.equal(privateEntries(manager).length, 1);
	assert.equal(restored.context().length, 1);
	restored.finish("stop");
	restored.emit("agent_settled", { aborted: false });
	assert.equal(privateEntries(manager).length, 2);
	assert.deepEqual(restored.context(), []);
	assert.equal(restored.notices.length, 0);
	manager.appendCompaction("cut again", null, 250);
	manager.createBranchedSession(manager.getLeafId()!);
	restored.start();
	assert.deepEqual(restored.context(), []);
	assert.equal(restored.notices.length, 0);
});

test("Ask history: early clicks wait for a real success and never answer rejected results", async t => {
	for (const status of ["ok", "failed", "cancelled", "missing"]) {
		const h = setup(t);
		const controller = new AbortController();
		const result = await h.call("ask", { question: "Early?" }, controller.signal);
		const [card] = h.view().read();
		h.view().confirm(card.questionId, "fast answer");
		if (status === "cancelled") controller.abort();
		const isError = status === "failed" || status === "cancelled";
		h.emit("tool_execution_end", { toolName: "ask", toolCallId: "tool-call", result, isError });
		assert.equal(h.manager.getEntries().length, 0);
		assert.equal(h.notices.length, 0);
		const ids = status === "missing" ? [] : [h.manager.appendMessage({
			role: "toolResult", toolName: "ask", toolCallId: "tool-call", timestamp: 1, isError,
			content: [], details: JSON.parse(JSON.stringify(result.details)),
		})];
		h.emit("turn_end", { toolResultEntryIds: ids, context: { pendingMessages: [] } });
		assert.equal(h.notices.length, status === "ok" ? 1 : 0);
		assert.equal(privateEntries(h.manager).length, status === "ok" ? 1 : 0);
		h.emit("session_tree");
		assert.deepEqual(h.view().read(), []);
	}
});

test("Ask history: a failed confirmation stays actionable; a failed send stays confirmed without another wake", async t => {
	const h = setup(t);
	await h.ask("Ready?");
	const [card] = h.view().read();
	const write = t.mock.method(h.manager, "_persist", () => { throw new Error("write refused"); });
	assert.throws(() => h.view().confirm(card.questionId, "retry"), /write refused/);
	assert.deepEqual(h.view().read(), [card]);
	assert.equal(h.notices.length, 0);
	assert.equal(privateEntries(h.manager).length, 0);
	write.mock.restore();
	const send = t.mock.method(h.pi, "sendMessage", () => { throw new Error("transport rejected"); });
	h.view().confirm(card.questionId, "accepted");
	assert.deepEqual(h.view().read(), []);
	assert.equal(privateEntries(h.manager).length, 1);
	h.start();
	assert.match(String(h.context()[0].content), /accepted/);
	assert.equal(send.mock.callCount(), 1);
});

test("Ask history: a nested source requires both the live local result and successful persisted parent/child", async t => {
	// The stock model-only exposure stays unchanged. Simulate a host that
	// supplies nested execution events; Pi still owns the parent result log.
	for (const outcome of ["ok", "cancelled", "unfinished", "parent error", "RPC", "no event"]) {
		const h = setup(t);
		const id = "script/1";
		const result = await h.call("ask", { question: "Nested?" }, undefined, id);
		const [card] = h.view().read();
		if (outcome !== "no event") h.emit("tool_execution_end", {
			toolName: "ask", toolCallId: id, parentToolCallId: "script", isError: false,
			result: outcome === "RPC" ? { details: { card, channel: "other" } } : result,
		});
		const parent = h.manager.appendMessage({
			role: "toolResult", toolName: "codemode", toolCallId: "script", timestamp: 1,
			content: [], isError: outcome === "parent error",
			details: { calls: [{ id, name: "ask", status: outcome === "cancelled" ? "cancelled" : "ok" }] },
			nestedCalls: {
				complete: false,
				calls: [{ id, name: "ask", status: outcome === "unfinished" ? "unfinished" : "ok" }],
			},
		});
		h.emit("turn_end", { toolResultEntryIds: [parent], context: { pendingMessages: [] } });
		const proof = h.manager.getLeafId()!;
		h.emit("session_tree");
		assert.equal(privateEntries(h.manager).length, outcome === "ok" ? 1 : 0);
		assert.deepEqual(h.view().read(), outcome === "ok" ? [card] : []);
		h.manager.branch(parent);
		h.emit("session_tree");
		assert.deepEqual(h.view().read(), [], "no reconstruction from nestedCalls alone");
		if (outcome === "ok") {
			h.manager.createBranchedSession(proof);
			h.start();
			assert.deepEqual(h.view().read(), [card]);
			h.view().confirm(card.questionId, "nested answer");
			assert.equal(h.notices.length, 1);
		}
	}
});

test("Ask history: legacy local evidence survives, but RPC cards, malformed data and child routes do not", t => {
	const { manager } = setup(t, "rpc");
	const card = createAskCard("Legacy?");
	const pending = createAskCard("Still pending?");
	manager.appendMessage(assistant("toolUse"));
	for (const details of [{ card }, { card: pending }, { card: createAskCard("RPC?"), channel: "child" }, { card: {} }]) {
		manager.appendMessage({
			role: "toolResult", toolName: "ask", toolCallId: "reused", timestamp: 1,
			content: [], isError: false, details: JSON.parse(JSON.stringify(details)),
		});
	}
	manager.appendCustomMessageEntry("mpep-ask-answers", "legacy", false, {
		source: "user", answers: [{ questionId: card.questionId, question: card.question, answer: "yes" }],
	});
	manager.appendCustomMessageEntry("mpep-ask-child", "old worker", false, { ...card, taskId: "gone", source: "worker" });
	const size = manager.getEntries().length;
	const h = setup(t, "tui", undefined, manager);
	assert.deepEqual(h.view().read(), [pending]);
	assert.deepEqual(h.context(), []);
	assert.equal(manager.getEntries().length, size);
	assert.equal(h.notices.length, 0);
	return assert.rejects(h.reply(card.questionId, "never"), /No pending/);
});

const SOURCE = "mpep.ask.local-projection-source.v1";

async function projectBatch(t: Parameters<typeof setup>[0]) {
	const h = setup(t);
	await h.ask("First?");
	h.setIdle(false);
	h.view().confirm(h.view().read()[0].questionId, "first answer");
	const confirmationId = h.manager.getLeafId()!;
	h.emit("turn_end", { context: { pendingMessages: [] } });
	const messages = h.context();
	assert.deepEqual(messages.map(m => m.content), [h.notices[0].content]);
	return { h, messages, confirmationId };
}

test("Ask history: a private source binds only the first raw reply on the selected path", async t => {
	const { h, messages, confirmationId } = await projectBatch(t);
	const { manager } = h;
	h.emit("context_with_system", { messages });
	const reply = assistant("stop");
	reply.responseId = "provider-reply";
	reply.content = [{ type: "text", text: "private reply body" }];
	const raw = structuredClone(reply);
	h.emit("message_end", { message: reply });
	assert.deepEqual(reply, raw);
	const source = manager.getLeafEntry();
	assert.ok(source?.type === "custom" && source.customType === SOURCE);
	const data = source.data as { confirmations: string[]; fingerprint: string };
	assert.deepEqual(Object.keys(data).sort(), ["confirmations", "fingerprint"]);
	assert.deepEqual(data.confirmations, [confirmationId]);
	assert.match(data.fingerprint, /^[a-f0-9]{64}$/);
	const exact = manager.appendMessage(JSON.parse(JSON.stringify(raw)));
	h.emit("session_tree");
	assert.deepEqual(h.context(), []);

	const outstanding = () => {
		h.emit("session_tree");
		assert.deepEqual(h.context().map(m => m.content), [messages[0].content]);
	};
	manager.branch(source.id);
	outstanding();
	for (const first of [
		{ ...raw, responseId: "another" },
		{ ...raw, timestamp: raw.timestamp + 1 },
		{ ...raw, content: [{ type: "text" as const, text: "replacement" }] },
		{ ...raw, stopReason: "error" as const },
		{ ...raw, stopReason: "aborted" as const },
		{ role: "user" as const, content: "a new request", timestamp: 2 },
	]) {
		manager.branch(source.id);
		manager.appendMessage(first);
		manager.appendMessage(raw); // A later identical success cannot rescue a mismatch.
		outstanding();
	}
	manager.branch(source.id);
	manager.appendCustomMessageEntry("other", "a different custom prompt", false);
	manager.appendMessage(raw);
	outstanding();
	for (const edit of [null, { content: "changed" }]) {
		manager.branch(exact);
		manager.appendContextEdit(exact, edit);
		manager.appendMessage(raw);
		outstanding();
	}
	manager.branch(exact);
	h.emit("session_tree");
	assert.deepEqual(h.context(), [], "an edit on another branch does not revoke this reply");
	await h.ask("Later?");
	h.view().confirm(h.view().read()[0].questionId, "later answer");
	h.emit("session_tree");
	assert.deepEqual(h.context().map(m => m.content), [h.notices[1].content]);
	manager.createBranchedSession(source.id);
	h.start();
	assert.deepEqual(h.context().map(m => m.content), [messages[0].content], "a fork before the reply has no proof");
	assert.equal(h.notices.length, 2);
});

for (const outcome of ["removed", "error", "aborted", "cancelled after stop", "omitted length"] as const) {
	test(`Ask history: an unconsumed projection survives replay (${outcome})`, async t => {
		const { h, messages } = await projectBatch(t);
		h.emit("context_with_system", { messages: outcome === "removed" ? [] : messages });
		const reason = outcome === "aborted" || outcome === "error" ? outcome :
			outcome === "omitted length" ? "length" : "stop";
		const replyId = h.finish(reason);
		if (outcome === "omitted length") h.manager.appendContextEdit(replyId, null);
		h.emit("agent_settled", { aborted: outcome === "aborted" || outcome === "cancelled after stop" });
		const recorded = outcome === "omitted length" || outcome === "cancelled after stop";
		const sources = privateEntries(h.manager).filter(e => e.type === "custom" && e.customType === SOURCE);
		assert.equal(sources.length, recorded ? 1 : 0);
		h.emit("session_tree");
		assert.deepEqual(h.context().map(m => m.content), [messages[0].content]);
		assert.equal(h.notices.length, 1);
	});
}
