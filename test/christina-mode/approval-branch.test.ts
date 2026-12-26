import assert from "node:assert/strict";
import test from "node:test";
import {
	SessionManager, type ExtensionAPI, type ExtensionToolContext, type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import type { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { ApprovalDetailsIncompleteError } from "../../mpep/christina-mode/worker/approvals/broker.ts";
import { assistant } from "../shared/compaction-fixture.ts";
import { approvalMessage } from "./helpers/approval-batch.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Result = TurnEndEvent["toolResults"][number];

// No broker, responder, worker process, or decision method. Exercise the real
// list executor and stop at the synchronous, read-only delivery gate.
function fixture() {
	let manager = SessionManager.inMemory("/synthetic");
	let generation = 1;
	const records = new Map<string, { text: string; end: number; live: boolean }>();
	function add(id: string, length = 5_000) {
		const item = { text: JSON.stringify({ fixture: id + "x".repeat(length) }), end: 0, live: true };
		records.set(id, item);
		return item;
	}
	const approval = (id: string) => ({ requestId: id, request: JSON.parse(records.get(id)!.text) });
	const worker = {
		listApprovals: () => [...records.keys()].filter(id => records.get(id)!.live).map(approval),
		readApprovalDetail(id: string) {
			const item = records.get(id);
			if (!item?.live) return;
			const original = generation;
			const isCurrent = () => original === generation && records.get(id) === item && item.live;
			return {
				approval: approval(id), text: item.text, deliveredThrough: item.end, isCurrent,
				recordDelivery(offset: number, end: number) {
					if (!isCurrent() || offset > item.end) return false;
					item.end = Math.max(item.end, end);
					return true;
				},
			};
		},
	} as unknown as ChristinaWorkerManager;
	let tool!: Tool;
	const api = { registerTool(def: Tool) { if (def.name === "christina_approval") tool = def; } };
	const host = {
		isActive: () => true,
		getWorkerName: () => undefined,
		useWorker: async (_ctx: unknown, _id: string, fn: (worker: ChristinaWorkerManager) => unknown) => fn(worker),
	};
	const { approvalDeliveries: gate } = registerChristinaTools(
		api as unknown as ExtensionAPI, host as unknown as ChristinaToolsHost,
	);
	gate.bindSession(() => manager);
	let turnIndex = 0;
	async function stage(id?: string, offset = 0) {
		gate.start(++turnIndex);
		const params = { workerId: "w1", action: "list", ...(id ? { requestId: id, offset } : {}) };
		const message = assistant("toolUse");
		message.content = [{ type: "toolCall", id: "call", name: tool.name, arguments: params }];
		const messageEntryId = manager.appendMessage(message);
		const ctx = { sessionManager: manager } as unknown as ExtensionToolContext;
		const result = approvalMessage(await tool.execute("call", params, undefined, undefined, ctx));
		const toolResultEntryIds = [manager.appendMessage(result)];
		const event = { turnIndex, message, messageEntryId, outcome: "completed" as const, toolResults: [result], toolResultEntryIds };
		return { result, event, finish: () => gate.finish(event) };
	}
	async function page(id?: string, offset = 0) {
		const batch = await stage(id, offset);
		batch.finish();
		return batch.result;
	}
	const complete = (id: string) => gate.requireComplete(worker, id);
	function missing(id: string, nextOffset = 0) {
		assert.throws(() => complete(id), e => e instanceof ApprovalDetailsIncompleteError && e.nextOffset === nextOffset);
	}
	return {
		manager, worker, gate, add, stage, page, complete, missing,
		replace: () => { generation++; },
		rebind: () => { manager = SessionManager.inMemory("/synthetic"); },
	};
}

test("ancestor credit survives navigation; index-only siblings cannot borrow full or partial delivery", async () => {
	const f = fixture();
	const m = f.manager;
	f.add("C");
	f.add("A");
	f.add("unseen");
	const d = f.add("D", 16_000);
	await f.page("C");
	const common = m.getLeafId()!;
	await f.page("A");
	await f.page("D");
	const split = d.end;
	assert.ok(split > 0 && split < d.text.length);
	const branchA = m.getLeafId()!;
	f.complete("A");
	f.missing("D", split);

	m.branch(common);
	const index = await f.page();
	const rows = JSON.parse((index.content[0] as { text: string }).text).data.pending;
	assert.equal(rows.length, 4);
	for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["nextAction", "requestId"]);
	f.complete("C");
	f.missing("A");
	f.missing("unseen");
	f.missing("D");
	await assert.rejects(f.stage("D", split), /Continue at offset 0/);
	f.gate.discard();
	await f.page("D");
	f.missing("D", split);
	await f.page("D", split);
	await f.page("A");
	f.complete("D");
	f.complete("A");
	const branchB = m.getLeafId()!;
	for (let i = 0; i < 3; i++) {
		m.branch(branchA);
		f.missing("D", split);
		f.complete("C");
		m.branch(branchB);
		f.complete("D");
	}
});

test("compaction, context edits and copies cannot stand in for the delivered result", async () => {
	const f = fixture();
	const m = f.manager;
	f.add("old");
	f.add("kept");
	await f.page("old");
	const old = m.getLeafId()!;
	const kept = await f.stage("kept");
	kept.finish();
	const before = m.getLeafId()!;
	m.appendCompaction("no evidence", kept.event.messageEntryId, 10);
	f.missing("old");
	f.complete("kept");
	m.appendContextEdit(before, { content: structuredClone(kept.result.content) });
	f.missing("kept");
	m.appendMessage(structuredClone(kept.result));
	f.missing("kept");
	m.branch(before);
	f.complete("kept");
	f.complete("old");
	m.appendContextEdit(old, null);
	f.missing("old");
	f.complete("kept");
	await f.page("old");
	f.complete("old");
});

test("a missing middle page restarts at the surviving prefix, not the global high water mark", async () => {
	const f = fixture();
	const d = f.add("D", 32_000);
	await f.page("D");
	const split = d.end;
	await f.page("D", split);
	const middle = f.manager.getLeafId()!;
	const tail = d.end;
	await f.page("D", tail);
	f.complete("D");
	f.manager.appendContextEdit(middle, null);
	f.missing("D", split);
	await f.page("D", split);
	f.missing("D", tail);
	await f.page("D", tail);
	f.complete("D");
});

test("only the original, successful result at its exact entry can advance a page", async () => {
	const f = fixture();
	f.add("pending");
	const attempts: Array<(result: Result) => void> = [
		result => { result.details = structuredClone(result.details); },
		result => { result.content[0] = { type: "text", text: "redacted" }; },
		result => { result.isError = true; },
	];
	for (const replace of attempts) {
		const batch = await f.stage("pending");
		replace(batch.result);
		batch.finish();
		f.missing("pending");
	}
	const mismatched = await f.stage("pending");
	mismatched.event.toolResultEntryIds = [mismatched.event.messageEntryId];
	mismatched.finish();
	f.missing("pending");
	const aborted = await f.stage("pending");
	f.gate.finish({ ...aborted.event, outcome: "aborted" });
	f.missing("pending");
	const ok = await f.stage("pending");
	f.missing("pending");
	ok.finish();
	f.complete("pending");
	ok.result.content[0] = { type: "text", text: "modified after confirmation" };
	f.missing("pending");
	await f.page("pending");
	f.complete("pending");
});

test("expiry, replacement, late callbacks and foreground retirement do not transfer credit", async () => {
	const f = fixture();
	const a = f.add("A");
	const old = await f.stage("A");
	f.gate.discard();
	old.finish();
	f.missing("A");
	await f.page("A");
	f.complete("A");
	f.replace();
	f.missing("A");
	await f.page("A");
	f.complete("A");
	a.live = false;
	assert.throws(() => f.complete("A"), /expired/);
	const fresh = f.add("A");
	await f.page("A");
	f.complete("A");
	const batch = await f.stage("A");
	f.rebind();
	batch.finish();
	f.missing("A");
	await f.page("A");
	f.complete("A");
	f.gate.retire();
	f.missing("A");
	assert.ok(fresh.live);
});

test("delayed reservation callbacks cannot attach to a replacement batch reusing the call ID", async () => {
	const f = fixture();
	f.add("late");
	f.gate.start(1);
	const callback = f.gate.reserve("call")!;
	const next = await f.stage("late");
	const text = (next.result.content[0] as { text: string }).text;
	// Had the stale callback been allowed to join the new batch, it could
	// substitute a different page even with the same final result object.
	const other = f.add("other");
	const wrong = f.worker.readApprovalDetail("other")!;
	callback({
		worker: f.worker, text, details: next.result.details,
		pages: [{ detail: wrong, offset: 0, end: other.text.length }],
	});
	next.finish();
	f.complete("late");
	f.missing("other");
	assert.equal(other.end, 0);
});

test("inline delivery and cached sibling paths stay local without repeated history scans", async t => {
	const f = fixture();
	const m = f.manager;
	f.add("inline", 8);
	for (let n = 0; n < 200; n++) m.appendCustomEntry("synthetic", n);
	const left = m.getLeafId()!;
	await f.page();
	const right = m.getLeafId()!;
	f.complete("inline");
	m.branch(left);
	f.missing("inline");
	const lookup = t.mock.method(m, "getEntry");
	const projection = t.mock.method(m, "buildSessionProjection");
	for (let n = 0; n < 10; n++) {
		m.branch(right);
		f.complete("inline");
		m.branch(left);
		f.missing("inline");
	}
	assert.equal(projection.mock.callCount(), 0);
	assert.ok(lookup.mock.callCount() <= 50);

	m.branch(right);
	const checkpoint = m.appendCompaction("checkpoint", right, 50);
	// Pi builds its own projection to capture the system message at append.
	projection.mock.resetCalls();
	for (let n = 0; n < 10; n++) {
		m.branch(checkpoint);
		m.appendCustomEntry("sibling", n);
		f.complete("inline");
	}
	assert.equal(projection.mock.callCount(), 1, "the compacted common ancestor is checked once");
});
