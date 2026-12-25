import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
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

test("list: slim results retain selected text, old progress rendering and the full recovery record", async t => {
	const tools = new Map<string, ToolDefinition>();
	const h = harness(t, pi => {
		Object.assign(pi, { registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } });
		list(pi);
	});
	h.emit("session_start");
	const ctx = { sessionManager: h.manager } as unknown as ExtensionToolContext;
	const call = (name: string, params: object) => tools.get(name)!.execute("call", params, undefined, undefined, ctx);
	const goal = "Original scope ".repeat(100);
	const description = "Detailed acceptance criteria ".repeat(100);
	await call("list_write", {
		action: "create", title: "Plan", goal,
		items: [{ id: "1", title: "A", description }, { id: "2", title: "B" }],
	});
	const written = await call("list_write", { action: "complete", itemId: "1" });
	const entry = h.manager.getBranch().findLast(e => e.type === "custom" && e.customType === LIST_STATE_ENTRY);
	assert.ok(entry?.type === "custom");
	const state = entry.data as ReturnType<typeof createList>;
	const counters = { listId: state.id, revision: 2, done: 1, total: 2 };
	assert.deepEqual(written.details, counters);
	const overview = await call("list_read", {});
	const selected = await call("list_read", { mode: "items", ids: ["1"] });
	for (const result of [overview, selected]) {
		assert.deepEqual(result.details, { ...counters, listNumber: 1, historical: false });
	}
	assert.ok(JSON.stringify(overview.content).includes(goal));
	assert.ok(!JSON.stringify(overview.content).includes(description));
	assert.ok(JSON.stringify(selected.content).includes(description));
	assert.ok(!JSON.stringify(selected.content).includes(goal));

	const render = tools.get("list_read")!.renderResult!;
	const theme = { fg: (_color: string, value: string) => value } as Parameters<typeof render>[2];
	const collapsed = (details: unknown) => render(
		{ ...overview, details }, { expanded: false, isPartial: false }, theme,
		{ isError: false } as Parameters<typeof render>[3],
	).render(100);
	assert.deepEqual(collapsed(overview.details), collapsed({ list: state }));
	assert.match(collapsed(overview.details).join(""), /1.*2/);

	h.emit("session_start", { reason: "reload" });
	const full = await call("list_read", { mode: "full" });
	h.manager.appendCompaction("boundary", null, 500);
	const snapshot = h.project().find(m => m.role === "custom" && m.customType === LIST_SNAPSHOT_MESSAGE);
	for (const body of [full.content, snapshot]) {
		assert.ok(JSON.stringify(body).includes(goal));
		assert.ok(JSON.stringify(body).includes(description));
	}
});
