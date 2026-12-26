import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	collectEntriesForBranchSummary,
	convertToLlm,
	prepareBranchEntries,
	serializeConversation,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import list from "../../mpep/list/index.ts";
import { LIST_SNAPSHOT_ENTRY, LIST_SNAPSHOT_MESSAGE } from "../../mpep/list/compaction.ts";
import { completeItem, createList, updateItem } from "../../mpep/list/model.ts";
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

for (const path of ["saved only", "delivered", "no formal list"] as const) {
	test(`list: fork rejects another checklist's compaction snapshot (${path})`, async t => {
		const { h, call } = withTools(t);
		const a = createList("A", "Earlier", "Earlier goal", [{ id: "1", title: "First" }]);
		const b = createList("B", "Current", "Sibling goal", [{ id: "1", title: "Next" }]);
		const root = h.manager.appendCustomEntry("fixture.root");
		const origin = h.manager.appendCustomEntry(LIST_STATE_ENTRY, a);
		h.manager.appendCustomEntry(LIST_STATE_ENTRY, completeItem(a, "1"));
		h.manager.appendCustomEntry(LIST_STATE_ENTRY, b);
		h.emit("session_start");
		h.manager.branch(path === "no formal list" ? root : origin);
		h.emit("session_tree");
		h.manager.appendCompaction("cut", null, 700);
		h.emit("session_compact");
		assert.equal(h.queue.length, 1);
		assert.match(String(h.queue[0].content), /Sibling goal/);
		if (path === "saved only") h.queue.length = 0;
		else h.flush();

		// Pi forks at the selected user's parent, not the session's latest state.
		const user = h.manager.appendMessage({ role: "user", content: "Continue", timestamp: 1 });
		h.manager.createBranchedSession(h.manager.getEntry(user)!.parentId!);
		const archive = structuredClone(h.manager.getEntries());
		assert.ok(archive.some(e => e.type === "custom" && e.customType === LIST_SNAPSHOT_ENTRY));
		for (const reason of ["fork", "reload"]) {
			h.emit("session_start", { reason });
			const current = await call("list_read", {});
			assert.match(JSON.stringify(current.content), path === "no formal list" ? /No checklist/ : /Earlier goal/);
			assert.doesNotMatch(JSON.stringify(current.content), /Sibling goal/);
			assert.equal(h.queue.length, 0);
			assert.ok(!h.project().some(m => m.role === "custom" && m.customType === LIST_SNAPSHOT_MESSAGE));
			h.emit("agent_settled");
			assert.equal(h.queue.length, 0);
			const raw = h.manager.buildSessionProjection().messages;
			const preparation = { messagesToSummarize: raw, turnPrefixMessages: raw };
			h.emit("session_before_compact", { preparation });
			const expected = raw.filter(m => m.role !== "custom" || m.customType !== LIST_SNAPSHOT_MESSAGE);
			assert.deepEqual(preparation.messagesToSummarize, expected);
			assert.deepEqual(preparation.turnPrefixMessages, expected);
			assert.deepEqual(h.manager.getEntries(), archive);
		}
	});
}

