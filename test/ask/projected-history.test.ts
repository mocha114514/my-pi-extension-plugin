import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { ANSWERS } from "../../mpep/ask/history.ts";
import { assistant } from "../shared/compaction-fixture.ts";
import { setup } from "./fixture.ts";

type Host = ReturnType<typeof setup>;
type Messages = ContextEvent["messages"];
const sourceType = "mpep.ask.local-projection-source.v1";
const receiptType = "mpep.ask.local-projection.v1";
const answers = (messages: Messages) => messages.flatMap(message =>
	message.role === "custom" && message.customType === ANSWERS ? [message.content] : [],
);

function request(h: Host, messages = structuredClone(h.manager.buildSessionProjection().messages)) {
	const result = h.emit("context", { messages }) as { messages: Messages } | undefined;
	return result?.messages ?? messages;
}

async function cleared(t: TestContext, verify = true) {
	const h = setup(t);
	const { manager } = h;
	await h.ask("Which region?", ["East", "West"]);
	const original = manager.getLeafId()!;
	await h.ask("Which color?");
	const [region, color] = h.view().read();
	h.setIdle(false);
	h.view().confirm(color.questionId, "violet-choice");
	h.view().confirm(region.questionId, "western-choice");
	const confirmation = manager.getLeafId()!;
	h.emit("turn_end", { context: { pendingMessages: [] } });
	const projected = request(h);
	assert.deepEqual(answers(projected), [h.notices[0].content]);
	if (verify) h.emit("context_with_system", { messages: projected });

	// Pi gives the reply a durable ID only after message_end. The next
	// automatic compaction can run before agent_settled or another context.
	const reply = { ...assistant(), timestamp: 42, content: [{ type: "text" as const, text: "Received both" }] };
	h.emit("message_end", { message: reply });
	const source = manager.getLeafId()!;
	const replyId = manager.appendMessage(reply);
	h.emit("turn_end", { message: reply, messageEntryId: replyId, toolResultEntryIds: [], context: { pendingMessages: [] } });
	return { h, manager, original, confirmation, source, reply, replyId };
}

test("Ask: a cleared local answer stays immediately before its reply across requests and reload", async t => {
	const { h, manager, reply, replyId } = await cleared(t);
	h.emit("agent_settled", { aborted: false });
	manager.appendMessage({ role: "user", content: "Later request", timestamp: 50 });
	const archive = structuredClone(manager.getEntries());
	const once = (host: Host) => {
		const output = request(host);
		assert.deepEqual(answers(output), [h.notices[0].content]);
		assert.deepEqual(output.at(-2), reply);
		assert.deepEqual(answers(output.slice(-3, -2)), [h.notices[0].content]);
		assert.deepEqual(host.view().read(), []);
	};
	once(h);
	once(h);
	assert.equal(h.notices.length, 1);
	h.dispose();
	const reloaded = setup(t, "tui", undefined, manager);
	once(reloaded);
	assert.deepEqual(manager.getEntries(), archive);
	for (const value of ["western-choice", "violet-choice"]) {
		assert.equal(JSON.stringify(archive).split(value).length - 1, 1, "only the original confirmation stores the answer");
	}
	manager.branch(replyId);
	reloaded.emit("session_tree");
	assert.deepEqual(answers(request(reloaded)), [h.notices[0].content], "the branch ends before the receipt");
	assert.deepEqual(reloaded.notices, []);
});

for (const side of ["history", "prefix", "tail"] as const) {
	test("Ask: compaction before the receipt respects the reply range: " + side, async t => {
		const { h, manager, source, reply } = await cleared(t);
		const tail = manager.appendMessage({ role: "user", content: "Retained", timestamp: 50 });
		const archive = structuredClone(manager.getBranch());
		assert.ok(!archive.some(e => e.type === "custom" && e.customType === receiptType));
		const before = manager.buildSessionProjection().messages.slice(0, -2);
		const preparation = {
			// Even an identical copy supplied by another handler in the head
			// cannot pull the actual reply out of the retained tail.
			messagesToSummarize: side === "prefix" ? before : [...before, structuredClone(reply)],
			turnPrefixMessages: side === "prefix" ? [reply] : [],
			firstKeptEntryId: side === "tail" ? source : tail,
		};
		const event = { preparation, branchEntries: manager.getBranch(), reason: "threshold" };
		h.emit("session_before_compact", event);
		h.emit("session_before_compact", event);
		assert.deepEqual(answers(preparation.messagesToSummarize), side === "history" ? [h.notices[0].content] : []);
		assert.deepEqual(answers(preparation.turnPrefixMessages), side === "prefix" ? [h.notices[0].content] : []);
		assert.deepEqual(manager.getBranch(), archive);
		manager.appendCompaction("Neutral checkpoint", preparation.firstKeptEntryId, 1000);
		h.emit("session_compact", { reason: "threshold", willRetry: false });
		assert.deepEqual(answers(request(h)), side === "tail" ? [h.notices[0].content] : []);
		assert.equal(h.notices.length, 1);
	});
}

test("Ask: revoking the closing source prunes just its row; editing the reply invalidates the slot", async t => {
	const { h, manager, original, replyId } = await cleared(t);
	h.emit("agent_settled", { aborted: false });
	const delivered = manager.getLeafId()!;
	manager.appendContextEdit(original, null);
	const surviving = answers(request(h));
	assert.equal(surviving.length, 1);
	assert.match(String(surviving[0]), /violet-choice/);
	assert.doesNotMatch(String(surviving[0]), /western-choice/);
	for (const replacement of [null, { content: "revised" }]) {
		manager.branch(delivered);
		manager.appendContextEdit(replyId, replacement);
		h.emit("session_tree");
		assert.deepEqual(answers(request(h)), []);
	}
	manager.branch(delivered);
	h.emit("session_tree");
	assert.deepEqual(answers(request(h)), [h.notices[0].content]);
});

test("Ask: a formal copy owns its position, including when subsequently hidden", async t => {
	const { h, manager } = await cleared(t);
	const notice = h.notices[0];
	const formal = manager.appendCustomMessageEntry(ANSWERS, notice.content, false, notice.details);
	h.emit("agent_settled", { aborted: false });
	const output = request(h);
	assert.deepEqual(answers(output), [notice.content]);
	assert.deepEqual(answers(output.slice(-1)), [notice.content]);
	manager.appendContextEdit(formal, null);
	assert.deepEqual(answers(request(h)), []);
});

test("Ask: a receipt without a verified request, or a different reply, is not a history slot", async t => {
	const { h, manager, confirmation, replyId } = await cleared(t, false);
	h.emit("agent_settled", { aborted: false });
	assert.ok(manager.getBranch().some(e => e.type === "custom" && e.customType === receiptType));
	assert.deepEqual(answers(request(h)), []);
	manager.branch(confirmation);
	manager.appendCustomEntry(sourceType, { confirmations: [confirmation], fingerprint: "0".repeat(64) });
	const other = manager.appendMessage({ ...assistant(), timestamp: 43 });
	manager.appendCustomEntry(receiptType, { confirmations: [confirmation], assistantId: other });
	h.emit("session_tree");
	assert.notEqual(other, replyId);
	assert.deepEqual(answers(request(h)), []);
});
