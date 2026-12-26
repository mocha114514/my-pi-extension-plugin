import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { SessionManager, type AgentSession, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { bindSubagentSources, registerSubagentSources } from "../../mpep/shared/subagent-continuation.ts";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { reportNotice } from "../../mpep/christina-mode/worker/control/completion.ts";
import type { ReportGrant, ReportIdentity, TerminalReport } from "../../mpep/christina-mode/storage/report-mailbox.ts";
import type { ReportRequest } from "../../mpep/christina-mode/worker/reports/admission.ts";
import type { ReportEmissionPort } from "../../mpep/christina-mode/worker/reports/emission.ts";
import type { ReportScope } from "../../mpep/christina-mode/worker/reports/ownership.ts";
import {
	HANDOFF_COMMAND, HANDOFF_NOTICE, openFrame, protect, reportBindingKey, reportLaunchKey,
	REPORT_HANDOFF, REPORT_NOTICE, REPORT_ORIGIN, REPORT_PROBE, type HandoffReply, type HandoffRequest, type ReportHello,
} from "../../mpep/christina-mode/worker/reports/protocol.ts";

const jiti = createJiti(import.meta.url, { fsCache: false, interopDefault: false });
const command = { message: "identical task", streamingBehavior: "followUp" };
type Route = (command: Record<string, unknown>, forward: (line: string) => void) => boolean;
type Peer = "both" | "origin only" | "old worker" | "no tool";

/** Keep the real private frames, report admission callbacks, take, verdict,
 * ownership and source bridge. No reader, process or filesystem is opened. */
async function pair(t: TestContext, peer: Peer = "both") {
	let route!: Route;
	const state = {
		instance: randomUUID(), attached: true, transport: true, archive: true, lease: true, epoch: 1,
		compacting: false, releasePending: false, blocked: false, holdTake: false, consume: false,
		fail: "", blockAfterRegister: false, write: "", pending: false, size: 0,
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
		visit(-1, state.size);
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
	const sealed = new Map<string, TerminalReport>();
	const saved = new Map<string, { state: string; grant: ReportGrant }>();
	const unread = new Map<string, { id: string }>();
	const acknowledged: string[] = [];
	const settlements = new Map<string, unknown>();
	const commits: string[] = [];
	const log: string[] = [];
	// Replace only storage and the low-level seal reader. The inbox owns
	// the actual receive transition, matching, witness and acknowledgement
	// call sites. No cleanup operation touches the host filesystem.
	await stub("storage/report-mailbox", "collectReport", (_slot: string, grant: ReportGrant) => {
		const terminal = sealed.get(grant.identity.reportId);
		if (terminal) return { terminal: { ...terminal }, seal: "memory-seal" };
	});
	const { ReportInbox } = await jiti.import<typeof import("../../mpep/christina-mode/storage/report-handoff.ts")>(
		"../../mpep/christina-mode/storage/report-handoff.ts",
	);
	const inbox: InstanceType<typeof ReportInbox> = Object.assign(Object.create(ReportInbox.prototype), {
		settlements, receipts: new Map(), roster: { nameOf: () => "memory" },
		register(binding: Pick<ReportIdentity, "workerId" | "sessionId" | "instanceId">) {
			const identity = { ...owner, ...binding, reportId: randomUUID() };
			const grant = { version: 1 as const, identity, key: randomBytes(32).toString("hex"), filePin: "file", slotPin: "slot" };
			grants.push(grant);
			saved.set(identity.reportId, { state: "waiting", grant });
			log.push("registered");
			if (state.blockAfterRegister) state.blocked = true;
			return grant;
		},
		verify: () => "memory",
		load(id: string) {
			const record = saved.get(id);
			if (record) return { record };
		},
		save(record: { state: string; grant: ReportGrant }) {
			if (record.state === "received" && state.fail === "received") throw new Error("received failure");
			saved.set(record.grant.identity.reportId, record);
			commits.push(record.state);
			return { record };
		},
		unread: {
			persist(events: { id: string }[]) {
				if (state.fail === "unread") throw new Error("unread failure");
				for (const event of events) unread.set(event.id, event);
				commits.push("unread");
			},
			readHandoff(_worker: string, id: string) {
				if (state.consume) unread.delete(id);
				return unread.get(id);
			},
		},
		acknowledge(identity: ReportIdentity) {
			assert.equal(saved.get(identity.reportId)?.state, "received");
			acknowledged.push(identity.reportId);
			saved.delete(identity.reportId);
		},
		cancelUndispatched(identity: ReportIdentity) { cancelled.push(identity.reportId); },
	});
	function receive(identity: ReportIdentity, expected?: TerminalReport["boundary"]) {
		let terminal: TerminalReport | undefined;
		const event = inbox.receive(identity, result => {
			terminal = result;
			return reportNotice(owner.workerId, result);
		}, expected);
		if (event && terminal) return { terminal, wake: () => assert.fail("unexpected wake") };
	}
	const scope: ReportScope = {
		...owner, store: {} as ReportScope["store"], inbox, current: () => true, attached: () => state.attached,
		captureOriginBranch: branch.pin, receiveReport: receive,
	};
	const lock = {
		generation: () => ({ activity: "lease", activityEpoch: state.epoch }),
		verifyCurrentOwnership: () => ({ ok: state.lease }),
	};
	const physical = captureReportOwner(scope, owner.workerId, "memory",
		lock as unknown as Parameters<typeof captureReportOwner>[3],
		() => meta as ReturnType<Parameters<typeof captureReportOwner>[4]>, () => true);
	const token = randomBytes(32).toString("hex");
	const launch = reportLaunchKey(token);
	const client = new ChristinaRpcClient("memory", []);
	const up: string[] = [];
	const down: string[] = [];
	const takes: string[] = [];
	const events: unknown[] = [];
	client.onEvent(event => events.push(event));
	let key!: Buffer;
	const deliver = (message: string) => client["handleLine"](JSON.stringify({
		type: "extension_ui_request", method: "notify", id: "memory", message,
	}));
	function notify(message: string) {
		if (message.startsWith(REPORT_NOTICE + HANDOFF_NOTICE)) up.push(message);
		else if (state.holdTake) takes.push(message);
		else deliver(message);
	}
	const proc = {
		exitCode: null, signalCode: null,
		stdin: {
			writable: true,
			write(line: string, callback: (error?: Error) => void) {
				const cmd = JSON.parse(line);
				if (cmd.type === "get_state") {
					const hello = openFrame(launch, "open", cmd[REPORT_PROBE]) as ReportHello;
					key = reportBindingKey(launch, hello);
					assert.equal(hello.origin, REPORT_ORIGIN);
					assert.equal(hello.handoff, peer === "origin only" ? undefined : REPORT_HANDOFF);
					route(cmd, output => {
						let { id } = JSON.parse(output);
						if (peer === "old worker") {
							const proof = protect(key, "ready:" + cmd.id, { ready: true, archive: physical.archive, origin: REPORT_ORIGIN });
							id = REPORT_NOTICE + cmd.id + ":" + proof;
						}
						client["handleLine"](JSON.stringify({
							type: "response", command: "get_state", id, success: true, data: { sessionId, sessionFile: meta.sessionFile },
						}));
					});
				} else {
					assert.equal(cmd.type, HANDOFF_COMMAND);
					const reply = openFrame(key, "handoff:down", cmd.frame) as HandoffReply;
					log.push(reply.kind);
					down.push(line);
					if (state.write === "throw") throw new Error("ambiguous partial write");
					if (state.write === "callback") callback(new Error("asynchronous failure"));
				}
				return state.write !== "backpressure";
			},
		},
	};
	Object.assign(client, {
		alive: true, proc, guardChannel: { token, admission: "registered", ready: true, offersReports: true },
		treeChannel: { proc, pages: { instanceId: state.instance, sessionId } }, abortQueue: { binding: { sessionId } },
	});
	const activity = {
		status: "idle", activeTools: new Set(), runStartedAt: undefined as number | undefined,
		checkingCompactionQueue: false, compactionQueueWarning: "", hasPendingAnswers: false, settlementPending: false,
	};
	const mutations = { size: 0 };
	const worker: ChristinaWorkerManager = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		client, activity, approvals: new Map(), interruption: {}, mutations, prompt: {}, compaction: {},
	});
	const allowed = (taking: boolean) => !state.blocked && worker["allowReportHandoff"](client, taking);
	const push = (line = down.shift()!) => {
		assert.ok(line);
		assert.equal(route(JSON.parse(line), () => assert.fail("private frame reached Pi")), true);
	};
	function pop(message = up.shift()!) {
		assert.ok(message);
		deliver(message);
		return message;
	}
	const readUp = (wire: string) => openFrame(key, "handoff:up", wire.slice((REPORT_NOTICE + HANDOFF_NOTICE).length)) as HandoffRequest;
	const encodeUp = (frame: object) => REPORT_NOTICE + HANDOFF_NOTICE + protect(key, "handoff:up", frame);
	const tool = { execute() {} };
	const capture = registerSubagentSources(tool);
	const runner = { getToolDefinition: () => peer === "no tool" ? undefined : tool };
	const session = { sessionManager: manager, extensionRunner: runner } as unknown as AgentSession;
	const ctx = {
		sessionManager: manager, isIdle: () => true, hasPendingMessages: () => state.pending,
		ui: { notify },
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
			observeSources: remember => {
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
	assert.equal(await client.negotiateReports(physical, undefined, peer === "origin only" ? undefined : allowed), true);
	const dispatch = client["reports"]!;
	assert.equal(dispatch.supportsOrigins, peer !== "no tool");
	assert.equal(dispatch.supportsHandoff, peer === "both");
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
			guard, complete: () => record(guard, {
				instanceId: "child", sessionId: "child-session", dispatchId: randomUUID(), runRef: "selector",
			}, () => unread),
			read: () => binding.readOrigin(guard), markRead: () => { unread = false; },
		};
	}
	function finish(identity: ReportIdentity, boundary: TerminalReport["boundary"] = "settled") {
		assert.equal(port.verdict(identity, boundary, "completed"), "terminal");
		assert.ok(port.current(identity));
		if (dispatch.supportsOrigins) assert.equal(port.current(identity), false);
		sealed.set(identity.reportId, { boundary, kind: "finished", text: "", elapsedSeconds: 1, completedAt: 1 });
	}
	function first() {
		const a = prepare().take();
		const source = child();
		source.complete();
		return {
			a, source, origin: source.read()!.origin,
			ask: () => binding.requestContinuation([source.guard]),
		};
	}
	function issue() {
		pop(); // request
		push(); // challenge
		pop(); // verified
		push(); // grant
	}
	return {
		parent, manager, binding, state, grants, cancelled, route, dispatch, port, client, worker, activity, mutations,
		prepare, child, finish, first, issue, key, meta, proc, deliver, push, pop, up, down, readUp, encodeUp, events,
		inbox, receive, sealed, commits, saved, acknowledged, settlements, unread, takes, log,
	};
}

