import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createJiti } from "jiti";
import type { Instance, InstanceMeta } from "../../mpep/subagent/pool.ts";
import type { InstanceLease } from "../../mpep/subagent/storage/lease.ts";

// Share one module cache with the pool so the real runRef and lease checks
// see only the in-memory mailbox. No writer, storage helper or process is started.
const jiti = createJiti(import.meta.url, { fsCache: false, interopDefault: false });
const { InstancePool, emptyUsage } = await jiti.import<typeof import("../../mpep/subagent/pool.ts")>(
	"../../mpep/subagent/pool.ts",
);
const storage = await jiti.import<typeof import("../../mpep/subagent/storage/durability.ts")>(
	"../../mpep/subagent/storage/durability.ts",
);
const { LeaseLostError } = await jiti.import<typeof import("../../mpep/subagent/storage/lease.ts")>(
	"../../mpep/subagent/storage/lease.ts",
);
const mailbox = await jiti.import<typeof import("../../mpep/subagent/mailbox/meta.ts")>("../../mpep/subagent/mailbox/meta.ts");
const io = await jiti.import<typeof import("../../mpep/subagent/mailbox/pool-io.ts")>("../../mpep/subagent/mailbox/pool-io.ts");

function fixture(t: TestContext) {
	const pool = new InstancePool("memory");
	const id = "worker-memory";
	const item: Instance = {
		dir: join("memory", id), displayItems: [], usage: emptyUsage(), finalOutput: "",
		meta: {
			id, agent: "worker", sessionId: randomUUID(), dispatchId: randomUUID(), task: "synthetic",
			status: "running", createdAt: 1, updatedAt: 2, runStartedAt: 2, unread: false,
		},
		client: {} as Instance["client"],
	};
	const delivery: NonNullable<Instance["delivery"]> = {
		dispatchId: item.meta.dispatchId, cancel: new AbortController(),
	};
	item.delivery = delivery;
	let saved = { ...item.meta };
	let unavailable = false;
	let lost = false;
	const lease = {
		assertDirectory(dir: string) {
			assert.equal(dir, item.dir);
			if (lost) throw new LeaseLostError("synthetic replacement");
			if (unavailable) throw Object.assign(new Error("temporarily unreadable"), { code: "EBUSY" });
		},
	} as InstanceLease;
	pool["instances"].set(id, item);
	pool["leases"].set(item, lease);
	pool["stampMeta"] = meta => ({ ...meta });
	t.mock.method(io, "statEntry", () => ({ isDirectory: () => true }));
	t.mock.method(mailbox, "readStoredMeta", () => ({ meta: { ...saved } }));
	const writes = t.mock.method(storage, "publishDurable", (file: string, text: string) => {
		assert.equal(file, join(item.dir, mailbox.META_FILE));
		saved = JSON.parse(text) as InstanceMeta;
	});
	const drop = t.mock.fn(async () => assert.fail("unexpected storage admission"));
	pool["dropOwned"] = drop;
	t.after(() => assert.equal(drop.mock.callCount(), 0));

	const ref = pool.runs.query(item)!;
	const verify = pool.runs.require(item, ref);
	return {
		pool, item, delivery, ref, verify, writes,
		saved: () => saved,
		unavailable(value: boolean) { unavailable = value; },
		loseLease() { lost = true; },
		attempt() {
			return pool.dropExplicitly(id, () => delivery.cancel.abort(), verify);
		},
		end() {
			delivery.promptEndedAt = 42;
			pool.observePromptEnd(item, delivery);
		},
	};
}

test("a failed pre-admission check leaves the original delivery live", async t => {
	const f = fixture(t);
	f.unavailable(true);
	await assert.rejects(f.attempt(), /runRef/);
	f.unavailable(false);
	assert.equal(f.delivery.cancel.signal.aborted, false);
	assert.equal(f.pool["pendingFailedDrops"].has(f.item), false);
	assert.equal(f.writes.mock.callCount(), 0);
	f.pool.runs.require(f.item, f.ref)();
});

