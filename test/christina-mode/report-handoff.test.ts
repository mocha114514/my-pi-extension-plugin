import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { workerText } from "../../mpep/christina-mode/protocol.ts";
import type { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import { ChristinaOutputStore } from "../../mpep/christina-mode/storage/output-store.ts";
import { ReportInbox, type FormatReport } from "../../mpep/christina-mode/storage/report-handoff.ts";
import { mailboxFile, publishReport, type TerminalReport } from "../../mpep/christina-mode/storage/report-mailbox.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/storage/unread-events.ts";

// Keep paths, lease changes and time synthetic. Neither the roster startup
// sequence nor a real Pi session, worker, process probe or transport is needed.
function fixture(t: TestContext, ephemeral = false) {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const dir = fs.mkdtempSync(join(tmpdir(), "christina-handoff-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const owner = { mainSessionId: "main", storageKey: ephemeral ? "ephemeral-main-test" : "main-aa112233" };
	const root = join(dir, "cache", "christina", "sessions", owner.storageKey);
	const binding = { workerId: "w1", sessionId: "worker-session", instanceId: randomUUID() };
	const slot = join(root, "workers", binding.workerId);
	const other = join(root, "workers", "w2");
	fs.mkdirSync(slot, { recursive: true });
	fs.mkdirSync(other);
	const file = join(slot, `${binding.sessionId}.jsonl`);
	fs.writeFileSync(file, JSON.stringify({ type: "session", id: binding.sessionId, version: 3 }) + "\n");
	let generation = 0;
	function reopen() {
		const lease = ++generation;
		const roster = {
			archiveDirectory: root,
			assertOpen() { assert.equal(lease, generation, "obsolete lease"); },
			ids: () => ["w1", "w2"],
			nameOf: () => "Synthetic",
		} as unknown as ChristinaRosterStore;
		return {
			roster,
			inbox: new ReportInbox(roster, owner),
			unread: ChristinaUnreadEvents.open(roster),
			outputs: new ChristinaOutputStore(root),
		};
	}
	function append(text: string, stopReason = "stop", role = "assistant") {
		const entryId = randomUUID();
		const message = { role, stopReason, content: [{ type: "text", text }] };
		const line = JSON.stringify({ type: "message", id: entryId, message }) + "\n";
		const offset = fs.statSync(file).size;
		fs.appendFileSync(file, line);
		return { entryId, offset, bytes: Buffer.byteLength(line) };
	}
	return { root, slot, other, owner, binding, file, reopen, append, ...reopen() };
}

function finished(text: string): TerminalReport {
	return { boundary: "settled", kind: "finished", text, completedAt: Date.now(), elapsedSeconds: 1 };
}

const format: FormatReport = (terminal, output) => {
	const common = { summary: "Trusted test summary", elapsedSeconds: terminal.elapsedSeconds, nextActions: [] };
	if (terminal.kind === "failed") {
		return { ...common, eventType: "worker_stopped_with_error", workerError: workerText(terminal.error) };
	}
	if (terminal.kind === "aborted") return { ...common, eventType: "worker_aborted" };
	return {
		...common, eventType: "worker_finished", hasTextOutput: !!output,
		...(output ? { outputId: output.outputId, totalLength: output.totalLength } : {}),
		...(terminal.kind === "length" ? { modelTruncated: true } : {}),
	};
};
const unexpected: FormatReport = () => assert.fail("already received or no authorized report");

/** Cut just before or after a real atomic rename. Using a reopened store on
 * every retry prevents process-local state from masking a missing journal. */
function cut(t: TestContext, target: (name: string) => boolean, after: boolean, run: () => unknown) {
	const rename = fs.renameSync;
	const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (!target(basename(String(to)))) return rename(from, to);
		if (after) rename(from, to);
		throw new Error("synthetic stop");
	});
	syncBuiltinESMExports();
	try { assert.throws(run, /synthetic stop/); }
	finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
}

test("lost pipe and both ends gone: reopen using registrations only, with no notification or queue replay", t => {
	const f = fixture(t);
	const text = "\n完整🧪\u0000\"\u202e\ud800".repeat(30_000);
	const grant = f.inbox.register(f.binding);
	const id = grant.identity;
	const temp = mailboxFile(f.slot, id);
	assert.equal(f.inbox.receive(id, unexpected), undefined);
	assert.throws(() => f.inbox.acknowledge(id), /unreceived/i);
	assert.equal(publishReport(f.slot, grant, id, finished(text)), "inline");
	assert.equal(publishReport(f.slot, grant, id, finished(text)), "inline");
	assert.throws(() => publishReport(f.slot, grant, id, finished("replacement")), /conflicting/i);
	assert.throws(() => f.inbox.cancelUndispatched(id), /published/i);

	const cold = f.reopen();
	assert.throws(() => f.inbox.receive(id, format), /obsolete lease/);
	assert.deepEqual(cold.inbox.registeredIds(), [id.reportId]);
	const recovered = cold.inbox.identity(id.reportId)!;
	assert.deepEqual(recovered, id);
	const event = cold.inbox.receive(recovered, format)!;
	const notice = JSON.parse(event.message);
	assert.equal(notice.name, "Synthetic");
	assert.equal(notice.totalLength, text.length);
	assert.equal(cold.outputs.getOutput("w1", notice.outputId)?.text, text);
	assert.equal(event.message.includes(grant.key), false);
	assert.ok(event.message.length < 1024);
	assert.ok(fs.existsSync(temp));
	assert.throws(() => publishReport(f.slot, grant, id, finished("conflicting")));

	// A lost notification can be retried from the same unread, not a new event.
	const next = f.reopen();
	assert.deepEqual(next.inbox.receive(id, unexpected), event);
	next.inbox.acknowledge(id);
	assert.equal(fs.existsSync(temp), false);
	assert.throws(() => publishReport(f.slot, grant, id, finished(text)));
	assert.deepEqual(next.inbox.registeredIds(), []);
	assert.equal(next.inbox.receive(id, unexpected), undefined);
	assert.deepEqual(next.unread.list("w1"), [event]);
	assert.equal(next.outputs.getOutput("w1", notice.outputId)?.text, text);
});

test("an exact synced Pi entry needs no temporary body; later appends and a torn tail are unrelated", t => {
	const f = fixture(t);
	const text = "原文🚀\n".repeat(40_000);
	const grant = f.inbox.register(f.binding, f.file);
	const entry = f.append(text);
	assert.equal(publishReport(f.slot, grant, grant.identity, finished(text), entry), "reference");
	const source = fs.readFileSync(mailboxFile(f.slot, grant.identity), "utf8");
	assert.ok(source.length < 1024 && !source.includes("原文") && source.includes(entry.entryId));
	f.append("later");
	fs.appendFileSync(f.file, '{"type":');
	const cold = f.reopen();
	const event = cold.inbox.receive(grant.identity, format)!;
	assert.equal(cold.outputs.getOutput("w1", JSON.parse(event.message).outputId)?.text, text);
	assert.ok(fs.existsSync(f.file));
});

for (const change of ["same size edit", "inode", "truncated", "link"] as const) {
	test(`a committed transcript reference fails closed after ${change}`, t => {
		const f = fixture(t);
		const grant = f.inbox.register(f.binding, f.file);
		const entry = f.append("alpha");
		assert.equal(publishReport(f.slot, grant, grant.identity, finished("alpha"), entry), "reference");
		if (change === "same size edit") fs.writeFileSync(f.file, fs.readFileSync(f.file, "utf8").replace("alpha", "other"));
		if (change === "truncated") fs.truncateSync(f.file, entry.offset + entry.bytes - 1);
		if (change === "link") fs.linkSync(f.file, join(f.other, "alias"));
		if (change === "inode") {
			fs.renameSync(f.file, f.file + ".old");
			fs.copyFileSync(f.file + ".old", f.file);
		}
		assert.throws(() => f.inbox.receive(grant.identity, format), /report/i);
		assert.ok(fs.existsSync(mailboxFile(f.slot, grant.identity)));
		assert.deepEqual(f.unread.list("w1"), []);
		assert.equal(f.outputs.getLatestOutput("w1"), undefined);
	});
}

test("an older equal entry, wrong ID, tool narration or inexact range cannot stand in for the current report", t => {
	const f = fixture(t);
	const previous = f.append("same");
	const grants = Array.from({ length: 6 }, () => f.inbox.register(f.binding, f.file));
	const correct = f.append("same");
	const candidates = [previous, { ...correct, entryId: previous.entryId }, f.append("same", "toolUse"),
		{ ...correct, bytes: correct.bytes - 1 }, f.append("same", "stop", "user"), f.append("other")];
	for (const [index, grant] of grants.entries()) {
		assert.equal(publishReport(f.slot, grant, grant.identity, finished("same"), candidates[index]), "inline");
	}
	fs.unlinkSync(f.file);
	for (const grant of grants) assert.ok(f.inbox.receive(grant.identity, format));
	assert.equal(f.unread.list("w1").length, grants.length);
});

test("same text, same clock and same session: follow-up, retry and stale instance use only the issued identity", t => {
	const f = fixture(t);
	const a = f.inbox.register(f.binding);
	const b = f.inbox.register(f.binding);
	const c = f.inbox.register({ ...f.binding, instanceId: randomUUID() });
	const result = finished("identical");
	assert.throws(() => publishReport(f.slot, a, b.identity, result), /another/i);
	assert.throws(() => publishReport(f.slot, a, c.identity, result), /another/i);
	assert.throws(() => publishReport(f.other, a, a.identity, result), /slot/i);
	for (const field of ["mainSessionId", "storageKey", "workerId", "sessionId", "instanceId"] as const) {
		assert.throws(() => f.inbox.receive({ ...a.identity, [field]: field === "workerId" ? "w2" : "different" }, unexpected));
	}
	assert.throws(() => f.inbox.receive({ ...a.identity, reportId: "../w2" }, unexpected));
	assert.throws(() => publishReport(f.slot, { ...a, version: 0 } as unknown as typeof a, a.identity, result));
	publishReport(f.slot, a, a.identity, { ...result, boundary: "followUp" });
	publishReport(f.slot, b, b.identity, result);
	publishReport(f.slot, c, c.identity, result);
	const events = [c, a, b].map(grant => f.inbox.receive(grant.identity, format)!);
	assert.equal(new Set(events.map(e => e.id)).size, 3);
	assert.equal(new Set(events.map(e => JSON.parse(e.message).outputId)).size, 3);
	assert.equal(f.outputs.getLatestOutput("w1")?.outputId, JSON.parse(events[0].message).outputId);
	assert.deepEqual(f.inbox.receive(a.identity, unexpected), events[1]);
	assert.deepEqual(f.unread.list("w2"), []);
});

test("a late original instance keeps its own ID after reopen, even across acknowledgment and clock reversal", t => {
	const f = fixture(t);
	const old = f.inbox.register(f.binding);
	const cold = f.reopen();
	const next = cold.inbox.register({ ...f.binding, instanceId: randomUUID() });
	const text = "same 🧪".repeat(30_000);
	publishReport(f.slot, next, next.identity, { ...finished(text), completedAt: 1 });
	const latest = JSON.parse(cold.inbox.receive(next.identity, format)!.message).outputId;
	cold.inbox.acknowledge(next.identity);
	publishReport(f.slot, old, old.identity, { ...finished(text), completedAt: 10_000 });
	const reopened = f.reopen();
	const prior = JSON.parse(reopened.inbox.receive(old.identity, format)!.message).outputId;
	assert.notEqual(prior, latest);
	assert.equal(reopened.outputs.getLatestOutput("w1")?.outputId, latest);
	assert.equal(reopened.outputs.getOutput("w1", prior)?.text, text);
	assert.equal(reopened.outputs.getOutput("w1", latest)?.text, text);
	assert.equal(reopened.unread.list("w1").length, 2);
});

test("a legacy replacement respects outstanding reservations and cannot be displaced by late recovery", t => {
	const f = fixture(t);
	const a = f.inbox.register(f.binding);
	const b = f.inbox.register(f.binding);
	assert.equal(fs.existsSync(join(f.slot, "outputs")), false);
	const cold = f.reopen();
	const latest = cold.outputs.persist("w1", { text: "legacy replacement", completedAt: 10 }, cold.inbox.reservedThrough("w1"));
	for (const grant of [b, a]) {
		publishReport(f.slot, grant, grant.identity, finished("late"));
		assert.ok(cold.inbox.receive(grant.identity, format));
	}
	assert.deepEqual(cold.outputs.getLatestOutput("w1"), latest);
});

test("a torn, tampered, linked or transplanted mailbox never becomes an output", t => {
	const f = fixture(t);
	const a = f.inbox.register(f.binding);
	const b = f.inbox.register(f.binding);
	const first = mailboxFile(f.slot, a.identity);
	const second = mailboxFile(f.slot, b.identity);
	publishReport(f.slot, a, a.identity, finished("complete"));
	const raw = fs.readFileSync(first);
	for (const bytes of [raw, raw.subarray(0, -1), Buffer.from(raw.toString().replace("complete", "tampered"))]) {
		fs.writeFileSync(second, bytes);
		assert.throws(() => f.inbox.receive(b.identity, format), /seal/);
	}
	fs.linkSync(first, join(f.other, "other"));
	assert.throws(() => f.inbox.receive(a.identity, format), /unsafe/i);
	assert.deepEqual(f.unread.list("w1"), []);
	assert.equal(f.outputs.getLatestOutput("w1"), undefined);
});

test("a redirected slot and a renamed mailbox cannot redirect writes or cleanup", t => {
	const f = fixture(t);
	const grant = f.inbox.register(f.binding);
	const file = mailboxFile(f.slot, grant.identity);
	fs.renameSync(file, file + ".original");
	fs.writeFileSync(file, "unrelated");
	assert.throws(() => publishReport(f.slot, grant, grant.identity, finished("never")), /identity/);
	assert.throws(() => f.inbox.cancelUndispatched(grant.identity), /identity/);
	assert.equal(fs.readFileSync(file, "utf8"), "unrelated");
	fs.renameSync(f.slot, f.slot + "-old");
	fs.symlinkSync(f.other, f.slot, process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => f.inbox.register(f.binding), /unsafe/i);
	assert.throws(() => f.inbox.receive(grant.identity, format), /unsafe/i);
	assert.deepEqual(fs.readdirSync(f.other), []);
});

test("only explicit terminal verdicts publish; failure, abort, empty and length retain their distinct meanings", t => {
	const f = fixture(t);
	const first = f.inbox.register(f.binding);
	for (const boundary of ["message_end", "agent_end", "toolUse", "waiting_answer", "retrying", "compacting"]) {
		assert.throws(() => publishReport(f.slot, first, first.identity, { ...finished("partial"), boundary } as TerminalReport));
	}
	assert.equal(f.inbox.receive(first.identity, unexpected), undefined);
	f.inbox.cancelUndispatched(first.identity);
	assert.throws(() => publishReport(f.slot, first, first.identity, finished("late")));
	const common = { boundary: "settled", completedAt: Date.now(), elapsedSeconds: 4 } as const;
	const results: TerminalReport[] = [
		{ ...common, kind: "failed", error: "\x1b[31mfailure\n" + "x".repeat(900) },
		{ ...common, kind: "aborted" },
		finished(""),
		{ ...common, kind: "length", text: "partial" },
	];
	const notices = results.map(result => {
		const grant = f.inbox.register(f.binding);
		publishReport(f.slot, grant, grant.identity, result);
		return JSON.parse(f.inbox.receive(grant.identity, format)!.message);
	});
	assert.deepEqual(notices.map(item => item.eventType), ["worker_stopped_with_error", "worker_aborted", "worker_finished", "worker_finished"]);
	assert.ok(notices[0].workerError.text.startsWith("failure ") && notices[0].workerError.text.length <= 240);
	assert.equal(notices[2].hasTextOutput, false);
	assert.equal(notices[3].modelTruncated, true);
	assert.equal(f.outputs.getOutput("w1", notices[3].outputId)?.modelTruncated, true);
	assert.equal(fs.readdirSync(join(f.slot, "outputs")).length, 1);
});

for (const phase of ["claim", "output", "journal", "unread", "received"] as const) {
	for (const after of [false, true]) {
		test(`owner stop ${after ? "after" : "before"} ${phase}: reopen without duplicates`, t => {
			const f = fixture(t);
			const grant = f.inbox.register(f.binding);
			const id = grant.identity;
			publishReport(f.slot, grant, id, finished("recover exactly once"));
			let registrations = 0;
			cut(t, name => {
				if (phase === "output") return name.endsWith(".jsonl");
				if (phase === "journal") return name === "christina-unread-pending.json";
				if (phase === "unread") return name === "christina-unread-events.json";
				return name === `.report-${id.reportId}.json` && ++registrations === (phase === "claim" ? 1 : 2);
			}, after, () => f.inbox.receive(id, format));
			assert.ok(fs.existsSync(mailboxFile(f.slot, id)));
			const cold = f.reopen();
			const firstOutput = cold.outputs.getLatestOutput("w1");
			const event = cold.inbox.receive(id, phase === "received" && after ? unexpected : format)!;
			const { outputId } = JSON.parse(event.message);
			assert.ok(outputId.endsWith(id.reportId));
			if (firstOutput) assert.equal(outputId, firstOutput.outputId);
			assert.deepEqual(fs.readdirSync(join(f.slot, "outputs")), [`${outputId}.jsonl`]);
			assert.equal(cold.outputs.getOutput("w1", outputId)?.text, "recover exactly once");
			assert.deepEqual(cold.unread.list("w1"), [event]);
			assert.ok(fs.existsSync(mailboxFile(f.slot, id)));
			cold.unread.consume("w1", [event.id]);
			const last = f.reopen();
			assert.equal(last.inbox.receive(id, unexpected), undefined);
			assert.deepEqual(last.inbox.registeredIds(), []);
			assert.equal(fs.existsSync(mailboxFile(f.slot, id)), false);
			assert.deepEqual(last.unread.list("w1"), []);
		});
	}
}

test("a predecessor can consume before the receive marker; a newer same-text report is not the recovery target", t => {
	const f = fixture(t);
	const a = f.inbox.register(f.binding);
	const b = f.inbox.register(f.binding);
	publishReport(f.slot, a, a.identity, finished("same"));
	let transitions = 0;
	cut(t, name => name.endsWith(a.identity.reportId + ".json") && ++transitions === 2,
		false, () => f.inbox.receive(a.identity, format));
	const [prior] = f.unread.list("w1");
	assert.ok(prior);
	f.unread.consume("w1", [prior.id]);
	publishReport(f.slot, b, b.identity, finished("same"));
	const other = f.inbox.receive(b.identity, format)!;
	const cold = f.reopen();
	assert.equal(cold.inbox.receive(a.identity, format), undefined);
	assert.deepEqual(cold.unread.list("w1"), [other]);
	assert.equal(fs.readdirSync(join(f.slot, "outputs")).length, 2);
	assert.equal(cold.outputs.getLatestOutput("w1")?.outputId, JSON.parse(other.message).outputId);
});

test("durability failure is not a successful send, and recovery never overwrites a conflicting destination", t => {
	const f = fixture(t);
	const grant = f.inbox.register(f.binding);
	const id = grant.identity;
	const failedSync = t.mock.method(fs, "fsyncSync", () => { throw new Error("sync refused"); });
	syncBuiltinESMExports();
	try { assert.throws(() => publishReport(f.slot, grant, id, finished("sealed")), /sync refused/); }
	finally {
		failedSync.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(f.unread.list("w1"), []);
	assert.equal(publishReport(f.slot, grant, id, finished("sealed")), "inline");
	cut(t, name => name.endsWith(".jsonl"), true, () => f.inbox.receive(id, format));
	const first = f.outputs.getLatestOutput("w1")!;
	const file = join(f.slot, "outputs", first.outputId + ".jsonl");
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("sealed", "forged"));
	const cold = f.reopen();
	assert.throws(() => cold.inbox.receive(id, format), /conflicting/i);
	assert.deepEqual(cold.unread.list("w1"), []);
	assert.ok(fs.existsSync(mailboxFile(f.slot, id)));
	assert.equal(cold.outputs.getOutput("w1", first.outputId)?.text, "forged");
});

test("a stale registration, mismatched notice or foreign ephemeral owner cannot claim a task", t => {
	const f = fixture(t, true);
	const grant = f.inbox.register(f.binding);
	const id = grant.identity;
	assert.throws(() => new ReportInbox(f.roster, { ...f.owner, storageKey: "ephemeral-main-other" }), /archive/);
	assert.throws(() => new ReportInbox(f.roster, { ...f.owner, mainSessionId: "other" }).identity(id.reportId), /owner/);
	publishReport(f.slot, grant, id, finished("one"));
	assert.throws(() => f.inbox.receive(id, () => ({
		eventType: "worker_finished", hasTextOutput: true, outputId: "wrong", elapsedSeconds: 1, summary: "wrong", nextActions: [],
	})), /disagrees/);
	assert.deepEqual(f.unread.list("w1"), []);
	const active = f.reopen();
	assert.ok(active.inbox.receive(id, format));
	active.inbox.acknowledge(id);
	assert.deepEqual(active.inbox.registeredIds(), []);
	assert.equal(active.inbox.receive(id, unexpected), undefined);
});

test("a missing unread snapshot is not a consume; confirmation is bound to the original worker and handoff ID", t => {
	const f = fixture(t);
	const first = f.inbox.register(f.binding);
	const second = f.inbox.register(f.binding);
	const publish = (grant: typeof first) => {
		publishReport(f.slot, grant, grant.identity, finished("same"));
		return f.inbox.receive(grant.identity, format)!;
	};
	const a = publish(first);
	const b = publish(second);
	const path = join(f.root, "christina-unread-events.json");
	const cold = f.reopen();
	fs.renameSync(path, path + ".offline");
	try { assert.throws(() => cold.inbox.receive(first.identity, unexpected), /snapshot/); }
	finally { fs.renameSync(path + ".offline", path); }
	cold.inbox.acknowledgeEvent("w2", a.id);
	cold.inbox.acknowledgeEvent("w1", "handoff-" + "0".repeat(64));
	assert.deepEqual(cold.inbox.receive(first.identity, unexpected), a);
	assert.ok(fs.existsSync(mailboxFile(f.slot, first.identity)));
	const next = f.reopen();
	for (let i = 0; i < 2; i++) next.inbox.acknowledgeEvent("w1", a.id);
	assert.equal(next.inbox.identity(first.identity.reportId), undefined);
	assert.equal(fs.existsSync(mailboxFile(f.slot, first.identity)), false);
	assert.ok(fs.existsSync(mailboxFile(f.slot, second.identity)));
	assert.deepEqual(next.inbox.receive(second.identity, unexpected), b);
	assert.deepEqual(next.unread.list("w1"), [a, b]);
	assert.equal(fs.readdirSync(join(f.slot, "outputs")).length, 2);
});

test("a replacement at the mailbox name cannot be deleted even after a confirmed notification", t => {
	const f = fixture(t);
	const grant = f.inbox.register(f.binding);
	const id = grant.identity;
	const file = mailboxFile(f.slot, id);
	publishReport(f.slot, grant, id, finished("one"));
	const event = f.inbox.receive(id, format)!;
	fs.renameSync(file, file + ".original");
	fs.writeFileSync(file, "replacement", { flag: "wx" });
	assert.throws(() => f.inbox.acknowledgeEvent("w1", event.id), /replaced/);
	const cold = f.reopen();
	assert.throws(() => cold.inbox.receive(id, unexpected), /replaced/);
	assert.equal(fs.readFileSync(file, "utf8"), "replacement");
	fs.unlinkSync(file);
	fs.renameSync(file + ".original", file);
	assert.equal(cold.inbox.receive(id, unexpected), undefined);
	assert.deepEqual(cold.inbox.registeredIds(), []);
	assert.deepEqual(cold.unread.list("w1"), [event]);
});

for (const after of [false, true]) {
	test(`crash ${after ? "after" : "before"} temporary body removal retries cleanup without rewriting history`, t => {
		const f = fixture(t);
		const grant = f.inbox.register(f.binding);
		const id = grant.identity;
		const target = mailboxFile(f.slot, id);
		const sibling = f.inbox.register(f.binding);
		publishReport(f.slot, grant, id, finished("previous"));
		publishReport(f.slot, sibling, sibling.identity, finished("next"));
		const event = f.inbox.receive(id, format)!;
		const unlink = fs.unlinkSync;
		const mock = t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
			if (file !== target) return unlink(file);
			if (after) unlink(file);
			throw new Error("cleanup interrupted");
		});
		syncBuiltinESMExports();
		try { assert.throws(() => f.inbox.acknowledgeEvent("w1", event.id), /cleanup interrupted/); }
		finally {
			mock.mock.restore();
			syncBuiltinESMExports();
		}
		const saved = f.unread.list("w1");
		assert.equal(saved.length, 1);
		const cold = f.reopen();
		assert.equal(cold.inbox.receive(id, unexpected), undefined, "already delivered; retry cleanup only");
		assert.equal(cold.inbox.identity(id.reportId), undefined);
		assert.deepEqual(cold.unread.list("w1"), saved);
		assert.equal(fs.existsSync(target), false);
		assert.ok(fs.existsSync(mailboxFile(f.slot, sibling.identity)));
		assert.equal(fs.readdirSync(join(f.slot, "outputs")).length, 1);
	});
}