async function settled(t: TestContext) {
	const h = await pair(t);
	const task = h.first();
	h.finish(task.a.identity);
	assert.ok(h.dispatch.collect("settled"));
	assert.equal(h.dispatch.matchOrigin(task.origin), "settled");
	return { ...h, ...task };
}

for (const order of ["take first", "recovery first", "consumed during receive", "confirmed after take", "followUp"] as const) {
	test("one receipt, independent take and sealed boundary: " + order, async t => {
		const h = await pair(t);
		h.state.holdTake = order !== "take first";
		const { a, origin, ask } = h.first();
		assert.equal(ask(), undefined, "an active assignment is not an independent round");
		h.finish(a.identity, order === "followUp" ? "followUp" : "settled");
		assert.equal(h.settlements.size, 1);
		assert.equal(h.dispatch.matchOrigin(origin), h.state.holdTake ? undefined : "active");
		ask(); h.pop();
		assert.equal(h.down.length, 0, "a local verdict alone is insufficient");
		h.state.consume = order === "consumed during receive";
		if (order === "take first") assert.ok(h.dispatch.collect("settled"));
		else h.receive(a.identity);
		assert.equal(h.settlements.size, 0);
		assert.deepEqual(h.commits, ["receiving", "unread", "received"]);
		const acknowledge = () => h.inbox.acknowledgeEvent("w1", [...h.unread.keys()][0]);
		if (!h.state.consume && order !== "confirmed after take") acknowledge();
		if (h.state.holdTake) {
			assert.equal(h.dispatch.matchOrigin(origin), undefined);
			ask(); h.pop();
			assert.equal(h.down.length, 0, "recovery cannot invent a take");
			h.deliver(h.takes[0]);
			h.deliver(h.takes[0]);
			assert.equal(h.dispatch.task, a.identity.reportId, "witness did not rewrite activity");
		}
		if (order === "confirmed after take") acknowledge();
		assert.deepEqual(h.acknowledged, [a.identity.reportId]);
		assert.equal(h.saved.size, 0);
		assert.equal(h.dispatch.collect("settled"), undefined);
		assert.equal(h.commits.length, 3);
		assert.equal(h.dispatch.matchOrigin(origin), order === "followUp" ? "active" : "settled");
		ask();
		if (order === "followUp") {
			h.pop();
			assert.equal(h.down.length, 0);
			assert.equal(h.grants.length, 1);
		} else {
			h.issue();
			assert.equal(h.grants.length, 2);
		}
	});
}

