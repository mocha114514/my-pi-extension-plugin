import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import { ChristinaOutputStore } from "../../mpep/christina-mode/storage/output-store.ts";
import { ReportInbox, type FormatReport } from "../../mpep/christina-mode/storage/report-handoff.ts";
import {
	collectReport, mailboxFile, publishReport, stageReportCandidate,
	type ReportCandidate, type ReportConfirmation,
} from "../../mpep/christina-mode/storage/report-mailbox.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/storage/unread-events.ts";

const answer: ReportCandidate = { stopReason: "stop", text: "好" };
const decision: ReportConfirmation = { boundary: "settled", kind: "finished", completedAt: 1000, elapsedSeconds: 1 };
const unexpected: FormatReport = () => assert.fail("Evidence alone must not even reach the event formatter");
const format: FormatReport = (terminal, output) => {
	const common = { summary: "Test receipt", elapsedSeconds: terminal.elapsedSeconds, nextActions: [] };
	if (terminal.kind === "aborted") return { ...common, eventType: "worker_aborted" };
	if (terminal.kind === "failed") return { ...common, eventType: "worker_stopped_with_error", workerError: { origin: "worker", text: terminal.error } };
	return {
		...common, eventType: "worker_finished", hasTextOutput: !!output, outputId: output?.outputId,
		...(terminal.kind === "length" ? { modelTruncated: true } : {}),
	};
};

