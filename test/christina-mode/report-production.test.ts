import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";
import { closePipe, fixture, holdModel, until, type Fixture } from "./helpers/product-report-host.ts";

async function noHints(f: Fixture) {
	const { peer, worker, inbox } = f;
	const before = f.reports().length;
	const result = "same report 🧪".repeat(12000);
	peer.replies.push({ text: result });
	let lostPublication = false;
	peer.pipe.forward = line => {
		const event = JSON.parse(line);
		// Keep command replies and the original take, but not even the
		// assistant's message frames can help the foreground recover.
		if (event.report?.state === "published") lostPublication = true;
		if (event.report || event.message?.role === "assistant" ||
			["turn_end", "agent_end", "agent_settled"].includes(event.type)) return "";
		return line;
	};
	try { await f.send("only instruction"); }
	finally { peer.pipe.forward = line => line; }
	assert.ok(lostPublication);
	await until(() => f.reports().length === before + 1 && !inbox.registeredIds().length, "automatic receipt without hints: " + f.errors);
	await f.session.waitForIdle();
	assert.equal(worker.getSnapshot().status, "idle");
	assert.equal(worker.getSnapshot().finalOutput, result);
	assert.equal(f.unread().length, before + 1);
	assert.deepEqual(JSON.parse(f.unread()[before].message), f.reports()[before]);
	assert.equal(f.fleet.getOutput("w1", f.reports()[before].outputId!)?.text, result);
	assert.equal(peer.models.length, before + 1);
	assert.equal(f.requests.length, 1);
	assert.deepEqual(f.entries()[0].details, {});
	assert.deepEqual(f.errors, []);
}

async function buffered(f: Fixture) {
	const { publishCompaction, compactionIdentity } = await import("../../mpep/shared/compaction-request.ts");
	const release = publishCompaction(compactionIdentity(f.shared.owner!.context!));
	try {
		await f.send("passive until flushed");
		await until(() => f.reports().length === 1, "passive custom append");
		const [id] = f.inbox.registeredIds();
		const proof = f.inbox.recoveryTarget(id) || undefined;
		assert.equal(proof?.delivery?.entryId, f.entries()[0].id);
		assert.equal(f.manager["flushed"], false);
		assert.equal(fs.existsSync(f.manager.getSessionFile()!), false);
		assert.equal(f.requests.length, 0);
		f.manager.appendMessage({ role: "user", content: "synthetic", timestamp: Date.now() });
		await until(() => !f.inbox.registeredIds().length, "receipt after actual flush");
		assert.equal(f.reports().length, 1);
	} finally { release(); }
}

async function failedAppend(f: Fixture) {
	const { publishCompaction, compactionIdentity } = await import("../../mpep/shared/compaction-request.ts");
	const release = publishCompaction(compactionIdentity(f.shared.owner!.context!));
	const before = f.reports().length;
	let preparations = 0;
	let rolledBack: string | undefined;
	let pointer: string | undefined;
	const restoreReceipt = wrapMethod<object, Parameters<typeof f.inbox.prepareDelivery>, void>(f.inbox, "prepareDelivery", (next, ...args) => {
		if (++preparations === 1) throw new Error("synthetic ticket write failure");
		return next(...args);
	});
	const restoreAppend = wrapMethod<object, [SessionEntry], void>(f.manager, "_persist", (next, entry) => {
		if (entry.type === "custom_message" && entry.customType === "mpep-christina-notice" && preparations === 2) {
			const target = f.inbox.recoveryTarget(f.inbox.registeredIds()[0]);
			if (target) pointer = target.delivery?.entryId;
			rolledBack = entry.id;
			throw new Error("synthetic append rollback");
		}
		return next(entry);
	});
	try {
		await f.send("two interrupted deliveries");
		const event = f.unread().at(-1)!;
		await until(() => !!rolledBack, "attempt after ticket fault");
		assert.equal(pointer, rolledBack);
		assert.equal(f.manager.getEntry(rolledBack!), undefined);
		assert.equal(f.reports().length, before);
		assert.equal(f.inbox.registeredIds().length, 1);
		await until(() => !f.inbox.registeredIds().length, "retry after Pi rollback");
		assert.equal(preparations, 3);
		assert.equal(f.reports().length, before + 1);
		assert.deepEqual(f.reports().at(-1), JSON.parse(event.message));
		assert.equal(f.unread().filter(item => item.id === event.id).length, 1);
		assert.deepEqual(f.errors.splice(0), ["synthetic append rollback"]);
	} finally {
		restoreAppend();
		restoreReceipt();
		release();
	}
}