for (const failed of ["unread", "received"]) {
	test("no witness on partial commit: " + failed, async t => {
		const h = await pair(t);
		const { a, origin, ask } = h.first();
		h.finish(a.identity);
		assert.equal(h.receive(a.identity, "followUp"), undefined);
		assert.deepEqual(h.commits, []);
		h.state.fail = failed;
		assert.throws(() => h.receive(a.identity), /failure/);
		assert.equal(h.saved.get(a.identity.reportId)?.state, "receiving");
		assert.equal(h.unread.size, failed === "received" ? 1 : 0);
		assert.equal(h.dispatch.matchOrigin(origin), "active");
		ask(); h.pop();
		assert.equal(h.down.length, 0);
		h.state.fail = "";
		h.receive(a.identity);
		assert.equal(h.unread.size, 1);
		assert.equal(h.dispatch.matchOrigin(origin), "settled");
		ask(); h.issue();
		assert.equal(h.grants.length, 2);
	});
}

test("received alone, a foreign mailbox pin and a later replay cannot certify the original", async t => {
	const h = await pair(t);
	const { a, origin, ask } = h.first();
	h.finish(a.identity);
	const record = h.saved.get(a.identity.reportId)!;
	record.grant = { ...record.grant, filePin: "replacement" };
	h.receive(a.identity);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	h.receive(a.identity);
	ask(); h.pop();
	assert.equal(h.down.length, 0);
	assert.equal(h.commits.length, 3);
	h.dispatch.invalidate();
	assert.equal(h.settlements.size, 0);
});

