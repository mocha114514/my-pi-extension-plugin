import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { SessionManager, type AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { bindSubagentSources, registerSubagentSources } from "../../mpep/shared/subagent-continuation.ts";
import type { ReportInbox } from "../../mpep/christina-mode/storage/report-handoff.ts";
import type { ReportGrant, ReportIdentity } from "../../mpep/christina-mode/storage/report-mailbox.ts";
import type { ReportRequest } from "../../mpep/christina-mode/worker/reports/admission.ts";
import { ReportDispatch } from "../../mpep/christina-mode/worker/reports/dispatch.ts";
import type { ReportEmissionPort } from "../../mpep/christina-mode/worker/reports/emission.ts";
import type { ReportScope } from "../../mpep/christina-mode/worker/reports/ownership.ts";
import {
	openFrame, protect, reportBindingKey, REPORT_NOTICE, REPORT_ORIGIN, REPORT_PROBE, type ReportHello,
} from "../../mpep/christina-mode/worker/reports/protocol.ts";

const jiti = createJiti(import.meta.url, { fsCache: false, interopDefault: false });
const command = { message: "identical task", streamingBehavior: "followUp" };
type Route = (command: Record<string, unknown>, forward: (line: string) => void) => boolean;
type Peer = "both" | "old parent" | "old worker" | "no tool";

/** Keep the real private frames, report admission callbacks, take, verdict,
 * ownership and source bridge. No reader, process or filesystem is opened. */
async function pair(t: TestContext, peer: Peer = "both") {
	let route!: Route;
	const state = {
		instance: randomUUID(), attached: true, transport: true, archive: true, lease: true, epoch: 1,
		compacting: false, claimed: false, firstReady: false, releasePending: false, missingBranch: false,
	};
	async function stub(path: string, name: string, fn: (...args: never[]) => unknown) {
		const module = await jiti.import<Record<string, typeof fn>>("../../mpep/christina-mode/" + path + ".ts");
		t.mock.method(module, name, fn);
	}
	await stub("worker/reports/rpc-input", "observeRpcInput", () => ({
		bind(handler: Route) { route = handler; return () => {}; }, current: () => state.transport,
	}));
	await stub("worker/reports/archive", "reportArchive", () => ({ proof: "archive", current: () => state.archive }));
	await stub("worker/release/guard", "releaseIdentityUnresolved", () => state.releasePending);
	await stub("storage/report-mailbox", "reportSlotPin", () => "slot");
	await stub("storage/report-files", "withReportFile", (
		_file: string, pin: string, writable: boolean, visit: (fd: number, size: number) => void,
	) => {
		assert.equal(pin, "file");
		assert.equal(writable, false);
		visit(-1, 0);
	});
	const { workerReportReceiver } = await jiti.import<typeof import("../../mpep/christina-mode/worker/reports/receiver.ts")>(
		"../../mpep/christina-mode/worker/reports/receiver.ts",
	);
	const { captureReportOwner, watchReportBranch } = await jiti.import<typeof import("../../mpep/christina-mode/worker/reports/ownership.ts")>(
		"../../mpep/christina-mode/worker/reports/ownership.ts",
	);
	const parent = SessionManager.inMemory("/parent");
	const manager = SessionManager.inMemory("/worker");
	const branch = watchReportBranch(parent)!;
	t.after(() => branch.dispose());
	const owner = { mainSessionId: parent.getSessionId(), storageKey: "memory", workerId: "w1" };
	const sessionId = manager.getSessionId();
	const meta = { sessionId, sessionFile: "memory.jsonl", pinFormat: "exact-v1" };
	const grants: ReportGrant[] = [];
	const cancelled: string[] = [];
	const inbox = {
		register(binding: Pick<ReportIdentity, "workerId" | "sessionId" | "instanceId">) {
			const identity = { ...owner, ...binding, reportId: randomUUID() };
			const grant = { version: 1 as const, identity, key: randomBytes(32).toString("hex"), filePin: "file", slotPin: "slot" };
			grants.push(grant);
			return grant;
		},
		cancelUndispatched(identity: ReportIdentity) { cancelled.push(identity.reportId); },
	} as unknown as ReportInbox;
	const scope: ReportScope = {
		...owner, store: {} as ReportScope["store"], inbox, current: () => true, attached: () => state.attached,
		captureOriginBranch: peer === "old parent" ? undefined : () => state.missingBranch ? undefined : branch.pin(),
		receiveReport(identity, boundary) {
			if (!state.firstReady || state.claimed || identity !== grants[0].identity) return;
			state.claimed = true;
			return {
				terminal: { boundary, kind: "finished", text: "first", completedAt: 1, elapsedSeconds: 1 },
				wake: () => assert.fail("unexpected wake"),
			};
		},
	};
	const lock = {
		generation: () => ({ activity: "lease", activityEpoch: state.epoch }),
		verifyCurrentOwnership: () => ({ ok: state.lease }),
	};
	const physical = captureReportOwner(scope, owner.workerId, "memory",
		lock as unknown as Parameters<typeof captureReportOwner>[3],
		() => meta as ReturnType<Parameters<typeof captureReportOwner>[4]>, () => true);
	const launch = randomBytes(32);
	const dispatch = new ReportDispatch(physical, state.instance, launch, () => state.transport);
	const tool = { execute() {} };
	const capture = registerSubagentSources(tool);
	const runner = { getToolDefinition: () => peer === "no tool" ? undefined : tool };
	const session = { sessionManager: manager, extensionRunner: runner } as unknown as AgentSession;
	const ctx = {
		sessionManager: manager, isIdle: () => true, hasPendingMessages: () => false,
		ui: { notify(line: string) { dispatch.receive(line.slice(REPORT_NOTICE.length)); } },
	} as unknown as ExtensionContext;
	const source = workerReportReceiver(new PassThrough(), launch, {
		slot: "memory", archive: physical.archive, instanceId: () => state.archive ? state.instance : undefined,
	});
	let port!: ReportEmissionPort;
	let request!: ReportRequest;
	const binding = source.bind(ctx, { compaction: () => state.compacting }, value => {
		port = value;
		port.ready();
		return {
			current: () => state.transport,
			admit(next, forward) { request = next; forward(); },
			observeSources: peer === "old worker" ? undefined : remember => {
				const reader = bindSubagentSources(session, candidate => candidate === ctx ? session : undefined, remember);
				if (!reader) return;
				const worker = watchReportBranch(manager)!;
				return {
					read: reader.read, pin: worker.pin, current: next => next === ctx && worker.current(),
					dispose() { reader.dispose(); worker.dispose(); },
				};
			},
		};
	});
	t.after(() => binding.dispose());
	let key!: Buffer;
	const supported = await dispatch.negotiate(launch, async probe => {
		const hello = openFrame(launch, "open", Reflect.get(probe, REPORT_PROBE)) as ReportHello;
		key = reportBindingKey(launch, hello);
		assert.equal(hello.origin, peer === "old parent" ? undefined : REPORT_ORIGIN);
		assert.equal(route({ ...probe, id: "req-1" }, line => {
			const [id, proof] = JSON.parse(line).id.slice(REPORT_NOTICE.length).split(":");
			dispatch.prove(id, proof);
		}), true);
		return { sessionId, sessionFile: meta.sessionFile };
	});
	assert.equal(supported, true);
	assert.equal(dispatch.supportsOrigins, peer === "both");
	let sequence = 1;
	function prepare(path: "start" | "followUp" | "steer" = "start") {
		const id = "req-" + ++sequence;
		const prepared = dispatch.prepare(id, { ...command, streamingBehavior: path === "steer" ? "steer" : "followUp" });
		const message = { role: "user", content: command.message };
		let forwarded = false;
		assert.equal(route(JSON.parse(prepared.line), () => { forwarded = true; }), true);
		assert.ok(forwarded);
		request.check();
		request.attach(message, path);
		return { id, message, take: () => port.take(message)! };
	}
	function child() {
		const record = capture(tool, ctx);
		assert.ok(record);
		const guard = {};
		let unread = true;
		return {
			complete: () => record(guard, {
				instanceId: "child", sessionId: "child-session", dispatchId: randomUUID(), runRef: "selector",
			}, () => unread),
			read: () => binding.readOrigin(guard), markRead: () => { unread = false; },
		};
	}
	return {
		parent, manager, binding, state, grants, cancelled, session, tool, ctx, route, dispatch, port,
		prepare, child, capture: () => capture(tool, ctx), key, meta,
	};
}

test("only the taken object owns a child; R1 can retire before late delivery without issuing another grant", async t => {
	const h = await pair(t);
	const first = h.prepare();
	assert.equal(h.capture(), undefined);
	h.dispatch.started(first.id);
	assert.equal(h.capture(), undefined);
	assert.equal(h.port.take({ ...first.message }), undefined);
	assert.equal(h.capture(), undefined);
	const assignment = first.take();
	const early = h.child(), late = h.child();
	early.complete();
	const { origin, active } = early.read()!;
	assert.equal(active, true);
	assert.equal(origin.firstReportId, assignment.identity.reportId);
	assert.notEqual(origin.taskId, origin.firstReportId);
	assert.ok(Object.isFrozen(origin));
	assert.deepEqual(Object.keys(origin).sort(), [
		"firstReportId", "instanceId", "mainSessionId", "sessionId", "storageKey", "taskId", "workerId",
	]);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	assert.equal(h.dispatch.matchOrigin({ ...origin, taskId: randomUUID() }), undefined);
	assert.equal(h.dispatch.matchOrigin({ ...origin, instanceId: randomUUID() }), undefined);
	assert.equal(h.dispatch.matchOrigin({ ...origin, firstReportId: randomUUID() }), undefined);
	assert.equal(h.port.canAutoReport?.(assignment), true);
	assert.equal(h.port.verdict(assignment.identity, "settled", "completed"), "terminal");
	assert.equal(h.port.canAutoReport?.(assignment), false, "a pending seal is not a new take");
	assert.equal(h.port.current(assignment.identity), true, "final synchronous seal");
	assert.equal(h.port.current(assignment.identity), false);
	assert.equal(h.capture(), undefined);
	assert.equal(h.dispatch.collect("settled"), undefined);
	assert.equal(h.dispatch.matchOrigin(origin), "active", "verdict is not proof of receipt");
	h.state.firstReady = true;
	assert.ok(h.dispatch.collect("settled"));
	assert.equal(h.dispatch.task, undefined);
	assert.throws(() => h.dispatch.prepare("req-3", { ...command, streamingBehavior: "steer" }, {
		reportId: origin.firstReportId, questionId: "not-a-card",
	}), /not active/);
	late.complete();
	assert.equal(late.read()!.origin, origin);
	assert.equal(late.read()!.active, false);
	assert.equal(h.dispatch.matchOrigin(origin), "settled");
	assert.equal(h.grants.length, 1);
	early.markRead();
	assert.equal(early.read(), undefined);
	assert.equal(late.read()!.origin, origin);
});

test("a missing foreground branch witness cannot preserve a settled report cursor", async t => {
	const h = await pair(t);
	h.state.missingBranch = true;
	const a = h.prepare().take();
	const child = h.child();
	child.complete();
	h.port.verdict(a.identity, "settled", "completed");
	assert.ok(h.port.current(a.identity));
	h.state.firstReady = true;
	assert.ok(h.dispatch.collect("settled"));
	assert.equal(h.dispatch.matchOrigin(child.read()!.origin), undefined);
	assert.equal(h.dispatch.task, undefined);
	assert.equal(h.grants.length, 1);
});

test("an unconfirmed finish cannot leave the final seal check available to a later turn", async t => {
	const h = await pair(t);
	const a = h.prepare().take();
	// A missing candidate can end finish() before the final synchronous check.
	h.port.verdict(a.identity, "settled", "completed");
	await Promise.resolve();
	assert.equal(h.port.current(a.identity), false);
	assert.equal(h.dispatch.collect("settled"), undefined);
});

test("a malformed negotiated task selector is not a take", async t => {
	const h = await pair(t);
	const { id } = h.prepare();
	h.dispatch.receive(protect(h.key, "receipt", {
		kind: "taken", id, reportId: h.grants[0].identity.reportId, taskId: "-".repeat(36),
	}));
	assert.throws(() => h.dispatch.prepare("req-3", command), /binding changed/);
	assert.equal(h.grants.length, 1);
});

test("B preflight, queue and started do not take over A; identical B actually taken fences A", async t => {
	const h = await pair(t);
	const a = h.prepare().take();
	const current = h.child(), late = h.child();
	current.complete();
	const { origin } = current.read()!;
	h.port.verdict(a.identity, "settled", "completed");
	h.port.current(a.identity);
	const b = h.prepare("followUp");
	assert.equal(current.read()!.origin, origin);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	h.dispatch.started(b.id);
	assert.equal(h.dispatch.task, undefined);
	h.state.firstReady = true;
	assert.ok(h.dispatch.collect("previous"));
	assert.equal(h.dispatch.matchOrigin(origin), "settled");
	assert.equal(current.read()!.origin, origin);
	b.take();
	late.complete();
	assert.equal(late.read(), undefined);
	assert.equal(current.read(), undefined);
	assert.equal(h.dispatch.matchOrigin(origin), undefined);
	const next = h.child();
	next.complete();
	assert.notEqual(next.read()!.origin.taskId, origin.taskId);
	assert.equal(h.dispatch.matchOrigin(next.read()!.origin), "active");
	assert.equal(h.grants.length, 2);
});

test("steering, withdrawal and a parked compaction keep the first logical task", async t => {
	const h = await pair(t);
	const a = h.prepare().take();
	const item = h.child();
	item.complete();
	const { origin } = item.read()!;
	h.binding.steered(h.prepare("steer").message);
	h.binding.withdrawn(h.prepare("followUp").message);
	assert.deepEqual(h.cancelled, h.grants.slice(1).map(grant => grant.identity.reportId));
	const attach = h.binding.reserve()!;
	h.state.compacting = true;
	assert.equal(h.port.verdict(a.identity, "settled", "completed"), "waiting");
	assert.equal(h.capture(), undefined);
	const continuation = {};
	attach(continuation);
	assert.equal(h.port.take(continuation), a);
	assert.equal(item.read()!.origin, origin);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
});

test("detach is reversible; branch changes on either side and an old binding are not", async t => {
	const h = await pair(t);
	h.prepare().take();
	const item = h.child();
	item.complete();
	const { origin } = item.read()!;
	assert.ok(h.binding.retains(h.ctx));
	h.state.attached = false;
	assert.equal(h.dispatch.matchOrigin(origin), undefined);
	assert.throws(() => h.dispatch.prepare("req-3", command), /detached/);
	assert.equal(item.read()!.origin, origin);
	h.state.attached = true;
	const leaf = h.parent.appendCustomEntry("test", {});
	h.parent.branch(leaf);
	h.manager.appendCustomEntry("test", {});
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	assert.equal(item.read()!.origin, origin);
	h.parent.resetLeaf();
	h.parent.branch(leaf);
	assert.equal(h.dispatch.matchOrigin(origin), undefined);
	h.manager.branchWithSummary(null, "other");
	assert.equal(item.read(), undefined);
	h.binding.branch();
	assert.equal(h.dispatch.task, undefined);
	h.prepare().take();
	const fresh = h.child();
	fresh.complete();
	assert.ok(fresh.read());
	assert.equal(item.read(), undefined);
	h.binding.dispose();
	assert.equal(fresh.read(), undefined);
	assert.equal(h.binding.retains(h.ctx), false);
});

for (const lost of ["instance", "header", "runner", "archive", "transport", "lease", "epoch", "release", "file"]) {
	test("origin cannot survive a different " + lost, async t => {
		const h = await pair(t);
		const assignment = h.prepare().take();
		const item = h.child();
		item.complete();
		const { origin } = item.read()!;
		assert.equal(h.dispatch.matchOrigin(origin), "active");
		switch (lost) {
			case "instance": h.state.instance = randomUUID(); break;
			case "header": {
				const copy = { ...h.manager.getHeader()! };
				t.mock.method(h.manager, "getHeader", () => copy);
				break;
			}
			case "runner": Object.assign(h.session, { extensionRunner: { ...h.session.extensionRunner } }); break;
			case "archive": h.state.archive = false; break;
			case "transport": h.state.transport = false; break;
			case "lease": h.state.lease = false; break;
			case "epoch": h.state.epoch++; break;
			case "release": h.state.releasePending = true; break;
			case "file": h.meta.sessionFile = "other.jsonl"; break;
		}
		if (lost === "instance" || lost === "archive") assert.equal(h.port.canAutoReport?.(assignment), false);
		if (["instance", "header", "runner", "archive", "transport"].includes(lost)) assert.equal(item.read(), undefined);
		if (!["instance", "header", "runner"].includes(lost)) {
			assert.equal(h.dispatch.matchOrigin(origin), undefined);
			h.state.lease = true;
			assert.equal(h.dispatch.matchOrigin(origin), undefined);
		}
	});
}

for (const peer of ["old parent", "old worker", "no tool"] as const) {
	test(peer + ": v2 still takes the ordinary task, without a source subscription", async t => {
		const h = await pair(t, peer);
		const a = h.prepare().take();
		assert.equal(h.dispatch.task, a.identity.reportId);
		assert.equal(h.capture(), undefined);
		assert.equal(h.binding.readOrigin({}), undefined);
		assert.equal(h.grants.length, 1);
	});
}

test("a missing negotiated task identity invalidates the binding, never downgrades to a plain prompt", async t => {
	const h = await pair(t);
	const { id } = h.prepare();
	h.dispatch.receive(protect(h.key, "receipt", { kind: "taken", id, reportId: h.grants[0].identity.reportId }));
	assert.throws(() => h.dispatch.prepare("req-3", command), /binding changed/);
	assert.equal(h.route({ type: "prompt", ...command }, () => assert.fail("plain fallback")), true);
	assert.equal(h.capture(), undefined);
	assert.equal(h.grants.length, 1);
});
