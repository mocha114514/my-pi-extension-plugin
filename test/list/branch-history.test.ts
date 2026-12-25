import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { LIST_SNAPSHOT_ENTRY } from "../../mpep/list/compaction.ts";
import { appendItems, completeItem, createList, updateItem } from "../../mpep/list/model.ts";
import { LIST_STATE_ENTRY, ListStore } from "../../mpep/list/store.ts";

function session() {
	return SessionManager.inMemory(join(tmpdir(), "mpep-list-branch-history"));
}

function open(manager: SessionManager, changed = () => {}) {
	const store = new ListStore(state => manager.appendCustomEntry(LIST_STATE_ENTRY, state), changed);
	store.restore(manager);
	return store;
}

function plan(id: string) {
	return createList(id, `Plan ${id}`, `Ship ${id}`, [{ id: "1", title: "Deliver" }]);
}

function branchLists(manager: SessionManager) {
	return manager.getBranch().flatMap(entry =>
		entry.type === "custom" && entry.customType === LIST_STATE_ENTRY ? [entry.data] : [],
	);
}

function fork(manager: SessionManager) {
	manager.createBranchedSession(manager.getLeafId()!);
	return open(manager);
}

test("list: a sibling completion follows the replacement through fork, reload and the next creation", () => {
	const manager = session();
	let changes = 0;
	const store = open(manager, () => { changes++; });
	const a = plan("A");
	const done = completeItem(a, "1");
	const b = plan("B");
	store.commit(a);
	const origin = manager.getLeafId()!;
	store.commit(done);
	manager.branch(origin);
	// Compaction records are not checklist history, even with an identical payload.
	const compactionId = manager.appendCompaction("summary", null, 100);
	manager.appendCustomEntry(LIST_SNAPSHOT_ENTRY, { schemaVersion: 1, timestamp: 1, compactionId, list: done });
	assert.equal(store.read(), done);
	const before = changes;
	store.commit(b);
	assert.equal(changes, before + 1);
	assert.deepEqual(branchLists(manager), [a, done, b]);

	const child = fork(manager);
	assert.deepEqual(child.history(), [{ listNumber: 1, title: a.title }]);
	assert.deepEqual(child.read(1), done);
	assert.deepEqual(child.read(2), b);
	assert.throws(() => child.commit(done), /read-only/);
	const finished = completeItem(child.read()!, "1");
	child.commit(finished);
	const reloaded = open(manager);
	const c = plan("C");
	reloaded.commit(c);
	// Replay creates equivalent objects, not identical references.
	assert.deepEqual(branchLists(manager), [a, done, b, finished, c]);
	assert.equal(reloaded.count, 3);
	assert.deepEqual(reloaded.read(2), finished);
	assert.equal(reloaded.read(3), c);
});

function siblingHistory() {
	const manager = session();
	const store = open(manager);
	const a = plan("A");
	const doneA = completeItem(a, "1");
	const b = plan("B");
	store.commit(a);
	const origin = manager.getLeafId()!;
	store.commit(doneA);
	const sibling = plan("Sibling only");
	store.commit(sibling);
	store.commit(completeItem(sibling, "1"));
	store.commit(b);
	manager.branch(origin);
	return { manager, store, a, doneA, b, origin };
}

for (const action of ["update", "append", "complete"] as const) {
	test(`list: first ${action} on an older path repairs only visible history before fork`, t => {
		const { manager, store, a, doneA, b, origin } = siblingHistory();
		const next = action === "update" ? updateItem(b, "1", { title: "Updated" })
			: action === "append" ? appendItems(b, [{ id: "2", title: "Extra" }])
			: completeItem(b, "1");
		store.commit(next);
		assert.deepEqual(branchLists(manager), [a, doneA, next]);
		assert.equal(store.count, 3);
		assert.equal(store.read(3), next);

		// Ordinary transcript appends must not force a full path scan on each edit.
		const scan = t.mock.method(manager, "getBranch");
		manager.appendCustomEntry("unrelated");
		const later = updateItem(next, "1", { description: "More detail" });
		store.commit(later);
		assert.equal(scan.mock.callCount(), 0);
		assert.deepEqual(branchLists(manager), [a, doneA, next, later]);

		// Revisit the same stale ancestor: the first repair is on a sibling now.
		manager.branch(origin);
		const final = updateItem(later, "1", { description: "Final detail" });
		store.commit(final);
		assert.deepEqual(branchLists(manager), [a, doneA, final]);
		const child = fork(manager);
		assert.equal(child.count, 2);
		assert.deepEqual(child.read(1), doneA);
		assert.deepEqual(child.read(2), final);
		assert.deepEqual(open(manager).read(1), doneA);
	});
}