for (const timing of ["during drain", "after rejection", "before lease recovery"]) {
	test(`drop revalidation: the interrupted prompt ends ${timing}`, async t => {
		const f = fixture(t);
		const pending = f.attempt();
		assert.ok(f.delivery.cancel.signal.aborted);
		f.unavailable(true);
		if (timing === "during drain") f.end();
		await assert.rejects(pending, /runRef/);
		assert.equal(f.item.meta.status, "running");
		assert.equal(f.writes.mock.callCount(), 0);
		assert.throws(f.verify, /runRef/, "the rejected drop must stay revoked");
		if (timing === "before lease recovery") f.end();
		assert.equal(f.writes.mock.callCount(), 0);
		f.unavailable(false);
		if (timing === "after rejection") {
			f.pool.assertPreviewable(f.item);
			assert.equal(f.item.meta.status, "running", "a lease alone is not a prompt end");
			f.end();
		}
		f.pool.assertPreviewable(f.item);
		assert.equal(f.item.meta.status, "recovered");
		assert.equal(f.item.meta.runEndedAt, 42);
		assert.equal(f.item.meta.resultSuppressed, true);
		assert.equal(f.item.meta.unread, false);
		assert.match(f.item.meta.lastError!, /Could not drop/);
		assert.equal(f.item.finalOutput, "");
		assert.deepEqual(f.saved(), f.item.meta);
		assert.equal(f.pool.hasActiveWork(), false);
		assert.equal(f.pool.runs.query(f.item), f.ref);
		assert.throws(f.verify, /runRef/);
		f.end();
		assert.equal(f.writes.mock.callCount(), 1);
	});
}

test("a proven lease loss cannot be retried as a transient read error", async t => {
	const f = fixture(t);
	const pending = f.attempt();
	f.loseLease();
	await assert.rejects(pending, /runRef/);
	assert.equal(f.pool["pendingFailedDrops"].has(f.item), false);
	f.end();
	assert.equal(f.writes.mock.callCount(), 0);
});

test("an unconfirmed terminal write retries only its own record, never the drop", async t => {
	const f = fixture(t);
	const pending = f.attempt();
	f.unavailable(true);
	await assert.rejects(pending, /runRef/);
	f.unavailable(false);
	f.writes.mock.mockImplementationOnce((_file: string, text: string) => {
		Object.assign(f.saved(), JSON.parse(text));
		throw new Error("publication receipt missing");
	});
	f.end();
	assert.equal(f.item.meta.status, "running");
	assert.equal(f.saved().status, "recovered");
	const visible = { ...f.saved() };
	f.pool.assertPreviewable(f.item);
	assert.deepEqual(f.item.meta, visible);
	assert.equal(f.writes.mock.callCount(), 2);
});

test("a replacement during the drain never inherits the rejected drop", async t => {
	const f = fixture(t);
	const pending = f.attempt();
	const successor = { ...f.item, meta: { ...f.item.meta, dispatchId: randomUUID() }, delivery: undefined };
	f.pool["instances"].set(f.item.meta.id, successor);
	f.pool["leases"].delete(f.item);
	f.pool["leases"].set(successor, {} as InstanceLease);
	await assert.rejects(pending, /runRef/);
	f.end();
	assert.notEqual(f.pool.runs.query(successor), f.ref);
	assert.equal(f.pool["pendingFailedDrops"].has(f.item), false);
	assert.equal(f.writes.mock.callCount(), 0);
});

for (const change of ["lease", "client", "delivery", "dispatch", "task", "published"] as const) {
	test(`drop recovery rejects conflicting evidence: ${change}`, async t => {
		const f = fixture(t);
		const pending = f.attempt();
		f.unavailable(true);
		await assert.rejects(pending, /runRef/);
		f.unavailable(false);
		switch (change) {
			case "lease": f.pool["leases"].set(f.item, { assertDirectory(_dir: string) {} } as InstanceLease); break;
			case "client": f.item.client = {} as Instance["client"]; break;
			case "delivery": f.item.delivery = { ...f.delivery }; break;
			case "dispatch": f.saved().dispatchId = randomUUID(); break;
			case "task": f.saved().task = "another task"; break;
			case "published": f.saved().status = "awaiting_decision"; break;
		}
		const before = { ...f.saved() };
		f.end();
		assert.equal(f.writes.mock.callCount(), 0);
		assert.deepEqual(f.saved(), before);
	});
}

test("an already delivered result survives a failed final drop check", async t => {
	const f = fixture(t);
	f.saved().status = f.item.meta.status = "awaiting_decision";
	f.saved().unread = f.item.meta.unread = true;
	f.item.finalOutput = "delivered";
	const pending = f.attempt();
	f.unavailable(true);
	await assert.rejects(pending, /runRef/);
	f.unavailable(false);
	f.end();
	assert.equal(f.item.meta.status, "awaiting_decision");
	assert.equal(f.item.meta.unread, true);
	assert.equal(f.item.finalOutput, "delivered");
	assert.equal(f.writes.mock.callCount(), 0);
});
