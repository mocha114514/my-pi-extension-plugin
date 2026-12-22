import assert from "node:assert/strict";
import test from "node:test";
import list from "../../mpep/list/index.ts";
import { LIST_SNAPSHOT_ENTRY, LIST_SNAPSHOT_MESSAGE } from "../../mpep/list/compaction.ts";
import { createList } from "../../mpep/list/model.ts";
import { LIST_STATE_ENTRY } from "../../mpep/list/store.ts";
import tips from "../../mpep/tips/index.ts";
import { addTip, emptyState } from "../../mpep/tips/model.ts";
import { assistant, harness } from "./compaction-fixture.ts";

const tipsEntry = "mpep.tips.state.v1";

for (const path of ["threshold", "overflow", "boundary"] as const) {
	test(`MPEP lifecycle: ${path} delivers one fresh tips and checklist snapshot before the first request`, t => {
		const h = harness(t, list, tips);
		h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "Keep this reminder"));
		h.manager.appendCustomEntry(LIST_STATE_ENTRY, createList("L", "Plan", "My goal", [{ id: "1", title: "Work" }]));
		h.emit("session_start");
		const id = h.manager.appendCompaction("summary", null, 500);
		if (path !== "boundary") {
			h.emit("session_compact", { compactionEntry: h.manager.getEntry(id), reason: path, willRetry: path === "overflow" });
		}
		const verify = () => {
			const messages = h.project().filter(message => message.role === "custom");
			assert.deepEqual(messages.map(message => message.customType).sort(), [LIST_SNAPSHOT_MESSAGE, "tips-reminder"]);
			assert.match(JSON.stringify(messages), /Keep this reminder/);
			assert.match(JSON.stringify(messages), /My goal/);
		};
		verify();
		verify();
		assert.equal(h.queue.length, 2);
		h.flush();
		verify();
		h.emit("agent_settled");
		assert.equal(h.queue.length, 0);
		assert.deepEqual(h.prompts, []);
	});
}

test("MPEP lifecycle: reload recovers pending edits, retained withdrawals and context edits", t => {
	const h = harness(t, tips);
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "first"));
	h.emit("session_start");
	h.emit("input");
	h.flush();
	const retained = h.manager.getLeafId()!;
	h.manager.appendCompaction("summary", retained, 500);
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.equal(h.queue.length, 0, "the retained reminder already matches");
	h.manager.appendCustomEntry(tipsEntry, emptyState());
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.match(String(h.queue[0].content), /All tips in earlier notices are withdrawn/);
	h.flush();
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "newer"));
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.match(String(h.queue[0].content), /newer/);
	h.flush();
	h.manager.appendContextEdit(h.manager.getLeafId()!, null);
	h.emit("session_tree");
	h.emit("input");
	assert.match(String(h.queue[0].content), /newer/);
});

test("MPEP lifecycle: milestones observe whole tool batches and text turns; idle boundary resets them", t => {
	const h = harness(t, tips);
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "note"));
	h.emit("session_start");
	h.usage.tokens = 26_000;
	h.emit("tool_execution_end");
	assert.equal(h.queue.length, 0);
	h.usage.tokens = 51_000;
	h.emit("turn_end", { message: assistant("toolUse"), outcome: "completed", toolResults: [{}] });
	assert.match(String(h.queue[0].content), /50%/);
	h.usage.tokens = 76_000;
	h.emit("turn_end", { message: assistant("error"), outcome: "error" });
	assert.equal(h.queue.length, 1);
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	assert.equal(h.queue.length, 2);
	assert.match(String(h.queue[1].content), /75%/);
	h.flush();
	h.manager.appendCompaction("handoff", null, 500);
	h.emit("agent_settled");
	h.flush();
	h.usage.tokens = 26_000;
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	assert.match(String(h.queue[0].content), /25%/);
});