async function failedProbe(f: Fixture) {
	const before = f.reports().length;
	let finished = false;
	let failed = 0;
	f.peer.pipe.forward = line => {
		const event = JSON.parse(line);
		if (event.type === "agent_settled") {
			finished = true;
			return "";
		}
		if (finished && event.type === "response" && event.command === "get_state") {
			failed++;
			return JSON.stringify({ ...event, success: false, error: "synthetic probe loss" }) + "\n";
		}
		return line;
	};
	try {
		await f.send("independent of state replies");
		await until(() => f.reports().length === before + 1, "sealed receipt without a working probe");
		assert.ok(failed);
		assert.notEqual(f.worker.getSnapshot().status, "idle", "probe failure never proves idle");
	} finally { f.peer.pipe.forward = line => line; }
	await until(() => f.worker.getSnapshot().status === "idle", "normal probe retry");
	await f.session.waitForIdle();
	assert.equal(f.reports().length, before + 1);
}

async function lostQueue(f: Fixture, consume: boolean) {
	const before = f.reports().length;
	const held = holdModel(f.session);
	const run = f.session.prompt("hold supervisor");
	let eventId: string;
	try {
		await held.entered;
		await f.send("during supervisor turn");
		await until(() => f.session.agent.hasQueuedMessages(), "actual steer in Pi's queue");
		const event = f.unread().at(-1)!;
		eventId = event.id;
		const [id] = f.inbox.registeredIds();
		const target = f.inbox.recoveryTarget(id);
		assert.ok(target && target.state === "received" && !target.delivery && target.id === eventId);
		assert.equal(f.reports().length, before);
		if (consume) {
			f.fleet.consumeUnread("w1", [eventId]);
			f.fleet.consumeUnread("w1", [eventId]);
			assert.equal(f.inbox.registeredIds().length, 0);
		} else {
			f.session.clearQueue();
			assert.ok(f.inbox.identity(id), "clearing a queue is not an ACK");
		}
	} finally { held.finish(); }
	await run;
	await until(() => !f.inbox.registeredIds().length, "retry missing steer by original receipt");
	await f.session.waitForIdle();
	assert.equal(f.reports().length, before + (consume ? 0 : 1));
	assert.equal(f.unread().filter(event => event.id === eventId).length, consume ? 0 : 1);
	if (!consume) assert.deepEqual(JSON.parse(f.unread().at(-1)!.message), f.reports().at(-1));
}

async function reload(f: Fixture) {
	const before = f.reports().length;
	await f.send("reload before deferred wake");
	const event = f.unread().at(-1)!;
	assert.equal(f.reports().length, before);
	await f.session.reload();
	assert.ok(f.shared.fleet === f.fleet);
	assert.ok(f.shared.fleet.roster.getWorker("w1") === f.worker);
	assert.ok(f.fleet["reportScope"]?.inbox === f.inbox);
	await until(() => !f.inbox.registeredIds().length, "reload keeps deferred wake");
	await f.session.waitForIdle();
	assert.equal(f.reports().length, before + 1);
	assert.equal(f.unread().at(-1)?.id, event.id);
	assert.deepEqual(f.reports().at(-1), JSON.parse(event.message));
}

async function crash(f: Fixture) {
	const before = f.reports().length;
	const root = f.fleet.store.archiveDirectory;
	f.peer.pipe.forward = line => {
		if (JSON.parse(line).type !== "agent_settled") return line;
		closePipe(f.peer.client, true);
		return "";
	};
	await f.send("crash after publication");
	assert.equal(f.worker.hasLiveProcess(), false);
	await until(() => f.reports().length === before + 1 && !f.inbox.registeredIds().length, "crash recovery");
	await f.session.waitForIdle();
	assert.equal(f.worker.getSnapshot().status, "crashed");
	assert.ok(f.notices().some(notice => notice.eventType === "worker_crashed" && notice.processExited));
	assert.equal(f.fleet.getOutput("w1", f.reports().at(-1)!.outputId!)?.text, "answer-" + f.peer.models.length);
	assert.ok(fs.existsSync(root));
	await f.close();
	assert.equal(fs.existsSync(root), false, "the whole temporary archive retires at quit");
}

