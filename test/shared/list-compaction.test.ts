import assert from "node:assert/strict";
import test from "node:test";
import list from "../../mpep/list/index.ts";
import { LIST_SNAPSHOT_ENTRY, LIST_SNAPSHOT_MESSAGE } from "../../mpep/list/compaction.ts";
import { createList } from "../../mpep/list/model.ts";
import { LIST_STATE_ENTRY } from "../../mpep/list/store.ts";
import { harness } from "./compaction-fixture.ts";

test("MPEP lifecycle: no retroactive list snapshot, but recover an actual saved one", t => {
	const h = harness(t, list);
	h.manager.appendCompaction("old", null, 800);
	const listState = createList("A", "Plan", "new goal", [{ id: "1", title: "first" }]);
	h.manager.appendCustomEntry(LIST_STATE_ENTRY, listState);
	h.emit("session_start");
	h.emit("session_tree");
	h.project();
	assert.equal(h.queue.length, 0);
	assert.ok(!h.manager.getBranch().some(entry => entry.type === "custom" && entry.customType === LIST_SNAPSHOT_ENTRY));
	const id = h.manager.appendCompaction("new", null, 900);
	h.manager.appendCustomEntry(LIST_SNAPSHOT_ENTRY, {
		schemaVersion: 1, timestamp: 300, compactionId: id, list: listState,
	});
	h.emit("session_start", { reason: "reload" });
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /new goal/);
	h.flush();
	h.manager.appendCompaction("boundary", null, 1000);
	const projected = h.project().filter(message => message.role === "custom" && message.customType === LIST_SNAPSHOT_MESSAGE);
	assert.equal(projected.length, 1);
	assert.equal(h.queue.length, 1);
});
