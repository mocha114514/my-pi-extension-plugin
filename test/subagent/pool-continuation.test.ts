import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { HANDLED_NOTICE } from "../../mpep/subagent/delivery/outcome.ts";
import { commitDispatch } from "../../mpep/subagent/mailbox/dispatch.ts";
import { isValidMeta, META_FILE, readStoredMeta } from "../../mpep/subagent/mailbox/meta.ts";
import {
	ABORT_FILE, readResult, readTerminalResult, recoverAbortedRun, RESULT_FILE, TERMINAL_FILE, terminalResultMeta,
} from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import type { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";
import { mainSessionKey } from "../../mpep/subagent/storage/paths.ts";

function attach(pool: InstancePool, item: Instance, history?: string): RpcSubprocess {
	let alive = true;
	const client = {
		get alive() { return alive; },
		observeSpawn() {},
		revokeStartup() {},
		hasConfirmedExit() { return !alive; },
		async stopAndConfirm() { alive = false; },
	} as unknown as RpcSubprocess;
	pool.attachClient(item, client, history);
	return client;
}

/** Use real lease and mailbox transactions, but never start a child process. */
function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-pool-continuation-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const key = mainSessionKey(undefined, root, randomUUID());
	const pools: InstancePool[] = [];
	const open = () => {
		const pool = new InstancePool(key);
		pools.push(pool);
		return pool;
	};
	t.after(async () => {
		try {
			for (const pool of pools) {
				pool.retire();
				assert.equal(await pool.reapInBackground(), true);
			}
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	const pool = open();
	const sessionId = randomUUID();
	const dispatchId = randomUUID();
	const item: Instance = {
		meta: {
			id: "worker", agent: "worker", task: "original", cwd: root, sessionId, dispatchId,
			status: "running", createdAt: 1, updatedAt: 1, runStartedAt: 2, unread: false,
		},
		dir: pool.directoryFor("worker"), displayItems: [], usage: emptyUsage(), finalOutput: "",
		delivery: { dispatchId, cancel: new AbortController() },
	};
	pool.add(item);
	const history = path.join(item.dir, `2026-11-24T00-00-00_${sessionId}.jsonl`);
	const header = { type: "session", version: 3, id: sessionId, cwd: root, timestamp: "2026-11-24T00:00:00.000Z" };
	fs.writeFileSync(history, `${JSON.stringify(header)}\n`);
	return { root, pool, open, item, history, client: attach(pool, item) };
}

test("a read result can resume warm without keep; only a successful commit retires the old run", async t => {
	const { pool, item, client, history, root } = fixture(t);
	const output = "  Partial text, verbatim.\n";
	pool.finishDelivery(item, { output, lastError: "interrupted response", outputTruncated: true, runEndedAt: 7 });
	const ref = pool.runs.query(item);
	assert.ok(ref);
	pool.assertPreviewable(item);
	assert.throws(() => pool.trackStartup(item, Promise.resolve()), /Cannot reserve startup/);
	assert.deepEqual(await pool.sweepUndecided(), []);
	pool.markRead(item);
	const previous = item.meta;
	const next = { ...previous, task: "follow-up", status: "running" as const, outputTruncated: undefined, lastError: undefined };
	const verify = pool.runs.require(item, ref);
	const detach = pool.trackStartup(item, Promise.resolve());
	try {
		// A reservation protects the old generation even before the display flag is set.
		assert.throws(() => pool.trackStartup(item, Promise.resolve()), /Cannot reserve startup/);
		assert.deepEqual(await pool.sweepUndecided(), []);
		assert.throws(() => pool.assertWarmResumeSource(item, path.join(root, path.basename(history)), client), /outside the mailbox/);
		pool.assertWarmResumeSource(item, history, client);
		const failure = t.mock.method(pool, "commitDispatchMeta", () => { throw new Error("before publication"); });
		try {
			assert.throws(() => commitDispatch(pool, item, next), /before publication/);
		} finally { failure.mock.restore(); }
		assert.equal(item.meta, previous);
		assert.equal(item.finalOutput, output);
		assert.equal(fs.readFileSync(path.join(item.dir, RESULT_FILE), "utf8"), output);
		assert.equal(readTerminalResult(item.dir, previous)?.outputTruncated, true);
		verify();
		commitDispatch(pool, item, next);
	} finally { detach(); }
	assert.throws(verify, /runRef/);
	assert.notEqual(pool.runs.query(item), ref);
	assert.throws(() => commitDispatch(pool, item, next), /task generation/);
	assert.throws(() => pool.trackStartup(item, Promise.resolve()), /Cannot reserve startup/);
	assert.equal(item.finalOutput, "");
	assert.equal(readResult(item.dir, item.meta), undefined);
	assert.equal(item.meta.readMailbox, undefined);
	assert.deepEqual(await pool.sweepUndecided(), []);
});

test("retired local handling survives checkpoint recovery but identical text on a cold continuation is a report", async t => {
	const { pool, open, item, root, client, history } = fixture(t);
	const running = JSON.stringify(item.meta);
	item.delivery!.promptEndedAt = 9;
	item.delivery!.staged = { client, observed: { output: "", handled: true } };
	pool.retire();
	assert.equal(await pool.reapInBackground(), true);
	assert.equal(readStoredMeta(item.dir)?.meta.handledLocally, true);
	assert.equal(readTerminalResult(item.dir, item.meta)?.handledLocally, true);

	// Reopen the crash prefix where the checkpoint landed before terminal metadata.
	fs.writeFileSync(path.join(item.dir, META_FILE), running);
	const resumed = open();
	resumed.recoverFromDisk();
	const loaded = resumed.get(item.meta.id)!;
	assert.equal(loaded.meta.status, "awaiting_decision");
	assert.equal(loaded.meta.handledLocally, true);
	assert.equal(loaded.meta.runEndedAt, 9);
	assert.equal(loaded.meta.unread, true);
	assert.equal(loaded.finalOutput, HANDLED_NOTICE);
	resumed.markRead(loaded);
	assert.equal(resumed.resumeHistory(loaded, root), history);
	const writer = attach(resumed, loaded, history);
	resumed.assertResumeSource(loaded, history, writer);
	commitDispatch(resumed, loaded, { ...loaded.meta, task: "model turn", status: "running" });
	assert.equal(loaded.meta.handledLocally, undefined);
	assert.equal(readStoredMeta(loaded.dir)?.meta.handledLocally, undefined);
	loaded.delivery = { dispatchId: loaded.meta.dispatchId, cancel: new AbortController() };
	resumed.finishDelivery(loaded, { output: HANDLED_NOTICE });
	assert.equal(loaded.finalOutput, HANDLED_NOTICE);
	assert.equal(loaded.meta.handledLocally, undefined);
	assert.equal(readTerminalResult(loaded.dir, loaded.meta)?.handledLocally, undefined);
	resumed.markRead(loaded);
	resumed.keep(loaded);
	assert.deepEqual(await resumed.sweepUndecided(), []);
});

test("local handling is a true-only marker and an abort intent overrides a late result", t => {
	const { item } = fixture(t);
	const { dir, meta } = item;
	assert.equal(isValidMeta({ ...meta, handledLocally: false }), false);
	const invalid = { version: 1, sessionId: meta.sessionId, dispatchId: meta.dispatchId, handledLocally: "true" };
	fs.writeFileSync(path.join(dir, TERMINAL_FILE), JSON.stringify(invalid));
	assert.throws(() => readTerminalResult(dir, meta), /Invalid terminal result/);
	const late = terminalResultMeta(meta, { output: HANDLED_NOTICE, handledLocally: true });
	fs.writeFileSync(path.join(dir, ABORT_FILE), JSON.stringify(meta));
	recoverAbortedRun(dir, late, true);
	assert.equal(late.handledLocally, undefined);
	assert.equal(late.status, "recovered");
	assert.equal(readResult(dir, late), undefined);
});