async function coldReceipts(t: TestContext, f: Fixture) {
	const { mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const file = f.manager.getSessionFile()!;
	const before = f.reports().length;
	const same = "same report after a cold open";
	f.peer.replies.push({ text: same }, { text: same }, { text: "committed but not yet notified" });
	// An old sealed publication is temporarily unavailable to both live and
	// background collection. The newer task must still publish and notify.
	f.peer.pipe.forward = line => JSON.parse(line).type === "agent_settled" ? "" : line;
	await f.send("late");
	const [old] = f.inbox.registeredIds();
	const path = mailboxFile(f.peer.slot, f.inbox.identity(old)!);
	fs.renameSync(path, path + ".busy");
	f.peer.pipe.forward = line => line;
	const blocked = t.mock.method(f.inbox, "acknowledgeEvent", () => { throw new Error("cut after append"); });
	try {
		await f.send("newer");
		await until(() => f.reports().length === before + 1, "newer task is not blocked");
		await f.session.waitForIdle();
		assert.ok(blocked.mock.callCount());
		assert.equal(f.worker.getSnapshot().finalOutput, same);
		const delivered = f.reports().at(-1)!;
		const proof = f.inbox.recoveryTarget(delivered.outputId!.slice(17));
		assert.ok(proof && proof.delivery?.entryId === f.entries().at(-1)?.id);
		assert.equal(proof.id, f.unread().at(-1)?.id);
		await f.send("receipt before quit");
		const latest = f.fleet.getLatestOutput("w1")!;
		const events = f.unread();
		assert.equal(f.inbox.registeredIds().length, 3);
		assert.equal(f.reports().length, before + 1);
		await f.close();
		fs.renameSync(path + ".busy", path);
		const reopened = await f.open(file);
		assert.notEqual(reopened.manager, f.manager);
		assert.equal(reopened.fleet.key, f.fleet.key);
		assert.equal(reopened.fleet.roster.managers().length, 0);
		await until(() => !reopened.inbox.registeredIds().length, "reopen, confirm and supplement original events");
		await reopened.session.waitForIdle();
		assert.deepEqual(reopened.fleet.getLatestOutput("w1"), latest);
		assert.equal(reopened.unread().length, events.length + 1);
		for (const event of events) assert.ok(reopened.unread().some(item => item.id === event.id));
		const reports = reopened.reports();
		assert.equal(reports.length, before + 3);
		assert.equal(reports.filter(item => item.outputId === delivered.outputId).length, 1);
		assert.equal(reports.filter(item => item.outputId === latest.outputId).length, 1);
		const late = reports.find(item => item.outputId?.endsWith(old));
		assert.ok(late && late.outputId !== delivered.outputId);
		assert.equal(reopened.fleet.getOutput("w1", late.outputId!)?.text, same);
		assert.equal(reopened.fleet.getOutput("w1", delivered.outputId!)?.text, same);
		assert.equal(fs.existsSync(path), false);
		assert.equal(reopened.requests.length, 1, "one recovery batch, no reissue of the committed wake");
		assert.deepEqual(reopened.errors, []);
		await reopened.close();
		const again = await f.open(file);
		assert.deepEqual(again.reports(), reports);
		assert.deepEqual(again.inbox.registeredIds(), []);
		assert.equal(again.requests.length, 0);
		await again.close();
	} finally { blocked.mock.restore(); }
}

for (const bundle of [true, false]) {
	test(bundle ? "production Node bundle / ordinary" : "production Node dist / --no-session", { timeout: 30000 }, async t => {
		const f = await fixture(t, bundle, bundle);
		if (bundle) await t.test("passive receipt waits for the first durable conversation", () => buffered(f));
		await t.test("no terminal frames, no further dispatch", () => noHints(f));
		if (bundle) {
			await t.test("a failed ticket write and Pi append rollback are not delivery", () => failedAppend(f));
			await t.test("cleared steer recovers the original receipt", () => lostQueue(f, false));
			await t.test("consumed steer cannot be revived", () => lostQueue(f, true));
			await t.test("Pi reload while the receipt is awaiting its wake", () => reload(f));
			await t.test("cold reopen: late old seal, committed wake and missing wake", t => coldReceipts(t, f));
		} else {
			await t.test("a failed idle probe is not a report or status verdict", () => failedProbe(f));
			await t.test("worker crash after sync and whole temporary session cleanup", () => crash(f));
		}
		assert.deepEqual(f.errors, []);
		assert.equal(f.start.mock.callCount(), 1);
	});
}
