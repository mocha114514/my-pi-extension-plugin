import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { META_FILE, readStoredMeta, type InstanceMeta } from "../../mpep/subagent/mailbox/meta.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";
import { LeaseLostError, type InstanceLease } from "../../mpep/subagent/storage/lease.ts";
import { canonicalId } from "../../mpep/subagent/storage/paths.ts";
import { mailbox } from "./helpers/legacy-mailbox.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";
import { queryRunRef } from "./helpers/run-ref.ts";

const stale = /runRef.*subagent_list/;

/** Use the actual extension and metadata parser. Never elect an OS owner, start a
 * process, acquire a keep reader or let admission reach a storage operation. */
async function fixture(t: TestContext, legacy = false) {
	const { runner } = sandbox(t);
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk", () => []);
	const host = runner();
	await host.emit("session_start");
	const pool = recover.mock.calls.at(-1)!.this as InstancePool;
	const id = "worker-review";
	const dir = pool.directoryFor(id);
	const file = path.join(dir, META_FILE);
	mailbox(dir, id, pool.mainSession);
	const initial = readStoredMeta(dir)!.meta;
	if (!legacy) {
		initial.agent = "worker";
		initial.dispatchId = randomUUID();
	}
	function make(meta: InstanceMeta): Instance {
		return { dir: pool.directoryFor(meta.id), meta, displayItems: [], usage: emptyUsage(), finalOutput: `body for ${meta.id}` };
	}
	const item = make(initial);
	let owned = true;
	const newLease = (expected = dir) => ({
		assertDirectory(location: string) {
			assert.equal(location, expected);
			if (!owned) throw new LeaseLostError("synthetic lease lost");
		},
	} as InstanceLease);
	function install(target: Instance) {
		pool["instances"].set(canonicalId(target.meta.id), target);
		pool["leases"].set(target, newLease(target.dir));
	}
	install(item);
	function save(meta: InstanceMeta = item.meta) { fs.writeFileSync(file, JSON.stringify(meta)); }
	if (!legacy) save();

	const io = pool as unknown as {
		persistMeta(item: Instance, lease: object, meta: InstanceMeta): InstanceMeta;
		dropOwned(item: Instance): Promise<boolean>;
		probeIdentity(): undefined;
		probeLegacy(): never[];
		discoverKey(): undefined;
	};
	t.mock.method(pool, "retire", () => pool["instances"].clear());
	t.mock.method(io, "probeIdentity", () => undefined);
	t.mock.method(io, "probeLegacy", () => []);
	t.mock.method(io, "discoverKey", () => undefined);
	const persist = t.mock.method(io, "persistMeta", (_item: Instance, _lease: object, meta: InstanceMeta) => meta);
	const keep = t.mock.method(pool, "keep", () => "none");
	const drop = t.mock.method(io, "dropOwned", async () => true);
	const abort = t.mock.method(pool, "beginAbort", () => { throw new Error("unexpected abort"); });
	const reserve = t.mock.method(pool, "trackStartup");
	const check = (runRef?: string, instance = id) => host.call("subagent_check", { instance, runRef });
	const query = () => queryRunRef(host, id);
	async function rejectAll(runRef?: string, instance = id) {
		const args = { instance, runRef };
		if (runRef !== undefined) await assert.rejects(check(runRef, instance), stale);
		await assert.rejects(host.call("subagent", { ...args, task: "different task" }), stale);
		await assert.rejects(host.call("subagent_abort", args), stale);
		await assert.rejects(host.call("subagent_send", { ...args, message: "supplement" }), stale);
		for (const decision of ["keep", "drop"]) {
			await assert.rejects(host.call("subagent_decide", { ...args, decision }), stale);
		}
		for (const spy of [persist, keep, drop, abort, reserve]) assert.equal(spy.mock.callCount(), 0);
	}
	return {
		host, pool, item, save, query, check, rejectAll, keep, drop, abort, persist,
		bytes: () => fs.readFileSync(file),
		hold: (value: boolean) => { owned = value; },
		handoff: () => pool["leases"].set(item, newLease()),
		replace(meta: InstanceMeta) {
			const replacement = make(meta);
			fs.mkdirSync(replacement.dir, { recursive: true });
			fs.writeFileSync(path.join(replacement.dir, META_FILE), JSON.stringify(meta));
			install(replacement);
		},
	};
}

