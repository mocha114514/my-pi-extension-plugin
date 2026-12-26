import assert from "node:assert/strict";
import test from "node:test";
import {
	AgentSession, SessionManager, type SessionBeforeCompactEvent, type SessionCompactEvent,
	type SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import { ApprovalProjection } from "../../mpep/christina-mode/foreground/approval-projection.ts";
import type { FleetSession } from "../../mpep/christina-mode/foreground/fleet-session.ts";
import { formatWakeupBatchJson, type ChristinaWorkerNoticeEvent as Notice } from "../../mpep/christina-mode/protocol.ts";
import { SteerReceipts } from "../../mpep/shared/steer-receipts.ts";
import { assistant } from "../shared/compaction-fixture.ts";

type Batch = { issuedAt: string; notices: Notice[] };
type Compact = SessionBeforeCompactEvent | SessionCompactEvent | SessionCompactFailedEvent;
const issuedAt = "2025-01-01T00:00:00.000Z";

function fixture() {
	const manager = SessionManager.inMemory("/synthetic");
	manager.appendMessage({ role: "user", content: "a".repeat(1800), timestamp: 1 });
	manager.appendMessage(assistant());
	const pivot = manager.appendMessage({ role: "user", content: "b".repeat(1500), timestamp: 2 });
	const queue = new SteerReceipts<Batch>();
	const projection = new ApprovalProjection();
	const unread = new Map<string, string>();
	const ids = new WeakMap<Notice, string>();
	const records = new Map<string, { live: boolean }>();
	const state = { generation: 1, available: true, snapshots: 0 };

	// Observation only. No broker, delivery credit, decision or worker transport.
	const worker = {
		readApprovalDetail(id: string) {
			const record = records.get(id);
			if (!record?.live) return;
			const { generation } = state;
			return { isCurrent: () => generation === state.generation && record === records.get(id) && record.live };
		},
	};
	const roster = { getWorker: () => worker };
	const fleet = {
		roster,
		noticeEventId: (notice: Notice) => ids.get(notice),
		unreadIdsForRecovery() {
			state.snapshots++;
			return state.available ? new Map(unread) : undefined;
		},
	} as unknown as FleetSession;

	function add(requestId: string) {
		const notice: Notice = {
			eventType: "worker_awaiting_deletion_approval", workerId: "w1", requestId,
			summary: "record only", nextActions: [],
		};
		records.set(requestId, { live: true });
		ids.set(notice, requestId);
		unread.set(requestId, "w1");
		return notice;
	}
	function enqueue(...notices: Notice[]) {
		const ticket = {};
		queue.track(ticket, { issuedAt, notices });
		projection.track(fleet, manager, notices);
		return ticket;
	}
	let turnIndex = 0;
	function view(unverified: Batch[] = []) {
		projection.startTurn(++turnIndex);
		queue.startTurn();
		const result = projection.project(fleet, manager, queue.projectMissing(), unverified);
		if (!result) queue.deferProjection();
		return result ?? [];
	}
	function finish(message = assistant("length")) {
		projection.messageEnd(message);
		queue.finishProjection(message.stopReason);
		const messageEntryId = manager.appendMessage(message);
		const outcome = message.stopReason === "error" ? "error" : "completed";
		projection.turnEnd({ turnIndex, message, messageEntryId, outcome }, manager);
		return messageEntryId;
	}
	function checkpoint(reason: SessionCompactEvent["reason"] = "overflow", willRetry = true) {
		const id = manager.appendCompaction("fixed", pivot, 50);
		const compactionEntry = manager.getEntry(id);
		assert.ok(compactionEntry?.type === "compaction");
		projection.compacted({ reason, willRetry, compactionEntry }, manager);
	}
	const notice = add("pending");
	const ticket = enqueue(notice);
	const expected = [formatWakeupBatchJson([notice], issuedAt)];
	function lost() {
		queue.observeQueue([]);
		projection.clear(); // End the busy run, not the foreground.
		assert.deepEqual(view(), expected);
	}
	function retry() {
		lost();
		manager.appendContextEdit(finish(), null);
		checkpoint();
		assert.ok(projection.ready);
	}
	return {
		manager, pivot, queue, projection, state, records, ids, unread, roster, fleet,
		add, enqueue, notice, ticket, expected, view, finish, checkpoint, lost, retry,
	};
}

/** Run Pi's own eligibility, omission, compaction and refresh code. Supply
 * only a fixed in-memory summary; there is no model client or running agent. */
async function check(f: ReturnType<typeof fixture>, message: ReturnType<typeof assistant>, cancel = false) {
	const model = { id: message.model, provider: message.provider, contextWindow: 64_000, maxTokens: 4096 };
	const events: string[] = [];
	const session = Object.assign(Object.create(AgentSession.prototype), {
		sessionManager: f.manager,
		agent: { state: { model, messages: [] }, hasQueuedMessages: () => false },
		settingsManager: { getCompactionSettings: () => ({ enabled: true, keepRecentTokens: 200, reserveTokens: 2000 }) },
		_entryIdsByMessage: new WeakMap(),
		_emit() {},
		_runDefaultCompaction() { assert.fail("unexpected model compaction"); },
		_extensionRunner: {
			hasHandlers: (name: string) => name === "session_before_compact" || name === "session_compact_failed",
			async emit(event: Compact) {
				events.push([event.type, event.reason, event.willRetry].join(":"));
				if (event.type === "session_before_compact") {
					if (cancel) return { cancel: true };
					const { firstKeptEntryId, tokensBefore } = event.preparation;
					return { compaction: { summary: "fixed", firstKeptEntryId, tokensBefore } };
				}
				if (event.type === "session_compact") f.projection.compacted(event, f.manager);
				else f.projection.clear();
			},
		},
	});
	const id = f.finish(message);
	session._refreshFinalizedContext();
	const retry = await session._checkCompaction(message);
	const omitted = f.manager.getBranch().some(e => e.type === "context_edit" && e.targetId === id && e.replacement === null);
	return { retry, omitted, events };
}

test("Pi omits the projected length response: restore only the surviving original approval once", async () => {
	const f = fixture();
	const expired = f.add("closed");
	const withdrawn = f.add("withdrawn");
	const other: Notice = { eventType: "worker_aborted", workerId: "w1", elapsedSeconds: 1, summary: "other", nextActions: [] };
	f.ids.set(other, "other");
	f.unread.set("other", "w1");
	f.enqueue(expired, withdrawn, other);
	f.queue.observeQueue([]);
	f.projection.clear();
	f.records.get("closed")!.live = false;
	assert.deepEqual(f.view(), [...f.expected, formatWakeupBatchJson([withdrawn, other], issuedAt)]);
	f.finish(assistant("error"));
	f.records.get("withdrawn")!.live = false;
	assert.deepEqual(f.view(), [...f.expected, formatWakeupBatchJson([other], issuedAt)]);

	const cut = assistant("length");
	cut.usage.output = 12;
	cut.usage.totalTokens = 13;
	assert.deepEqual(await check(f, cut), {
		retry: true, omitted: true,
		events: ["session_before_compact:overflow:true", "session_compact:overflow:true"],
	});
	assert.equal(f.queue.size, 0);
	const leaf = f.manager.getLeafId();
	const before = [...f.unread];
	assert.deepEqual(f.view(), f.expected);
	assert.equal(f.manager.getLeafId(), leaf);
	assert.deepEqual([...f.unread], before);
	assert.ok(!JSON.stringify(f.manager.getBranch()).includes("pending"));
	f.finish(assistant());
	assert.deepEqual(f.view(), []);
});

test("natural success, threshold compaction, full output and cancelled recovery never reproject", async () => {
	for (const mode of ["stop", "threshold", "limit", "cancel"]) {
		const f = fixture();
		f.lost();
		const message = assistant(mode === "limit" || mode === "cancel" ? "length" : "stop");
		if (mode === "limit") message.usage.output = 4096;
		if (mode === "threshold") message.usage.input = 62_500;
		message.usage.totalTokens = message.usage.input + message.usage.output;
		const result = await check(f, message, mode === "cancel");
		assert.equal(result.retry, false, mode);
		assert.equal(result.omitted, mode === "cancel", mode);
		if (mode === "threshold") assert.equal(result.events.at(-1), "session_compact:threshold:false");
		else if (mode === "cancel") assert.equal(result.events.at(-1), "session_compact_failed:overflow:false");
		else assert.deepEqual(result.events, []);
		assert.deepEqual(f.view(), [], mode);
	}
});

test("an overflow signal cannot substitute for the exact completed turn and its null edit", () => {
	for (const mode of [
		"absent", "other", "replace", "copy", "batch", "wrong-id", "failed", "manual", "no-retry", "next", "changed",
	]) {
		const f = fixture();
		f.lost();
		const message = assistant("length");
		f.projection.messageEnd(message);
		f.queue.finishProjection(message.stopReason);
		const id = f.manager.appendMessage(message);
		f.projection.turnEnd({
			turnIndex: mode === "batch" ? 2 : 1,
			message: mode === "copy" ? structuredClone(message) : message,
			messageEntryId: mode === "wrong-id" ? f.pivot : id,
			outcome: mode === "failed" ? "error" : "completed",
		}, f.manager);
		if (mode === "changed") message.stopReason = "error";
		if (mode === "next") f.manager.appendMessage(assistant());
		if (mode !== "absent") {
			f.manager.appendContextEdit(mode === "other" ? f.pivot : id, mode === "replace" ? { content: [] } : null);
		}
		f.checkpoint(mode === "manual" ? "manual" : "overflow", mode !== "no-retry");
		assert.deepEqual(f.view(), [], mode);
	}
});

test("recheck the exact live request, event, owner and branch only when building the retry", () => {
	const changes: Record<string, (f: ReturnType<typeof fixture>) => void> = {
		withdrawn: f => { f.records.get("pending")!.live = false; },
		consumed: f => { f.unread.clear(); },
		unavailable: f => { f.state.available = false; },
		remapped: f => { f.unread.set("pending", "w2"); },
		event: f => {
			f.ids.set(f.notice, "replacement");
			f.unread.set("replacement", "w1");
		},
		request: f => { f.records.set("pending", { live: true }); },
		generation: f => { f.state.generation++; },
		worker: f => {
			f.roster.getWorker = () => ({ readApprovalDetail: () => ({ isCurrent: () => true }) });
		},
		sibling: f => { f.manager.branch(f.pivot); },
		tree: f => { f.projection.clear(true); },
		settled: f => { f.projection.clear(); },
	};
	for (const [name, change] of Object.entries(changes)) {
		const f = fixture();
		f.retry();
		change(f);
		assert.deepEqual(f.view(), [], name);
	}
	const f = fixture();
	f.retry();
	assert.deepEqual(f.projection.project({ ...f.fleet } as FleetSession, f.manager, [], []), []);

	// Reusing an ID before the first projection must not create fresh proof.
	const replaced = fixture();
	replaced.records.set("pending", { live: true });
	replaced.lost();
	replaced.manager.appendContextEdit(replaced.finish(), null);
	replaced.checkpoint();
	assert.equal(replaced.projection.ready, false);
});

test("queued, already delivered and unverified notices are not evidence of a cleared projection", () => {
	for (const mode of ["queued", "delivered", "unverified", "retired", "unavailable"]) {
		const f = fixture();
		if (mode === "delivered" || mode === "unverified") f.queue.observeStart({}, f.ticket);
		if (mode !== "queued") f.queue.observeQueue([]);
		if (mode === "retired") f.projection.clear(true);
		if (mode === "unavailable") f.state.available = false;
		const first = f.view(mode === "unverified" ? [{ issuedAt, notices: [f.notice] }] : []);
		assert.deepEqual(first, mode === "unverified" || mode === "retired" ? f.expected : [], mode);
		f.manager.appendContextEdit(f.finish(), null);
		f.checkpoint();
		assert.equal(f.projection.ready, false, mode);
	}
});

test("a native error retry rechecks validity; a concurrent projection wins without duplicating the event", () => {
	const f = fixture();
	f.retry();
	assert.deepEqual(f.view(), f.expected);
	f.finish(assistant("error"));
	assert.deepEqual(f.view(), f.expected);
	f.finish(assistant("error"));
	f.unread.clear();
	assert.deepEqual(f.view(), []);

	const second = fixture();
	second.retry();
	const snapshots = second.state.snapshots;
	second.enqueue(second.notice);
	second.queue.observeQueue([]);
	assert.deepEqual(second.view(), second.expected);
	assert.equal(second.state.snapshots, snapshots + 1);
});