test("legacy outputs and ordinary unreads remain distinct and require no registration or migration", t => {
	const f = fixture(t);
	const legacy = f.outputs.persist("w1", { text: "same", completedAt: 1000 });
	f.unread.record("w1", "historical event");
	const [old] = f.unread.list("w1");
	assert.deepEqual(f.inbox.registeredIds(), []);
	const grant = f.inbox.register(f.binding);
	const id = grant.identity;
	publishReport(f.slot, grant, id, finished("same"));
	const notice = f.inbox.receive(id, format)!;
	const current = JSON.parse(notice.message);
	assert.notEqual(legacy.outputId, current.outputId);
	assert.equal(f.outputs.getOutput("w1", legacy.outputId)?.text, "same");
	assert.equal(f.outputs.getLatestOutput("w1")?.outputId, current.outputId);
	assert.deepEqual(f.unread.list("w1"), [old, notice]);
	f.inbox.acknowledge(id);
	assert.deepEqual(f.unread.list("w1"), [old, notice]);
});

test("no arbitrary activity, actions or cross-task receipts; a bad registration does not hide its sibling", t => {
	const f = fixture(t);
	const a = f.inbox.register(f.binding);
	const b = f.inbox.register(f.binding);
	for (const extra of [{ pendingAsk: true }, { toolCalls: [{}] }, { nextActions: [{ tool: "never" }] }]) {
		assert.throws(() => publishReport(f.slot, a, a.identity, { ...finished("candidate"), ...extra }), /unexpected/i);
	}
	const forged = { ...a, key: b.key };
	publishReport(f.slot, forged, a.identity, finished("wrong grant"));
	assert.throws(() => f.inbox.receive(a.identity, format), /seal/);
	fs.appendFileSync(join(f.root, `.report-${a.identity.reportId}.json`), "x");
	publishReport(f.slot, b, b.identity, finished("good"));
	const cold = f.reopen();
	assert.equal(cold.inbox.registeredIds().length, 2);
	assert.throws(() => cold.inbox.identity(a.identity.reportId), /damaged/i);
	const event = cold.inbox.receive(b.identity, format)!;
	assert.deepEqual(cold.unread.list("w1"), [event]);
});