test("legacy metadata: no token before a real query; only the confirmed holding can use the preview", async t => {
	const run = await fixture(t, true);
	const original = run.bytes();
	assert.equal(run.item.meta.dispatchId, undefined);
	assert.equal(run.item.meta.runStartedAt, undefined);
	await run.rejectAll();
	await run.rejectAll("local_stale");
	run.hold(false);
	const list = await run.host.call("subagent_list", {});
	assert.equal(list.details.instances[0].runRef, undefined);
	assert.match(list.content[0].text, /worker-review/);
	run.hold(true);
	await run.rejectAll("local_stale");
	const preview = await run.check(undefined, "review");
	const { runRef, instanceId } = preview.details;
	assert.ok(runRef);
	const { data } = JSON.parse(preview.content[0].text);
	assert.equal(data.preview, true);
	assert.equal(data.runRef, runRef);
	assert.equal(await run.query(), runRef);
	await run.host.call("subagent_decide", { instance: instanceId, runRef, decision: "keep" });
	assert.equal(run.keep.mock.callCount(), 1);
	assert.deepEqual(run.bytes(), original);
});

test("legacy loss, handoff, replacement and dispatch all invalidate a prior query", async t => {
	const run = await fixture(t, true);
	const first = await run.query();
	run.hold(false);
	await run.rejectAll(first);
	run.hold(true);
	await run.rejectAll(first);
	const second = await run.query();
	assert.notEqual(second, first);
	run.handoff();
	await run.rejectAll(second);
	const third = await run.query();
	assert.notEqual(third, second);
	run.item.meta.task = "replacement";
	run.save();
	await run.rejectAll(third);
	const fourth = await run.query();
	run.item.meta.dispatchId = randomUUID();
	run.save();
	await run.rejectAll(fourth);
	const stable = await run.query();
	run.handoff();
	assert.equal(await run.query(), stable, "a committed reference is not a lease token");
	run.replace({ ...run.item.meta, sessionId: randomUUID() });
	await run.rejectAll(stable);
});

test("an observed loss revokes a pending legacy drop even if the same lease becomes visible again", async t => {
	const run = await fixture(t, true);
	const runRef = await run.query();
	const pending = run.host.call("subagent_decide", { instance: run.item.meta.id, runRef, decision: "drop" });
	// Admission is synchronous; a list probe observes loss before the drain resumes.
	assert.equal(run.pool["dropping"].has(run.item), true);
	run.hold(false);
	assert.equal(run.pool.runs.query(run.item), undefined);
	run.hold(true);
	await assert.rejects(pending, stale);
	assert.equal(run.drop.mock.callCount(), 0);
	await run.rejectAll(runRef);
	assert.notEqual(await run.query(), runRef);
});

test("reload cannot reconstruct a legacy handle from identical metadata", async t => {
	const first = await fixture(t, true);
	const token = await first.query();
	const next = new InstancePool(first.pool.sessionKey);
	const item = { ...first.item, meta: { ...first.item.meta } };
	next["instances"].set(item.meta.id, item);
	next["leases"].set(item, { assertDirectory() {} } as unknown as InstanceLease);
	assert.throws(() => next.runs.require(item, token), stale);
	const current = next.runs.query(item);
	assert.ok(current && current !== token);
	assert.throws(() => next.runs.require(item, token), stale);
	next.runs.require(item, current)();
});

test("a name is not evidence; even identical task times cannot authorize another dispatch or suffix", async t => {
	const run = await fixture(t);
	const old = await run.query();
	await run.rejectAll();
	run.item.meta.dispatchId = randomUUID();
	run.save();
	await run.rejectAll(old);
	const current = await run.query();
	assert.notEqual(current, old);
	run.item.meta.status = "awaiting_decision";
	run.item.meta.unread = true;
	run.save();
	const preview = await run.check(undefined, "review");
	assert.equal(preview.details.runRef, current);
	assert.equal(run.item.meta.unread, true);
	assert.equal(run.persist.mock.callCount(), 0);
	await run.check(current);
	assert.equal(run.item.meta.unread, false);
	assert.equal(run.persist.mock.callCount(), 1);
	assert.equal(await run.query(), current);
	await run.host.call("subagent_decide", { instance: run.item.meta.id, runRef: current, decision: "drop" });
	assert.equal(run.drop.mock.callCount(), 1, "only the fake storage boundary is reached");
});