for (const peer of ["origin only", "old worker", "no tool"] as const) {
	test("ordinary reports without bilateral handoff: " + peer, async t => {
		const h = await pair(t, peer);
		const a = h.prepare().take();
		h.finish(a.identity);
		assert.ok(h.dispatch.collect("settled"));
		assert.equal(h.settlements.size, 0);
		assert.equal(h.grants.length, 1);
		assert.equal(h.binding.requestContinuation([{}]), undefined);
		await assert.rejects(h.client.send({ type: HANDOFF_COMMAND }), /Reserved/);
		assert.equal(h.client.hasOutstandingRemoteRequests(), false);
	});
}

test("fixed batch, register before write, exact take, confirmation and one claim per actual round", async t => {
	const h = await pair(t);
	const { a, source, origin } = h.first();
	const second = h.child();
	second.complete();
	h.finish(a.identity);
	assert.ok(h.dispatch.collect("settled"));
	const request = (...guards: object[]) => h.binding.requestContinuation(guards);
	assert.equal(request({}), undefined);
	assert.equal(request(source.guard, source.guard), undefined);
	const handle = request(source.guard, second.guard)!;
	assert.equal(request(second.guard, source.guard), undefined);
	const message = { role: "custom" };
	assert.equal(handle.arm(message), false);
	const initial = h.pop();
	assert.equal(h.grants.length, 1);
	h.push();
	const proof = h.up[0];
	h.pop(h.encodeUp({ ...h.readUp(proof), challenge: randomUUID() }));
	h.pop(h.encodeUp({ ...h.readUp(proof), batchId: randomUUID() }));
	assert.equal(h.grants.length, 1);
	h.pop();
	const grant = h.down[0];
	assert.deepEqual(h.log, ["registered", "verify", "registered", "grant"]);
	assert.ok(!grant.includes(h.grants[1].key) && !grant.includes(origin.taskId));
	h.pop(proof); h.pop(initial);
	assert.equal(h.down.length, 1);
	h.push(); h.push(grant);
	assert.equal(handle.arm({ role: "user" }), false);
	assert.equal(handle.arm(message), true);
	assert.equal(handle.taken({ ...message }), false);
	assert.equal(handle.claim(message), undefined);
	assert.equal(h.dispatch.task, undefined);
	h.activity.status = "running";
	h.activity.runStartedAt = 1;
	assert.equal(handle.taken(message), true);
	assert.equal(handle.taken(message), false);
	const take = h.up[0];
	h.pop(h.encodeUp({ ...h.readUp(take), reportId: a.identity.reportId }));
	assert.equal(h.dispatch.task, undefined);
	h.pop();
	assert.equal(h.dispatch.task, h.grants[1].identity.reportId);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	assert.equal(handle.claim(message), undefined, "no claim without the private confirmation");
	h.pop(take);
	const ack = h.down[0];
	h.push(); h.push();
	assert.equal(handle.claim({ ...message }), undefined);
	const r2 = handle.claim(message)!;
	assert.equal(handle.claim(message), undefined);
	assert.notEqual(r2.grant.key, a.grant.key);
	assert.equal(h.port.current(a.identity), false);
	assert.equal(h.port.current(r2.identity), true);
	const late = h.child();
	late.complete();
	assert.equal(late.read()?.origin, origin);
	h.finish(r2.identity);
	h.activity.status = "idle";
	h.activity.runStartedAt = undefined;
	const next = request(late.guard)!;
	h.pop();
	assert.equal(h.down.length, 0, "R1 cannot settle R2");
	assert.ok(h.dispatch.collect("settled"));
	assert.equal(h.unread.size, 2);
	h.push(ack); h.push(grant); h.pop(take); h.pop(proof); h.pop(initial);
	assert.equal(h.down.length, 0);
	assert.equal(request(source.guard), undefined);
	assert.equal(handle.claim(message), undefined);
	assert.equal(h.grants.length, 2);
	request(late.guard); h.issue();
	assert.equal(h.grants.length, 3);
	assert.ok(next.arm({ role: "custom" }));
	assert.deepEqual(h.events, []);
	assert.equal(h.client.hasOutstandingRemoteRequests(), false);
});

