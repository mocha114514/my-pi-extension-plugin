import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { CHILD_NOTICE } from "../../mpep/ask/delivery.ts";
import { ANSWERS } from "../../mpep/ask/history.ts";
import { createAskCard, getAskBridge } from "../../mpep/shared/ask.ts";
import { assistant } from "../shared/compaction-fixture.ts";
import { setup } from "./fixture.ts";

type Host = ReturnType<typeof setup>;
type Messages = ContextEvent["messages"];
const question = "Synthetic route marker?";
const options = ["route-south", "route-north"];
const children = (messages: Messages) => messages.filter(m => m.role === "custom" && m.customType === CHILD_NOTICE);

function request(h: Host, messages = structuredClone(h.manager.buildSessionProjection().messages)) {
	const result = h.emit("context", { messages }) as { messages: Messages } | undefined;
	return result?.messages ?? messages;
}

function enqueue(h: Host) {
	h.setIdle(false);
	const card = createAskCard(question, options);
	const cancel = getAskBridge(h.pi, h.ctx)!.register({
		card, source: "synthetic", taskId: "task-1",
		async deliver() { return assert.fail("history must not reply"); },
	});
	assert.ok(cancel);
	return { card, cancel };
}

function project(h: Host) {
	const item = enqueue(h);
	h.emit("turn_end", { context: { pendingMessages: [] } });
	const messages = request(h);
	assert.equal(children(messages).length, 1);
	return { ...item, messages };
}

function receive(h: Host) {
	const item = project(h);
	h.emit("context_with_system", { messages: item.messages });
	const replyId = h.finish("stop");
	return { ...item, replyId };
}

for (const mode of ["rpc", "tui"] as const) {
	test("Ask: successful cleared child remains at its reply, not a route on reload: " + mode, async t => {
		const h = setup(t, mode);
		const { manager } = h;
		const { card, cancel, replyId } = receive(h);
		h.emit("agent_settled", { aborted: false });
		cancel();
		manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
		const archive = structuredClone(manager.getBranch());
		const check = (host: Host) => {
			const output = request(host);
			assert.equal(children(output).length, 1);
			const notice = output.at(-3);
			assert.ok(notice?.role === "custom" && notice.customType === CHILD_NOTICE);
			assert.deepEqual(notice.details, { source: "synthetic", taskId: "task-1", ...card });
			assert.equal(notice.content, h.notices[0].content);
			assert.equal(output.at(-2)?.role, "assistant");
			assert.deepEqual(host.view()?.read() ?? [], []);
		};
		check(h);
		assert.equal(h.notices.length, 1);
		h.dispose();
		const fresh = setup(t, mode, undefined, manager);
		check(fresh);
		await assert.rejects(fresh.reply(card.questionId, "route-south"), /No pending/);
		assert.deepEqual(fresh.notices, []);
		assert.deepEqual(manager.getBranch(), archive);
		assert.equal(JSON.stringify(archive).split(question).length - 1, 1);
		assert.ok(!archive.some(e => e.type === "custom_message"));

		for (const replacement of [null, { content: "edited" }]) {
			manager.branch(archive.at(-1)!.id);
			manager.appendContextEdit(replyId, replacement);
			fresh.emit("session_tree");
			assert.deepEqual(children(request(fresh)), []);
		}
		manager.branch(archive.at(-1)!.id);
		fresh.emit("session_tree");
		check(fresh);
	});
}

for (const side of ["history", "prefix", "tail"] as const) {
	test("Ask: automatic compaction before child settlement: " + side, t => {
		const h = setup(t, "rpc");
		const { manager } = h;
		const { replyId } = receive(h);
		const source = manager.getEntry(replyId)!.parentId;
		const tail = manager.appendMessage({ role: "user", content: "keep", timestamp: 3 });
		const archive = structuredClone(manager.getBranch());
		const preparation = {
			messagesToSummarize: side === "prefix" ? [] : [assistant()],
			turnPrefixMessages: side === "prefix" ? [assistant()] : [],
			firstKeptEntryId: side === "tail" ? source : tail,
		};
		const event = { preparation, branchEntries: manager.getBranch(), reason: "threshold" };
		h.emit("session_before_compact", event);
		h.emit("session_before_compact", event);
		assert.equal(children(preparation.messagesToSummarize).length, Number(side === "history"));
		assert.equal(children(preparation.turnPrefixMessages).length, Number(side === "prefix"));
		assert.deepEqual(manager.getBranch(), archive);
		manager.appendCompaction("neutral", preparation.firstKeptEntryId, 1000);
		h.emit("session_compact", { reason: "threshold", willRetry: false });
		assert.equal(children(request(h)).length, Number(side === "tail"));
		assert.equal(h.notices.length, 1);
	});
}