test("a vanished full name cannot authorize a unique longer suffix, even with the same dispatch ID", async t => {
	const run = await fixture(t);
	const old = await run.query();
	const id = run.item.meta.id;
	run.pool["instances"].delete(id);
	run.replace({ ...run.item.meta, id: `worker-doc-${id}` });
	const preview = await run.check();
	assert.equal(preview.details.instanceId, `worker-doc-${id}`);
	assert.notEqual(preview.details.runRef, old);
	await run.rejectAll(old);
});

test("a warm probe cannot commit over a later dispatch; startup has its own temporary selector", async t => {
	const run = await fixture(t);
	const { item, pool, host } = run;
	const client = item.client = new RpcSubprocess(".", []);
	client.alive = true;
	const pending = Promise.withResolvers<string>();
	t.mock.method(client, "verifySession", () => pending.promise);
	const prompt = t.mock.method(client, "prompt", async () => { throw new Error("no dispatch"); });
	const source = t.mock.method(pool, "assertWarmResumeSource", () => { throw new Error("unexpected commit"); });
	const runRef = await run.query();
	const instance = item.meta.id;
	const next = host.call("subagent", { instance, runRef, task: "next" });
	const rejected = assert.rejects(next, stale);
	const startup = await run.query();
	assert.notEqual(startup, runRef);
	await assert.rejects(host.call("subagent_abort", { instance, runRef }), stale);
	item.meta.dispatchId = randomUUID();
	run.save();
	pending.resolve("synthetic");
	await rejected;
	assert.equal(prompt.mock.callCount(), 0);
	assert.equal(source.mock.callCount(), 0);
	await assert.rejects(host.call("subagent_abort", { instance, runRef: startup }), stale);
});

test("a late steer receipt cannot be attributed or replayed to a replacement dispatch", async t => {
	const { item, host, save, query } = await fixture(t);
	item.meta.status = "running";
	item.delivery = { dispatchId: item.meta.dispatchId, cancel: new AbortController() };
	save();
	const client = item.client = new RpcSubprocess(".", []);
	client.alive = true;
	const pending = Promise.withResolvers<"queued">();
	const steer = t.mock.method(client, "steerTask", () => pending.promise);
	const request = host.call("subagent_send", { instance: item.meta.id, runRef: await query(), message: "same task" });
	assert.equal(steer.mock.callCount(), 1);
	item.meta.dispatchId = randomUUID();
	save();
	pending.resolve("queued");
	await assert.rejects(request, /Original task receipt: queued.*runRef.*subagent_list/);
	assert.equal(steer.mock.callCount(), 1);
});

test("abort cannot clear queues, force-stop or save a replacement across an asynchronous receipt", async t => {
	const run = await fixture(t);
	const { item, host, pool } = run;
	item.meta.status = "running";
	run.save();
	const client = item.client = new RpcSubprocess(".", []);
	client.alive = true;
	const pending = Promise.withResolvers<void>();
	run.abort.mock.mockImplementation(() => undefined);
	t.mock.method(pool, "abortInFlight", () => true);
	t.mock.method(client, "abort", () => pending.promise);
	const clear = t.mock.method(client, "clearQueue", async () => undefined);
	const stop = t.mock.method(client, "killSync", () => undefined);
	const save = t.mock.method(pool, "saveAbortedRun", () => undefined);
	const abort = host.call("subagent_abort", { instance: item.meta.id, runRef: await run.query() });
	assert.equal(run.abort.mock.callCount(), 1);
	item.meta.dispatchId = randomUUID();
	run.save();
	pending.resolve();
	await assert.rejects(abort, stale);
	for (const spy of [clear, stop, save]) assert.equal(spy.mock.callCount(), 0);
});

test("drop rechecks the admitted task after draining and before the storage boundary", async t => {
	const run = await fixture(t);
	const drop = run.host.call("subagent_decide", {
		instance: run.item.meta.id, runRef: await run.query(), decision: "drop",
	});
	run.item.meta.dispatchId = randomUUID();
	run.save();
	await assert.rejects(drop, stale);
	assert.equal(run.drop.mock.callCount(), 0);
});