for (const scenario of ["ahead, saved only", "ahead, delivered", "older", "equal"] as const) {
	test(`list: fork checks the snapshot revision against the same checklist (${scenario})`, async t => {
		const { h, call } = withTools(t);
		const open = createList("A", "Plan", "Fork goal", [{ id: "1", title: "Work" }]);
		const done = completeItem(open, "1");
		const origin = h.manager.appendCustomEntry(LIST_STATE_ENTRY, open);
		const ahead = scenario.startsWith("ahead");
		if (scenario !== "older") h.manager.appendCustomEntry(LIST_STATE_ENTRY, done);
		h.emit("session_start");
		if (ahead) {
			// The parent session still owns v2, but this path only carries v1 into the fork.
			h.manager.branch(origin);
			h.emit("session_tree");
		}
		h.manager.appendCompaction("cut", null, 700);
		h.emit("session_compact");
		assert.equal(h.queue.length, 1);
		const snapshot = h.queue[0];
		assert.match(String(snapshot.content), scenario === "older" ? /revision: 1/ : /revision: 2/);
		if (scenario === "ahead, saved only") h.queue.length = 0;
		else {
			h.flush();
			assert.ok(h.project().some(m => m.role === "custom" && m.content === snapshot.content));
		}
		if (scenario === "older") await call("list_write", { action: "complete", itemId: "1" });

		const user = h.manager.appendMessage({ role: "user", content: "Continue", timestamp: 1 });
		h.manager.createBranchedSession(h.manager.getEntry(user)!.parentId!);
		const archive = structuredClone(h.manager.getEntries());
		for (const reason of ["fork", "reload"]) {
			h.emit("session_start", { reason });
			const current = await call("list_read", {});
			assert.deepEqual(current.details, {
				listId: open.id, revision: ahead ? 1 : 2, done: ahead ? 0 : 1, total: 1, listNumber: 1, historical: false,
			});
			assert.equal(h.queue.length, 0);
			// A delivered passive message survives in the log. Check what Pi sends, not just the queue.
			const input = convertToLlm(h.project());
			const expected = h.manager.buildSessionProjection().messages.filter(m =>
				!ahead || m.role !== "custom" || m.customType !== LIST_SNAPSHOT_MESSAGE,
			);
			assert.deepEqual(input, convertToLlm(expected));
			h.emit("agent_settled");
			assert.equal(h.queue.length, 0);
			assert.deepEqual(h.manager.getEntries(), archive);
		}
	});
}

test("list: tree summaries drop fork-incompatible snapshots only from the collected range", async t => {
	const { h, call } = withTools(t);
	const { manager } = h;
	const plan = createList("A", "Plan", "Inherited goal", [{ id: "1", title: "Work" }]);
	const origin = manager.appendCustomEntry(LIST_STATE_ENTRY, plan);
	h.emit("session_start");

	function snapshot() {
		manager.appendCompaction("cut", null, 700);
		h.emit("session_compact");
		h.flush();
		return manager.getLeafId()!;
	}

	// Rewind after each write. The parent sees the session-wide updates, but
	// the fork inherits only A v1 and the three delivered snapshot messages.
	const valid = snapshot();
	await call("list_write", { action: "complete", itemId: "1" });
	manager.branch(valid);
	h.emit("session_tree");
	const ahead = snapshot();
	await call("list_write", {
		action: "create", title: "Sibling", goal: "Sibling goal", items: [{ id: "2", title: "Next" }],
	});
	manager.branch(ahead);
	h.emit("session_tree");
	const sibling = snapshot();
	const other = manager.appendCustomMessageEntry("other", "Unrelated note", false);

	// Before the fork both revisions of the now-archived A are legitimate.
	const parent = collectEntriesForBranchSummary(manager, other, origin).entries;
	const before = parent.slice();
	h.emit("session_before_tree", { preparation: { entriesToSummarize: parent, userWantsSummary: true } });
	assert.deepEqual(parent, before);

	manager.createBranchedSession(other);
	h.emit("session_start", { reason: "fork" });

	const archive = structuredClone(manager.getEntries());
	const { entries } = collectEntriesForBranchSummary(manager, other, origin);
	const original = entries.slice();
	const preparation = { entriesToSummarize: entries, userWantsSummary: false };
	h.emit("session_before_tree", { preparation });
	assert.deepEqual(entries, original);

	// Pi keeps using the collected array, not a replacement on preparation.
	preparation.userWantsSummary = true;
	h.emit("session_before_tree", { preparation });
	assert.deepEqual(entries, original.filter(entry => entry.id !== ahead && entry.id !== sibling));
	const input = serializeConversation(convertToLlm(prepareBranchEntries(entries).messages));
	assert.match(input, /Inherited goal/);
	assert.match(input, /Unrelated note/);
	assert.doesNotMatch(input, /Sibling goal|revision: 2/);
	assert.deepEqual(manager.getEntries(), archive);
});