test("Ask: formal child history wins even if edited away or outside the retained range", t => {
	const h = setup(t);
	const { manager } = h;
	const { messages } = receive(h);
	const notice = children(messages)[0];
	assert.ok(notice.role === "custom");
	const formal = manager.appendCustomMessageEntry(CHILD_NOTICE, notice.content, false, notice.details);
	h.emit("agent_settled", { aborted: false });
	assert.equal(children(request(h)).length, 1);
	// A formal custom_message already carries both rendered content and details.
	// Check for extra private copies rather than counting text inside that envelope.
	assert.ok(!manager.getBranch().some(entry => entry.type === "custom" && JSON.stringify(entry).includes(question)));
	manager.appendContextEdit(formal, null);
	assert.deepEqual(children(request(h)), []);
	manager.appendCompaction("neutral", null, 1000);
	assert.deepEqual(children(request(h)), []);
});

test("Ask: a copied child receipt cannot cross a branch or authenticate a changed question", t => {
	const h = setup(t, "rpc");
	const { manager } = h;
	const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const { replyId } = receive(h);
	h.emit("agent_settled", { aborted: false });
	const receipt = manager.getLeafEntry();
	assert.ok(receipt?.type === "custom" && receipt.customType === "mpep.ask.child-history.v1");
	manager.branch(root);
	manager.appendMessage(assistant());
	manager.appendCustomEntry(receipt.customType, receipt.data);
	h.emit("session_tree");
	assert.deepEqual(children(request(h)), []);

	manager.branch(replyId);
	const changed = JSON.parse(JSON.stringify(receipt.data).replace(question, "Different question?"));
	manager.appendCustomEntry(receipt.customType, changed);
	h.emit("session_tree");
	assert.deepEqual(children(request(h)), []);
});

test("Ask: child and local projections share the reply without storing another user answer", async t => {
	const h = setup(t);
	await h.ask("Local decision?");
	const { card } = enqueue(h);
	h.view().confirm(h.view().read()[0].questionId, "local-only");
	h.emit("turn_end", { context: { pendingMessages: [] } });
	const messages = request(h);
	h.emit("context_with_system", { messages });
	h.finish("stop");
	h.emit("agent_settled", { aborted: false });
	const output = request(h);
	assert.deepEqual(output.slice(-3).map(m => m.role === "custom" ? m.customType : m.role), [CHILD_NOTICE, ANSWERS, "assistant"]);
	assert.equal(JSON.stringify(h.manager.getBranch()).split("local-only").length - 1, 1);
	assert.equal(JSON.stringify(h.manager.getBranch()).split(card.questionId).length - 1, 1);
});

for (const failure of ["removed", "changed", "cancelled", "error", "omitted length", "different reply"]) {
	test("Ask: no saved child question after " + failure, t => {
		const h = setup(t, "rpc");
		const { messages, cancel } = project(h);
		if (failure === "changed") {
			const [notice] = messages;
			assert.ok(notice.role === "custom");
			messages[0] = { ...notice, content: "replaced while retaining the ticket" };
		}
		h.emit("context_with_system", { messages: failure === "removed" ? [] : messages });
		const id = h.finish(failure === "error" ? "error" : failure === "omitted length" ? "length" : "stop",
			failure === "different reply" ? "toolUse" : undefined);
		if (failure === "omitted length") h.manager.appendContextEdit(id, null);
		h.emit("agent_settled", { aborted: failure === "cancelled" });
		cancel();
		assert.ok(!JSON.stringify(h.manager.getBranch()).includes(question));
		assert.deepEqual(children(request(h)), []);
	});
}