for (const failAt of [1, 2]) {
	test(`list: ordinary write retries after failure at append ${failAt} without duplicate history`, t => {
		const { manager, store, a, doneA, b } = siblingHistory();
		const next = completeItem(b, "1");
		let attempts = 0;
		t.mock.method(manager, "_persist", () => {
			if (++attempts === failAt) throw new Error("synthetic write failure");
		});
		assert.throws(() => store.commit(next), /write failure/);
		assert.equal(store.read(), b);
		assert.equal(store.count, 3);
		assert.deepEqual(branchLists(manager), failAt === 1 ? [a] : [a, doneA]);
		const retry = failAt === 1 ? store : open(manager);
		retry.commit(next);
		assert.equal(attempts, 3);
		assert.equal(retry.count, 3);
		assert.deepEqual(branchLists(manager), [a, doneA, next]);
		assert.deepEqual(fork(manager).read(1), doneA);
	});
}

test("list: the latest native snapshot must match the full final state, not just its ID and revision", () => {
	const manager = session();
	const done = completeItem(plan("A"), "1");
	const original = manager.appendCustomEntry(LIST_STATE_ENTRY, done);
	const stale = { ...done, title: "Other title" };
	const target = manager.appendCustomEntry(LIST_STATE_ENTRY, stale);
	manager.branch(original);
	manager.appendCustomEntry(LIST_STATE_ENTRY, structuredClone(done));
	manager.branch(target);
	const b = plan("B");
	open(manager).commit(b);
	assert.deepEqual(branchLists(manager), [done, stale, done, b]);
	assert.deepEqual(fork(manager).read(1), done);
});

test("list: repeated branch changes repair visible history and carry only the direct predecessor", t => {
	const manager = session();
	const store = open(manager);
	const a = plan("A");
	const doneA = completeItem(a, "1");
	store.commit(a);
	const origin = manager.getLeafId()!;
	store.commit(doneA);
	const unrelated = plan("Sibling only");
	store.commit(unrelated);
	store.commit(completeItem(unrelated, "1"));
	const b = plan("B");
	const doneB = completeItem(b, "1");
	store.commit(b);
	store.commit(doneB);

	manager.branch(origin);
	const c = plan("C");
	const doneC = completeItem(c, "1");

	// A is repaired first. If writing B fails, A is the last log entry but
	// must not become current again or displace B's number on session replay.
	let attempts = 0;
	t.mock.method(manager, "_persist", () => {
		if (++attempts === 2) throw new Error("failed to carry B");
	});
	assert.throws(() => store.commit(c), /failed to carry B/);
	assert.deepEqual(branchLists(manager), [a, doneA]);
	store.restore(manager);
	assert.equal(store.count, 3);
	assert.deepEqual(store.read(), doneB);
	assert.throws(() => store.commit(doneA), /read-only/);
	store.commit(c);
	assert.equal(store.read(4), c);
	const second = manager.getLeafId()!;
	store.commit(doneC);
	manager.branch(second);
	const d = plan("D");
	store.commit(d);
	assert.equal(store.count, 5);
	assert.equal(store.read(2)?.id, unrelated.id);
	assert.deepEqual(branchLists(manager), [a, doneA, doneB, c, doneC, d]);

	const child = fork(manager);
	assert.equal(child.count, 4);
	assert.deepEqual([child.read(1), child.read(2), child.read(3), child.read()], [doneA, doneB, doneC, d]);
	for (const historical of [doneA, doneB, doneC]) {
		assert.throws(() => child.commit(historical), /read-only/);
	}
	child.commit(completeItem(d, "1"));
	child.commit(plan("E"));
	assert.equal(open(manager).read(5)?.id, "E");
});

