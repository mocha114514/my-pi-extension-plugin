import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";
import { closePipe, fixture, holdModel, until, type Fixture } from "./helpers/product-report-host.ts";

// A managed RPC root is single-use per installed SDK prototype. Keep the
// second writer for each SDK in a separate process, never reset its guard.
async function unconfirmed(f: Fixture) {
	const restore = wrapMethod<object, [], Promise<boolean>>(f.peer.session, "_handlePostAgentRun", async () => {
		throw new Error("synthetic stop before confirmation");
	});
	try { await f.send("park candidate"); }
	finally { restore(); }
	const [id] = f.inbox.registeredIds();
	const identity = f.inbox.identity(id)!;
	assert.equal(f.inbox.candidate(identity)?.text, "answer-1");
	assert.equal(f.inbox.recoveryTarget(id), null);
	return identity;
}

async function disconnect(f: Fixture) {
	const held = holdModel(f.peer.session);
	const run = f.send("finish after pipe loss");
	try {
		await held.entered;
		closePipe(f.peer.client, false);
		assert.equal(f.worker.hasLiveProcess(), true);
		assert.equal(f.peer.client.hasExited(), false);
		assert.equal(f.unread().length, 0);
	} finally { held.finish(); }
	await run;
	await until(() => f.reports().length === 1, "publication after pipe loss");
	await f.session.waitForIdle();
	assert.ok(f.notices().some(notice => notice.eventType === "worker_crashed" && !notice.processExited));
	assert.equal(f.worker.hasLiveProcess(), true);
	assert.equal(f.worker.getSnapshot().status, "crashed");
	assert.equal(f.unread().length, 1);
	assert.equal(f.fleet.getOutput("w1", f.reports()[0].outputId!)?.text, "answer-2");
	assert.equal(f.peer.models.length, 2);
}

async function foregroundFirst(t: TestContext, f: Fixture) {
	const held = holdModel(f.peer.session);
	const stopping = Promise.withResolvers<void>();
	const drained = Promise.withResolvers<void>();
	const client = f.peer.client;
	const stop = wrapMethod<object, [], Promise<void>>(client, "gracefulStop", async next => {
		stopping.resolve();
		await drained.promise;
		return next();
	});
	t.after(stop);
	const run = f.send("publisher outlives the foreground");
	await held.entered;
	const file = f.manager.getSessionFile()!;
	const close = f.close();
	try {
		await stopping.promise;
		assert.ok(!f.shared.fleet && !f.fleet.reportDelivery);
		held.finish();
		await run;
		assert.ok(f.peer.outputs.some(line => JSON.parse(line).report?.state === "published"));
	} finally { drained.resolve(); }
	await close;
	assert.equal(f.reports().length, 0);
	const next = await f.open(file);
	await until(() => next.reports().length === 1 && !next.inbox.registeredIds().length, "old owner first quit");
	await next.session.waitForIdle();
	assert.equal(next.unread().length, 1);
	assert.equal(next.fleet.getOutput("w1", next.reports()[0].outputId!)?.text, "answer-1");
	assert.equal(next.fleet.roster.managers().length, 0);
	assert.equal(f.peer.models.length, 1);
	assert.deepEqual(next.errors, []);
}

test("dist / original ordinary foreground quits before publication", { timeout: 20000 }, async t => {
	const f = await fixture(t, false, true);
	f.manager.appendMessage({ role: "user", content: "ordinary", timestamp: Date.now() });
	await foregroundFirst(t, f);
	assert.equal(f.start.mock.callCount(), 1);
});

test("bundle / live writer after disconnect; a parked candidate stays pending", { timeout: 20000 }, async t => {
	const f = await fixture(t, true, false);
	const identity = await unconfirmed(f);
	await disconnect(f);
	assert.deepEqual(f.inbox.registeredIds(), [identity.reportId]);
	assert.equal(f.inbox.candidate(identity)?.text, "answer-1");
	assert.equal(f.start.mock.callCount(), 1);
	const archive = f.fleet.store.archiveDirectory;
	await f.close();
	assert.equal(fs.existsSync(archive), false);
});