for (const cut of ["throw", "callback", "backpressure", "grant lost", "take lost", "confirmation lost"]) {
	test("ambiguous " + cut + " neither reissues nor fences B", async t => {
		const h = await settled(t);
		const handle = h.ask()!;
		const request = h.pop();
		h.push();
		h.state.write = cut;
		const proof = h.pop();
		assert.equal(h.down.length, 1);
		const message = { role: "custom" };
		if (cut === "take lost" || cut === "confirmation lost") {
			h.push();
			assert.ok(handle.arm(message));
			assert.ok(handle.taken(message));
			if (cut === "confirmation lost") h.pop();
			assert.equal(handle.claim(message), undefined);
			handle.withdraw(); // Too late to prove non-delivery.
		}
		h.pop(proof); h.pop(request);
		assert.equal(h.log.filter(item => item === "grant").length, 1);
		assert.equal(h.grants.length, 2);
		assert.deepEqual(h.cancelled, []);
		assert.equal(h.client.hasOutstandingRemoteRequests(), false);
		const b = h.prepare();
		h.dispatch.started(b.id);
		const assignment = b.take();
		for (const late of h.up.splice(0)) h.pop(late);
		for (const late of h.down.splice(0)) h.push(late);
		assert.equal(handle.claim(message), undefined);
		assert.equal(h.dispatch.task, assignment.identity.reportId);
		assert.equal(h.dispatch.matchOrigin(h.origin), undefined);
		h.finish(assignment.identity);
		assert.ok(h.dispatch.collect("settled"));
		assert.equal(h.grants.length, 3);
		assert.equal(h.unread.size, 2);
		assert.equal(h.settlements.size, 0);
		assert.deepEqual(h.cancelled, []);
	});
}

test("a known refusal before write cancels only that registration", async t => {
	const h = await settled(t);
	h.ask(); h.pop(); h.push();
	h.state.blockAfterRegister = true;
	const proof = h.pop();
	h.pop(proof);
	assert.deepEqual(h.log, ["registered", "verify", "registered"]);
	assert.deepEqual(h.cancelled, [h.grants[1].identity.reportId]);
	assert.equal(h.settlements.size, 0);
});

