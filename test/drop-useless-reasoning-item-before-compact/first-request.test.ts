import assert from "node:assert/strict";
import test from "node:test";
import cleanup from "../../mpep/drop-useless-reasoning-item-before-compact/index.ts";
import { collectThinkingOnlyOmissions } from "../../mpep/drop-useless-reasoning-item-before-compact/filter.ts";
import { assistant, harness } from "../shared/compaction-fixture.ts";

for (const compacted of [false, true]) {
	test(`reasoning: first restored request protects replay data and tool pairs (retained=${compacted})`, t => {
		const h = harness(t, cleanup);
		const bare = assistant();
		bare.content.push({ type: "text", text: " \n" });
		const encrypted = assistant();
		encrypted.content = [{
			type: "thinking", thinking: "",
			thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_fixture", encrypted_content: "sealed", summary: [] }),
		}];
		const redacted = assistant();
		redacted.content = [{ type: "thinking", thinking: "", redacted: true }];
		const mixed = assistant();
		mixed.content.push({ type: "text", text: "answer" });
		const call = assistant();
		call.content.push({ type: "toolCall", name: "read", id: "call", arguments: {} });
		const keep = [encrypted, redacted, mixed, assistant("error"), assistant("aborted"), assistant("length"), call];
		const first = h.manager.appendMessage(bare);
		for (const message of keep) h.manager.appendMessage(message);
		h.manager.appendMessage({
			role: "toolResult", toolName: "read", toolCallId: "call", content: [{ type: "text", text: "ok" }],
			isError: false, timestamp: 2,
		});
		h.manager.appendCustomMessageEntry("video-fixture", [], false);
		if (compacted) h.manager.appendCompaction("summary", first, 500);
		h.emit("session_start", { reason: "resume" });
		const original = structuredClone(h.manager.getEntries());
		const projection = h.manager.buildSessionProjection();
		const expected = projection.messages.filter(message => message !== bare);
		assert.equal(expected.length, projection.messages.length - 1);
		assert.deepEqual(h.project(), expected);
		assert.deepEqual(h.project(), expected);
		assert.deepEqual(collectThinkingOnlyOmissions(projection.entries), [
			{ type: "context_edit", targetId: first, replacement: null },
		]);
		const preparation = { messagesToSummarize: [bare, ...keep], turnPrefixMessages: [bare, ...keep] };
		h.emit("session_before_compact", { preparation });
		assert.deepEqual(preparation.messagesToSummarize, keep);
		assert.deepEqual(preparation.turnPrefixMessages, keep);
		assert.deepEqual(h.manager.getEntries(), original);
	});
}
