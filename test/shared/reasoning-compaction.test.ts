import assert from "node:assert/strict";
import test from "node:test";
import cleanup from "../../mpep/drop-useless-reasoning-item-before-compact/index.ts";
import { collectThinkingOnlyOmissions } from "../../mpep/drop-useless-reasoning-item-before-compact/filter.ts";
import { assistant, harness } from "./compaction-fixture.ts";

test("MPEP lifecycle: old summary input and boundary cleanup preserve failed, truncated and mixed responses", t => {
	const h = harness(t, cleanup);
	const only = assistant();
	const keep: Array<typeof only> = [assistant("error"), assistant("length"), assistant("aborted"), assistant("toolUse"), {
		...assistant(), content: [...only.content, { type: "text", text: "answer" }],
	}];
	const raw = [only, ...keep];
	const original = structuredClone(raw);
	const preparation = { messagesToSummarize: raw, turnPrefixMessages: raw };
	h.emit("session_before_compact", { preparation });
	assert.deepEqual(preparation.messagesToSummarize, keep);
	assert.deepEqual(preparation.turnPrefixMessages, keep);
	assert.deepEqual(raw, original);
	const ids = raw.map(message => h.manager.appendMessage(message));
	const edits = collectThinkingOnlyOmissions(h.manager.buildSessionProjection().entries);
	assert.deepEqual(edits, [{ type: "context_edit", targetId: ids[0], replacement: null }]);
	h.manager.appendContextEdit(ids[0], null);
	assert.deepEqual(collectThinkingOnlyOmissions(h.manager.buildSessionProjection().entries), []);
	assert.deepEqual(raw, original);
});