test("only a definitive, unclaimed withdrawal can retire a delivered grant", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.pop(); h.push(); h.pop();
	const grant = h.down[0];
	h.push();
	const message = { role: "custom" };
	assert.ok(handle.arm(message));
	handle.withdraw();
	const unused = h.pop();
	h.pop(unused); h.push(grant);
	assert.equal(handle.taken(message), false);
	assert.equal(h.settlements.size, 0);
	assert.deepEqual(h.cancelled, [h.grants[1].identity.reportId]);
});

test("a held B preflight outranks a delayed verification; only withdrawal reopens A", async t => {
	const h = await settled(t);
	h.ask(); h.pop(); h.push();
	const b = h.prepare("followUp");
	h.pop();
	assert.equal(h.grants.length, 2, "ordinary A and B only");
	assert.equal(h.ask(), undefined);
	assert.equal(h.dispatch.matchOrigin(h.origin), "settled");
	h.binding.withdrawn(b.message);
	assert.deepEqual(h.cancelled, [h.grants[1].identity.reportId]);
	const handle = h.ask()!;
	h.issue();
	const message = { role: "custom" };
	assert.ok(handle.arm(message));
	const c = h.prepare();
	h.dispatch.started(c.id);
	assert.equal(handle.taken(message), false);
	assert.equal(h.source.read()?.origin, h.origin);
	assert.equal(h.dispatch.matchOrigin(h.origin), "settled");
	h.binding.withdrawn(c.message);
	assert.ok(handle.taken(message));
	h.pop(); h.push();
	assert.equal(handle.claim(message)?.identity.reportId, h.grants[2].identity.reportId);
});

test("B take displaces A even if A's ordinary receipt arrives last", async t => {
	const h = await pair(t);
	h.state.holdTake = true;
	const { a, origin } = h.first();
	h.finish(a.identity);
	h.receive(a.identity);
	const b = h.prepare().take();
	const child = h.child();
	child.complete();
	h.deliver(h.takes[1]);
	h.deliver(h.takes[0]);
	assert.equal(h.dispatch.task, b.identity.reportId);
	assert.equal(h.dispatch.matchOrigin(origin), undefined);
	h.finish(b.identity);
	assert.ok(h.dispatch.collect("settled"));
	h.binding.requestContinuation([child.guard]); h.issue();
	assert.equal(h.grants.length, 3);
});

test("branch replacement discards control frames without disabling B", async t => {
	const h = await settled(t);
	h.ask();
	const request = h.pop();
	h.push(); h.pop();
	h.binding.branch();
	h.push(); h.pop(request);
	assert.equal(h.dispatch.supportsHandoff, true);
	assert.equal(h.settlements.size, 0);
	assert.equal(h.source.read(), undefined);
	const b = h.prepare().take();
	assert.equal(h.dispatch.task, b.identity.reportId);
});

test("worker rechecks original tokens, queue, reservation and empty mailbox at the boundary", async t => {
	const h = await settled(t);
	h.state.compacting = true;
	assert.equal(h.ask(), undefined);
	h.state.compacting = false;
	h.state.pending = true;
	assert.equal(h.ask(), undefined);
	h.state.pending = false;
	const handle = h.ask()!;
	h.issue();
	const message = { role: "custom" };
	h.state.size = 1;
	assert.equal(handle.arm(message), false);
	h.state.size = 0;
	assert.ok(handle.arm(message));
	h.source.markRead();
	assert.equal(handle.taken(message), false);
	assert.equal(h.up.length, 0);
	assert.equal(h.dispatch.task, undefined);
});

test("stale request must pass a fresh live source challenge", async t => {
	const h = await settled(t);
	h.ask();
	h.source.markRead();
	h.pop(); h.push();
	assert.equal(h.up.length, 0);
	assert.equal(h.grants.length, 1);
});

test("parked assignment and missing source never request another report", async t => {
	const h = await pair(t);
	const { a, ask } = h.first();
	h.state.compacting = true;
	assert.equal(h.port.verdict(a.identity, "settled", "completed"), "waiting");
	h.state.compacting = false;
	assert.equal(ask(), undefined);
	assert.equal(h.up.length, 0);
	assert.equal(h.port.current(a.identity), true);
});