function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(join(tmpdir(), "christina-candidate-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const owner = { mainSessionId: "main", storageKey: "main-00112233" };
	const binding = { workerId: "w1", sessionId: "employee", instanceId: "instance" };
	const archive = join(dir, owner.storageKey);
	const slot = join(archive, "workers", binding.workerId);
	fs.mkdirSync(slot, { recursive: true });
	let lease = 0;
	function reopen() {
		const generation = ++lease;
		const roster = {
			archiveDirectory: archive, ids: () => ["w1"], nameOf: () => "Synthetic",
			assertOpen() { assert.equal(generation, lease, "stale lease"); },
		} as unknown as ChristinaRosterStore;
		return {
			inbox: new ReportInbox(roster, owner), outputs: new ChristinaOutputStore(archive),
			unread: ChristinaUnreadEvents.open(roster),
		};
	}
	const current = reopen();
	function register(transcript?: string) {
		const grant = current.inbox.register(binding, transcript);
		const id = { ...grant.identity };
		return { id, grant, file: mailboxFile(slot, id) };
	}
	return { ...current, binding, slot, register, reopen };
}

for (const response of [
	answer,
	{ stopReason: "length", text: "部分🧪\n\u0000\ud800".repeat(12_000) },
	{ stopReason: "error", text: "partial", errorMessage: "429: not a final verdict" },
	{ stopReason: "aborted", text: "interrupted" },
] as const) {
	test(`producer lost before settlement: ${response.stopReason} reopens as evidence only`, t => {
		const f = fixture(t);
		const { id, grant, file } = f.register();
		const pin = fs.statSync(file, { bigint: true }).ino;
		// Drop every producer-side handle. The new owner knows only its archive.
		stageReportCandidate(f.slot, grant, id, response);
		const cold = f.reopen();
		const [key] = cold.inbox.registeredIds();
		const recovered = cold.inbox.identity(key)!;
		assert.deepEqual(recovered, id);
		assert.throws(() => f.inbox.candidate(id), /stale lease/);
		assert.deepEqual(cold.inbox.candidate(recovered), response);
		assert.equal(cold.inbox.receive(recovered, unexpected), undefined);
		assert.throws(() => cold.inbox.cancelUndispatched(id));
		assert.throws(() => cold.inbox.acknowledge(id));
		assert.deepEqual(cold.unread.list("w1"), []);
		assert.equal(cold.outputs.getLatestOutput("w1"), undefined);
		assert.equal(fs.statSync(file, { bigint: true }).ino, pin);
		assert.ok(!fs.readFileSync(file, "utf8").includes(grant.key));
		assert.deepEqual(fs.readdirSync(f.slot), [`.report-${id.reportId}.pending`]);
	});
}

for (const fastAck of [false, true]) test(`foreground collection during producer sync (immediate ACK: ${fastAck})`, t => {
	const f = fixture(t);
	const { id, grant, file } = f.register();
	const text = "concurrent 🧪".repeat(20_000);
	const handle = stageReportCandidate(f.slot, grant, id, { stopReason: "stop", text });
	const cold = f.reopen();
	const sync = fs.fsyncSync;
	let event: ReturnType<ReportInbox["receive"]>;
	let armed = true;
	const cut = t.mock.method(fs, "fsyncSync", (fd: number) => {
		if (armed) {
			armed = false;
			event = cold.inbox.receive(id, format);
			if (fastAck && event) cold.inbox.acknowledgeEvent("w1", event.id);
		}
		sync(fd);
	});
	syncBuiltinESMExports();
	try { handle.confirm(id, decision); }
	finally { cut.mock.restore(); syncBuiltinESMExports(); }
	assert.ok(event);
	assert.deepEqual(cold.inbox.receive(id, unexpected), fastAck ? undefined : event);
	assert.equal(fs.existsSync(file), !fastAck);
	cold.inbox.acknowledge(id);
	assert.equal(fs.existsSync(file), false);
	assert.equal(cold.outputs.getOutput("w1", JSON.parse(event.message).outputId)?.text, text);
	assert.deepEqual(cold.unread.list("w1"), [event]);
});

test("ordinary unlink during terminal sync is not an acknowledgment", t => {
	const f = fixture(t);
	const { id, grant, file } = f.register();
	const handle = stageReportCandidate(f.slot, grant, id, answer);
	const sync = fs.fsyncSync;
	const cut = t.mock.method(fs, "fsyncSync", (fd: number) => {
		fs.unlinkSync(file);
		sync(fd);
	});
	syncBuiltinESMExports();
	try { assert.throws(() => handle.confirm(id, decision), /unsafe report storage|identity changed/); }
	finally { cut.mock.restore(); syncBuiltinESMExports(); }
	assert.deepEqual(f.inbox.identity(id.reportId), id);
	assert.deepEqual(f.unread.list("w1"), []);
});

test("a separate, replayable verdict reuses one inline body and the existing receipt/cleanup path", t => {
	const f = fixture(t);
	const { id, grant, file } = f.register();
	const text = "same-body-🧪".repeat(16_384);
	const handle = stageReportCandidate(f.slot, grant, id, { ...answer, text });
	const before = fs.readFileSync(file);
	assert.equal(handle.storage, "inline");
	assert.throws(() => publishReport(f.slot, grant, id, { ...decision, kind: "finished", text }));
	assert.throws(() => handle.confirm(id, { ...decision, kind: "length" }));
	assert.throws(() => handle.confirm(id, { ...decision, kind: "failed" }));
	assert.throws(() => handle.confirm(id, { ...decision, kind: "compaction_failed", boundary: "followUp" }));
	assert.throws(() => handle.confirm(id, { ...decision, text: "wrong" } as ReportConfirmation));
	assert.deepEqual(fs.readFileSync(file), before);
	const verdict = { ...decision, boundary: "followUp" as const };
	handle.confirm(id, verdict);
	const after = fs.readFileSync(file);
	assert.ok(after.subarray(0, before.length).equals(before));
	assert.ok(after.length > before.length && after.length - before.length < 256);
	handle.confirm(id, verdict);
	assert.throws(() => handle.confirm(id, decision));
	assert.throws(() => handle.retire(id));
	assert.throws(() => publishReport(f.slot, grant, id, { ...decision, kind: "aborted" }));
	assert.throws(() => stageReportCandidate(f.slot, grant, id, answer));
	assert.deepEqual(fs.readFileSync(file), after);
	assert.equal(f.inbox.candidate(id), undefined);
	assert.deepEqual(collectReport(f.slot, grant)?.terminal, { ...verdict, text });
	const cold = f.reopen();
	const event = cold.inbox.receive(id, format)!;
	assert.equal(cold.outputs.getOutput("w1", JSON.parse(event.message).outputId)?.text, text);
	assert.ok(fs.existsSync(file));
	assert.deepEqual(cold.inbox.receive(id, unexpected), event);
	assert.deepEqual(cold.unread.list("w1"), [event]);
	cold.inbox.acknowledge(id);
	assert.equal(fs.existsSync(file), false);
	assert.deepEqual(cold.inbox.registeredIds(), []);
});

test("same words and clock, distinct attempts and tasks: stale authority cannot publish or erase a successor", t => {
	const f = fixture(t);
	const a = f.register();
	const b = f.register();
	const first = stageReportCandidate(f.slot, a.grant, a.id, answer);
	assert.throws(() => stageReportCandidate(f.slot, a.grant, a.id, answer));
	first.retire(a.id);
	assert.equal(f.inbox.candidate(a.id), undefined);
	assert.equal(f.inbox.receive(a.id, unexpected), undefined);
	const retry = stageReportCandidate(f.slot, a.grant, a.id, answer);
	const next = stageReportCandidate(f.slot, b.grant, b.id, answer);
	assert.throws(() => first.confirm(a.id, decision), /stale/i);
	assert.throws(() => first.retire(a.id), /stale/i);
	assert.throws(() => retry.confirm(b.id, decision));
	assert.throws(() => next.retire(a.id));
	assert.throws(() => f.inbox.candidate({ ...a.id, instanceId: "other" }));
	assert.throws(() => f.inbox.candidate({ ...a.id, mainSessionId: "different" }));
	assert.throws(() => retry.confirm({ ...a.id, sessionId: "new" }, decision));
	assert.deepEqual(f.inbox.candidate(a.id), answer);
	assert.deepEqual(f.inbox.candidate(b.id), answer);
	retry.confirm(a.id, decision);
	next.confirm(b.id, decision);
	assert.notEqual(f.inbox.receive(a.id, format)!.id, f.inbox.receive(b.id, format)!.id);
});

test("retiring a long attempt removes its bytes, without growing a history of retries", t => {
	const f = fixture(t);
	const { grant, id, file } = f.register();
	const previous = stageReportCandidate(f.slot, grant, id, { ...answer, text: "obsolete🚫".repeat(8192) });
	const size = fs.statSync(file).size;
	previous.retire(id);
	assert.ok(!fs.readFileSync(file, "utf8").includes("obsolete"));
	for (let i = 0; i < 3; ++i) {
		const attempt = stageReportCandidate(f.slot, grant, id, { stopReason: "error", text: "", errorMessage: "429" });
		assert.equal(f.inbox.receive(id, unexpected), undefined);
		attempt.retire(id);
	}
	const final = stageReportCandidate(f.slot, grant, id, answer);
	assert.equal(fs.statSync(file).size, size);
	final.confirm(id, decision);
	assert.deepEqual(collectReport(f.slot, grant)?.terminal, { ...decision, text: answer.text });
});

test("a tool-only stop reuses only an intact signed retirement, without replacing prior decisions", t => {
	const f = fixture(t);
	const { grant, id, file } = f.register();
	const handle = stageReportCandidate(f.slot, grant, id, { ...answer, text: "earlier".repeat(1024) });
	const stop = { ...decision, kind: "aborted" as const };
	const publish = () => publishReport(f.slot, grant, id, stop);
	assert.throws(publish);
	handle.retire(id);
	const retired = fs.readFileSync(file, "utf8");
	assert.throws(() => publishReport(f.slot, grant, id, { ...decision, kind: "finished", text: "replacement" }));
	for (const damaged of [retired.slice(0, -1), retired + "partial", retired.replace("null", "true")]) {
		fs.writeFileSync(file, damaged);
		assert.throws(publish);
		assert.equal(fs.readFileSync(file, "utf8"), damaged);
	}
	fs.writeFileSync(file, retired);
	assert.equal(publish(), "inline");
	const sealed = fs.readFileSync(file);
	assert.equal(sealed.length, Buffer.byteLength(retired));
	assert.equal(publish(), "inline");
	assert.throws(() => publishReport(f.slot, grant, id, { ...decision, kind: "failed", error: "conflict" }));
	assert.deepEqual(fs.readFileSync(file), sealed);
	assert.deepEqual(collectReport(f.slot, grant)?.terminal, stop);
	assert.equal(JSON.parse(f.reopen().inbox.receive(id, format)!.message).eventType, "worker_aborted");
});

test("torn decision preserves the candidate; tampering, transplantation and partial evidence never settle", t => {
	const f = fixture(t);
	const a = f.register();
	const b = f.register();
	const handle = stageReportCandidate(f.slot, a.grant, a.id, answer);
	const base = fs.readFileSync(a.file);
	handle.confirm(a.id, decision);
	const complete = fs.readFileSync(a.file);
	fs.writeFileSync(a.file, complete.subarray(0, -1));
	const cold = f.reopen();
	assert.deepEqual(cold.inbox.candidate(a.id), answer);
	assert.throws(() => cold.inbox.receive(a.id, unexpected), /confirmation/);
	assert.throws(() => handle.retire(a.id));
	for (const bytes of [base, complete, base.subarray(0, -1)]) {
		fs.writeFileSync(b.file, bytes);
		assert.throws(() => cold.inbox.candidate(b.id));
		assert.throws(() => cold.inbox.receive(b.id, unexpected));
	}
	fs.writeFileSync(a.file, complete.toString().replace("好", "坏"));
	assert.throws(() => cold.inbox.candidate(a.id), /seal/);
	assert.throws(() => cold.inbox.receive(a.id, unexpected), /seal/);
	assert.deepEqual(cold.unread.list("w1"), []);
});

test("only the verified append can replace a temporary body; a changed reference cannot be confirmed", t => {
	const f = fixture(t);
	const transcript = join(f.slot, f.binding.sessionId + ".jsonl");
	fs.writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: f.binding.sessionId }) + "\n");
	const a = f.register(transcript);
	const b = f.register(transcript);
	const c = f.register(transcript);
	const text = "archive🧪".repeat(2048);
	const response = { stopReason: "length" as const, text };
	const append = (entryId: string) => {
		const message = { role: "assistant", stopReason: "length", content: [{ type: "text", text }] };
		const line = JSON.stringify({ type: "message", id: entryId, message }) + "\n";
		const offset = fs.statSync(transcript).size;
		fs.appendFileSync(transcript, line);
		return { entryId, offset, bytes: Buffer.byteLength(line) };
	};
	const entry = append("first");
	const one = stageReportCandidate(f.slot, a.grant, a.id, response, entry);
	assert.equal(one.storage, "reference");
	assert.ok(fs.statSync(a.file).size < 1024 && !fs.readFileSync(a.file, "utf8").includes("archive🧪"));
	const two = stageReportCandidate(f.slot, b.grant, b.id, response, { ...entry, entryId: "different" });
	assert.equal(two.storage, "inline");
	const three = stageReportCandidate(f.slot, c.grant, c.id, response, append("last"));
	const cold = f.reopen();
	assert.deepEqual(cold.inbox.candidate(a.id), response);
	assert.equal(cold.inbox.receive(a.id, unexpected), undefined);
	const verdict = { ...decision, kind: "length" as const };
	one.confirm(a.id, verdict);
	const notice = JSON.parse(cold.inbox.receive(a.id, format)!.message);
	assert.equal(notice.modelTruncated, true);
	assert.equal(cold.outputs.getOutput("w1", notice.outputId)?.text, text);
	fs.writeFileSync(transcript, fs.readFileSync(transcript, "utf8").replaceAll("archive", "damaged"));
	assert.throws(() => three.confirm(c.id, verdict), /source/);
	assert.throws(() => cold.inbox.candidate(c.id), /source/);
	assert.deepEqual(cold.inbox.candidate(b.id), response);
	two.confirm(b.id, verdict);
	assert.deepEqual(collectReport(f.slot, b.grant)?.terminal, { ...verdict, text });
});