test("list: a foreign message cannot acknowledge a matching snapshot or suppress its retry", t => {
	const h = harness(t, list);
	const a = createList("A", "Plan", "Real goal", [{ id: "1", title: "Work" }]);
	h.manager.appendCustomEntry(LIST_STATE_ENTRY, a);
	h.emit("session_start");
	const id = h.manager.appendCompaction("cut", null, 500);
	h.emit("session_compact");
	assert.equal(h.queue.length, 1);
	h.queue.length = 0; // Simulate lost passive delivery before settlement.
	h.manager.appendCustomMessageEntry(LIST_SNAPSHOT_MESSAGE, "Other goal", false, {
		compactionId: id, listId: "B", revision: a.revision,
	});
	h.emit("agent_settled");
	assert.equal(h.queue.length, 1);
	h.flush();
	h.emit("agent_settled");
	const scan = t.mock.method(h.manager, "getBranch");
	for (let turn = 0; turn < 2; turn++) {
		const visible = h.project().filter(m => m.role === "custom" && m.customType === LIST_SNAPSHOT_MESSAGE);
		assert.equal(visible.length, 1);
		assert.match(JSON.stringify(visible), /Real goal/);
		h.emit("agent_settled");
	}
	assert.equal(scan.mock.callCount(), 0);
	assert.equal(h.queue.length, 0);
});

function withTools(t: TestContext) {
	const tools = new Map<string, ToolDefinition>();
	const h = harness(t, pi => {
		Object.assign(pi, { registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } });
		list(pi);
	});
	const ctx = { sessionManager: h.manager } as unknown as ExtensionToolContext;
	const call = (name: string, params: object) => tools.get(name)!.execute("call", params, undefined, undefined, ctx);
	return { h, tools, call };
}

test("list: a late boundary observation cannot seed a snapshot from a later write", async t => {
	const { h, call } = withTools(t);
	h.emit("session_start");
	h.manager.appendCompaction("boundary", null, 500);
	await call("list_write", {
		action: "create", title: "Plan", goal: "Later goal", items: [{ id: "1", title: "Work" }],
	});
	const before = h.manager.getEntryCount();
	assert.doesNotMatch(JSON.stringify(h.project()), /Later goal/);
	h.emit("agent_settled");
	assert.equal(h.manager.getEntryCount(), before);
	assert.equal(h.queue.length, 0);
});

test("list: keep the original revision but retire its snapshot when the live list changes", async t => {
	const { h, call } = withTools(t);
	const a = createList("A", "Plan", "Original goal", [{ id: "1", title: "Original title" }]);
	h.manager.appendCustomEntry(LIST_STATE_ENTRY, a);
	h.emit("session_start");
	h.manager.appendCompaction("cut", null, 500);
	h.emit("session_compact");
	h.flush();
	h.manager.appendCustomEntry(LIST_STATE_ENTRY, completeItem(updateItem(a, "1", { title: "Updated title" }), "1"));
	h.emit("session_start", { reason: "reload" });
	assert.match(JSON.stringify(h.project()), /Original title/);
	assert.doesNotMatch(JSON.stringify(h.project()), /Updated title/);
	await call("list_write", {
		action: "create", title: "B", goal: "Later goal", items: [{ id: "1", title: "Work" }],
	});
	const before = h.manager.getEntryCount();
	assert.doesNotMatch(JSON.stringify(h.project()), /Original goal|Later goal/);
	h.emit("agent_settled");
	assert.equal(h.manager.getEntryCount(), before);
	assert.equal(h.queue.length, 0);
});

test("list: slim results retain selected text, old progress rendering and the full recovery record", async t => {
	const { h, tools, call } = withTools(t);
	h.emit("session_start");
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