test("detached foreground and manager reservations deny issuance; same live reattachment can recheck", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.state.attached = false;
	h.pop();
	assert.equal(h.down.length, 0);
	h.state.attached = true;
	for (const block of [
		{ mutations: { size: 1 } }, { activeRequests: 1 }, { navigation: { phase: "busy" } },
		{ idleRelease: {} }, { activeShutdownPromise: {} }, { prompt: { inflight: {} } },
		{ compaction: { pending: true } }, { relays: { busy: true } }, { approvals: new Map([["memory", {}]]) },
	]) {
		const previous = Object.fromEntries(Object.keys(block).map(key => [key, Reflect.get(h.worker, key)]));
		Object.assign(h.worker, block);
		h.ask(); h.pop();
		assert.equal(h.down.length, 0);
		Object.assign(h.worker, previous);
	}
	for (const block of [
		{ status: "stalled" }, { status: "waiting_answer" }, { status: "running" }, { hasPendingAnswers: true },
		{ settlementPending: true }, { checkingCompactionQueue: true }, { compactionQueueWarning: "blocked" },
	]) {
		const original = { ...h.activity };
		Object.assign(h.activity, block);
		h.ask(); h.pop();
		assert.equal(h.down.length, 0);
		Object.assign(h.activity, original);
	}
	h.ask(); h.pop(); h.push();
	h.state.attached = false;
	h.pop();
	assert.equal(h.grants.length, 1);
	h.state.attached = true;
	h.ask(); h.issue();
	assert.ok(handle.arm({ role: "custom" }));
});

for (const cause of ["lease", "generation", "release", "archive", "front branch", "worker instance", "disconnect"]) {
	test("no late authority after " + cause, async t => {
		const h = await settled(t);
		const handle = h.ask()!;
		h.pop();
		if (cause === "lease") h.state.lease = false;
		if (cause === "generation") h.state.epoch++;
		if (cause === "release") h.state.releasePending = true;
		if (cause === "archive") h.state.archive = false;
		if (cause === "front branch") {
			h.parent.appendCustomEntry("memory");
			h.parent.resetLeaf();
		}
		if (cause === "worker instance") h.state.instance = randomUUID();
		if (cause === "disconnect") h.client["handleClose"](null);
		h.push();
		if (h.up.length) h.pop();
		assert.equal(h.grants.length, 1);
		assert.equal(handle.arm({ role: "custom" }), false);
		assert.equal(h.down.length, 0);
	});
}

test("pipe loss after confirmation does not revoke an already claimed writer or allocate a retry", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.issue();
	const message = { role: "custom" };
	assert.ok(handle.arm(message));
	assert.ok(handle.taken(message));
	h.pop(); h.push();
	const assignment = handle.claim(message)!;
	h.client["handleClose"](null);
	h.state.transport = false;
	assert.equal(h.settlements.size, 0);
	assert.equal(h.port.current(assignment.identity), true);
	h.finish(assignment.identity);
	assert.ok(h.receive(assignment.identity));
	assert.equal(h.unread.size, 2);
	assert.equal(h.grants.length, 2);
	assert.deepEqual(h.cancelled, []);
});

test("a started B cannot erase delayed A evidence or give A the B activity cursor", async t => {
	const h = await pair(t);
	h.state.holdTake = true;
	const first = h.prepare();
	h.dispatch.started(first.id);
	const a = first.take();
	const child = h.child();
	child.complete();
	const origin = child.read()!.origin;
	h.finish(a.identity);
	h.receive(a.identity);
	const b = h.prepare();
	h.dispatch.started(b.id);
	h.deliver(h.takes[0]);
	assert.equal(h.dispatch.matchOrigin(origin), "settled");
	assert.equal(h.dispatch.task, undefined);
	assert.equal(h.binding.requestContinuation([child.guard]), undefined);
	h.binding.withdrawn(b.message);
	h.deliver(h.takes[1]);
	h.binding.requestContinuation([child.guard]);
	h.issue();
	assert.equal(h.grants.length, 3);
});

test("explicitly drained B retires a missing earlier take but does not cancel the earlier mailbox", async t => {
	const h = await pair(t);
	h.state.holdTake = true;
	const a = h.prepare().take();
	h.finish(a.identity);
	h.state.holdTake = false;
	const b = h.first();
	h.finish(b.a.identity);
	assert.ok(h.dispatch.collect("settled"));
	assert.equal(h.settlements.size, 0);
	b.ask(); h.issue();
	assert.ok(h.receive(a.identity));
	assert.equal(h.grants.length, 3);
	assert.deepEqual(h.cancelled, []);
});