test("list: a manager reused for another session cannot receive the previous binding's history", () => {
	const manager = session();
	const root = manager.appendCustomEntry("fixture.root");
	const store = open(manager);
	const a = plan("A");
	store.commit(a);
	store.commit(completeItem(a, "1"));
	manager.createBranchedSession(root);
	const b = plan("B");
	assert.throws(() => store.commit(b), /session changed/);
	assert.deepEqual(branchLists(manager), []);
	store.restore(manager);
	store.commit(b);
	assert.deepEqual(branchLists(manager), [b]);
	assert.equal(store.count, 1);
});

test("list: rejected creations never append even a missing predecessor", () => {
	const manager = session();
	const store = open(manager);
	const a = plan("A");
	const b = plan("B");
	store.commit(a);
	const origin = manager.getLeafId()!;
	assert.throws(() => store.commit(b), /unfinished/);
	store.commit(completeItem(a, "1"));
	manager.branch(origin);
	const size = manager.getEntries().length;
	assert.throws(() => store.commit({ ...b, schemaVersion: 2, goal: "" }), /goal/);
	assert.throws(() => store.commit({ ...b, items: [] }), /at least one/);
	assert.throws(() => store.commit(completeItem(b, "1")), /revision 1/);
	assert.equal(manager.getEntries().length, size);
	assert.equal(manager.getLeafId(), origin);
	assert.equal(store.count, 1);
});

for (const failAt of [1, 2]) {
	test(`list: rollback at append ${failAt} leaves the original current list and a retryable path`, t => {
		const manager = session();
		let changes = 0;
		const store = open(manager, () => { changes++; });
		const a = plan("A");
		const done = completeItem(a, "1");
		const b = plan("B");
		store.commit(a);
		const origin = manager.getLeafId()!;
		store.commit(done);
		manager.branch(origin);
		const before = changes;
		// Fail inside Pi's real append/rollback boundary, not after the log changed.
		let attempts = 0;
		t.mock.method(manager, "_persist", () => {
			if (++attempts === failAt) throw new Error("synthetic write failure");
		});
		assert.throws(() => store.commit(b), /write failure/);
		assert.equal(changes, before);
		assert.equal(store.read(), done);
		assert.equal(store.count, 1);
		assert.deepEqual(branchLists(manager), failAt === 1 ? [a] : [a, done]);
		const restored = open(manager);
		assert.deepEqual(restored.read(), done);
		assert.deepEqual(restored.history(), []);
		assert.equal(restored.count, 1);

		restored.commit(b);
		assert.equal(attempts, 3);
		assert.deepEqual(branchLists(manager), [a, done, b]);
		const child = fork(manager);
		assert.deepEqual(child.read(1), done);
		assert.deepEqual(child.read(2), b);
		assert.throws(() => child.commit(plan("C")), /unfinished/);
	});
}

test("list: a listener throwing after the new entry was saved cannot allow a second creation", () => {
	const manager = session();
	const a = plan("A");
	const done = completeItem(a, "1");
	const b = plan("B");
	const origin = manager.appendCustomEntry(LIST_STATE_ENTRY, a);
	manager.appendCustomEntry(LIST_STATE_ENTRY, done);
	manager.branch(origin);
	const store = new ListStore(state => {
		manager.appendCustomEntry(LIST_STATE_ENTRY, state);
		if (state === b) throw new Error("synthetic listener failure");
	}, () => {});
	store.restore(manager);
	assert.throws(() => store.commit(b), /listener failure/);
	assert.deepEqual(store.read(), b);
	assert.equal(store.count, 2);
	assert.throws(() => store.commit(plan("C")), /unfinished/);
	assert.deepEqual(branchLists(manager), [a, done, b]);
	assert.deepEqual(open(manager).read(), b);
});