test("failed and aborted attempts require explicit matching decisions and never create a text output", t => {
	const f = fixture(t);
	const invalid = f.register();
	for (const value of [{ stopReason: "toolUse", text: "narration" }, { ...answer, boundary: "settled" }]) {
		assert.throws(() => stageReportCandidate(f.slot, invalid.grant, invalid.id, value as ReportCandidate));
	}
	assert.equal(fs.statSync(invalid.file).size, 0);
	for (const kind of ["failed", "aborted"] as const) {
		const { grant, id } = f.register();
		const handle = stageReportCandidate(f.slot, grant, id, { stopReason: "error", text: "not success", errorMessage: "429" });
		assert.throws(() => handle.confirm(id, decision));
		assert.equal(f.inbox.receive(id, unexpected), undefined);
		handle.confirm(id, { ...decision, kind });
		const notice = JSON.parse(f.inbox.receive(id, format)!.message);
		assert.equal(notice.eventType, kind === "failed" ? "worker_stopped_with_error" : "worker_aborted");
		if (kind === "failed") assert.equal(notice.workerError.text, "429");
		assert.equal(f.outputs.getLatestOutput("w1"), undefined);
	}
});

test("failed sync cannot return a publishing handle; redirected mailboxes cannot receive writes", t => {
	const f = fixture(t);
	const a = f.register();
	const sync = t.mock.method(fs, "fsyncSync", () => { throw new Error("offline sync failure"); });
	syncBuiltinESMExports();
	try { assert.throws(() => stageReportCandidate(f.slot, a.grant, a.id, answer), /sync failure/); }
	finally { sync.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(f.inbox.receive(a.id, unexpected), undefined);
	const b = f.register();
	const handle = stageReportCandidate(f.slot, b.grant, b.id, answer);
	fs.renameSync(b.file, b.file + ".moved");
	fs.writeFileSync(b.file, "foreign");
	assert.throws(() => handle.confirm(b.id, decision), /identity/);
	assert.throws(() => handle.retire(b.id), /identity/);
	assert.throws(() => f.inbox.candidate(b.id), /identity/);
	assert.equal(fs.readFileSync(b.file, "utf8"), "foreign");
});