test("a read between verification and grant delivery retires that exact unused slot", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.pop(); h.push(); h.pop();
	h.source.markRead();
	h.push();
	assert.equal(handle.arm({ role: "custom" }), false);
	assert.deepEqual(h.cancelled, []);
	h.pop();
	assert.deepEqual(h.cancelled, [h.grants[1].identity.reportId]);
});

test("withdrawal races grant delivery: no cancellation until the exact unused ticket is witnessed", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.pop(); h.push(); h.pop();
	handle.withdraw();
	for (const notice of h.up.splice(0)) h.pop(notice);
	assert.deepEqual(h.cancelled, []);
	h.push();
	assert.equal(handle.arm({ role: "custom" }), false);
	h.pop();
	assert.deepEqual(h.cancelled, [h.grants[1].identity.reportId]);
});

test("a lost reply cannot promote the wrong message or release a taken registration", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	let changes = 0;
	const off = handle.onChange(() => changes++);
	h.issue();
	const message = { role: "custom" };
	assert.ok(handle.arm(message));
	assert.equal(changes, 1);
	assert.ok(handle.taken(message));
	const taken = h.pop();
	h.pop(taken);
	const ack = JSON.parse(h.down[0]);
	const body = openFrame(h.key, "handoff:down", ack.frame) as HandoffReply;
	h.push(JSON.stringify({ ...ack, frame: protect(h.key, "handoff:down", { ...body, reportId: randomUUID() }) }));
	assert.equal(handle.claim(message), undefined);
	assert.equal(changes, 1);
	h.push(); h.push();
	assert.equal(changes, 2);
	off();
	assert.ok(handle.claim(message));
	assert.equal(handle.claim(message), undefined);
	assert.deepEqual(h.cancelled, []);
});

test("old validation and challenge cannot cross a B reservation and overwrite fresh consent", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.pop();
	const oldChallenge = h.down[0];
	h.push();
	const b = h.prepare("followUp");
	h.binding.withdrawn(b.message);
	h.pop();
	assert.equal(h.down.length, 0, "delayed verification was superseded by B");
	h.ask(); h.pop(); h.push(); h.pop();
	h.push(oldChallenge);
	assert.equal(h.up.length, 0);
	h.push();
	assert.ok(handle.arm({ role: "custom" }));
	assert.equal(h.log.filter(action => action === "grant").length, 1);
});

test("withdrawal before delayed verification cannot allocate a slot", async t => {
	const h = await settled(t);
	const handle = h.ask()!;
	h.pop(); h.push();
	handle.withdraw();
	h.pop(h.up.pop()!);
	h.pop();
	assert.equal(h.grants.length, 1);
	assert.deepEqual(h.cancelled, []);
});

test("a pre-existing received record is not a live settlement even with a matching take", async t => {
	const h = await pair(t);
	const { a, ask, origin } = h.first();
	h.finish(a.identity);
	h.saved.get(a.identity.reportId)!.state = "received";
	h.receive(a.identity);
	assert.equal(h.dispatch.matchOrigin(origin), "active");
	assert.deepEqual(h.commits, []);
	ask(); h.pop();
	assert.equal(h.grants.length, 1);
	assert.equal(h.down.length, 0);
});

test("one handoff cannot enable plaintext, bypass the private route or cross an instance change", async t => {
	const h = await settled(t);
	await assert.rejects(h.client.send({ type: HANDOFF_COMMAND }), /Reserved/);
	assert.equal(h.route({ type: "prompt", ...command }, () => assert.fail("unprotected prompt")), true);
	h.pop(REPORT_NOTICE + HANDOFF_NOTICE + "bad-frame");
	h.push(JSON.stringify({ type: HANDOFF_COMMAND, frame: "bad-frame" }));
	assert.equal(h.dispatch.supportsHandoff, true);
	h.ask(); h.pop(); h.push();
	Object.assign(h.client["treeChannel"]!.pages!, { instanceId: randomUUID() });
	h.pop();
	assert.equal(h.dispatch.supportsHandoff, false);
	assert.throws(() => h.dispatch.prepare("req-3", command));
	assert.equal(h.grants.length, 1);
	assert.deepEqual(h.events, []);
});
