import assert from "node:assert/strict";
import test from "node:test";
import { appendItems, completeItem, createList, updateItem, type ListState } from "../../mpep/list/model.ts";
import { ListStore } from "../../mpep/list/store.ts";

function plan() {
	return createList("A", "Plan", "Ship both steps", [
		{ id: "2", title: "Deliver", dependsOn: ["1"] },
		{ id: "1", title: "Prepare" },
	]);
}

test("list: validate the whole dependency graph before publishing any part of a change", () => {
	const saved: ListState[] = [];
	const store = new ListStore(state => saved.push(state), () => {});
	const initial = plan();
	store.commit(initial);
	assert.throws(() => store.commit(completeItem(initial, "2")), /blocked/);
	assert.throws(() => store.commit(updateItem(initial, "1", { dependsOn: ["2"] })), /Cyclic/);
	assert.throws(() => store.commit(appendItems(initial, [
		{ id: "3", title: "Valid" },
		{ id: "4", title: "Broken", dependsOn: ["missing"] },
	])), /Missing dependency/);
	assert.equal(store.read(), initial);
	assert.equal(initial.items.length, 2);
	assert.equal(initial.revision, 1);

	const firstDone = completeItem(initial, "1");
	store.commit(firstDone);
	store.commit(completeItem(firstDone, "1"));
	assert.throws(() => store.commit(updateItem(firstDone, "1", { dependsOn: ["2"] })), /incomplete/);
	assert.equal(store.read(), firstDone);
	assert.deepEqual(saved, [initial, firstDone]);
});

test("list: failed persistence cannot publish a revision, allocate a number or redirect later writes", () => {
	let fail = false;
	let changes = 0;
	const store = new ListStore(() => {
		if (fail) throw new Error("synthetic write failure");
	}, () => { changes++; });
	const first = plan();
	store.commit(first);
	const done = completeItem(completeItem(first, "1"), "2");
	const next = createList("B", "Next", "A different goal", [{ id: "1", title: "Start" }]);
	assert.throws(() => store.commit(next), /unfinished/);
	fail = true;
	assert.throws(() => store.commit(done), /write failure/);
	assert.equal(store.read(), first);
	assert.equal(changes, 1);
	fail = false;
	store.commit(done);
	fail = true;
	assert.throws(() => store.commit(next), /write failure/);
	assert.equal(store.count, 1);
	assert.equal(store.read(), done);
	assert.deepEqual(store.history(), []);
	assert.equal(changes, 2);

	fail = false;
	store.commit(next);
	assert.equal(store.read(1), done);
	assert.equal(store.read(), next);
	assert.equal(store.read(2), next);
	assert.throws(() => store.commit(done), /read-only/);
	assert.equal(changes, 3);
});
