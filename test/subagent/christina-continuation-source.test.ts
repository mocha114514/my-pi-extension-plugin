import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
	SessionManager, type AgentSession, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { bindSubagentSources } from "../../mpep/shared/subagent-continuation.ts";
import type { SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";
import { terminalResultMeta } from "../../mpep/subagent/mailbox/result.ts";
import { committedRunRef } from "../../mpep/subagent/mailbox/run-ref.ts";
import type { Instance, InstanceMeta } from "../../mpep/subagent/pool.ts";
import type { InstanceLease } from "../../mpep/subagent/storage/lease.ts";

// Load the producer separately from the observer, as Pi does for package entries.
const jiti = createJiti(import.meta.url, { fsCache: false, interopDefault: false });
const { InstancePool, emptyUsage } = await jiti.import<typeof import("../../mpep/subagent/pool.ts")>(
	"../../mpep/subagent/pool.ts",
);

type Pool = InstanceType<typeof InstancePool>;
type Tool = {
	name: string;
	execute(...args: unknown[]): Promise<{ details: { runRef: string; status: string } }>;
};
type Hook = (event: object, context: ExtensionContext) => void | Promise<void>;

/** Keep the real tool, reservation, run references, generation and delivery.
 * Only a synthetic warm client and memory-backed commit points exist here. */
async function fixture(t: TestContext) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const manager = SessionManager.inMemory("/synthetic");
	const ctx = {
		cwd: "/synthetic", hasUI: false, mode: "rpc", sessionManager: manager, modelRegistry: {},
	} as unknown as ExtensionContext;
	const notices: { text: string; guard: SubagentNoticeGuard; completed: boolean }[] = [];
	const state = { task: "A", failVerify: false, failCommit: false, interruptWrite: false, readOnCommit: false };
	const noop = () => {};
	async function stub(path: string, name: string, replacement: (...args: never[]) => unknown) {
		const module = await jiti.import<Record<string, typeof replacement>>("../../mpep/" + path + ".ts");
		t.mock.method(module, name, replacement);
	}
	await stub("manager/preferences", "isPluginEnabled", () => true);
	await stub("subagent/agents/reset-command", "registerSubagentResetCommand", noop);
	await stub("subagent/agents/preset-files", "seedPresets", noop);
	await stub("subagent/agents/catalog", "discoverAgents", () => [
		{ name: "worker", description: "Synthetic resident worker", stallTimeoutSeconds: 5 },
	]);
	await stub("subagent/storage/paths", "ensureSubagentDirs", noop);
	await stub("subagent/storage/paths", "mainSessionIdentity", () => ({
		kind: "memory", path: "memory", sessionId: manager.getSessionId(),
	}));
	await stub("subagent/lifecycle/runner", "attachRunner", () => noop);
	await stub("subagent/delete-approval/broker", "registerDeleteApprovalTool", () => ({
		openRun: () => ({ hasPending: () => false, close: noop }), closeAll: noop,
	}));
	await stub("subagent/delivery/notices", "installSubagentNotices", () => ({
		queue(text: string, guard: SubagentNoticeGuard, completed = false) { notices.push({ text, guard, completed }); },
		clear: noop,
	}));
	await stub("subagent/mailbox/dispatch", "commitDispatch", (owner: Pool, item: Instance, next: InstanceMeta) => {
		assert.ok(item.starting && owner["activeStartups"].has(item));
		if (state.failCommit) throw new Error("commit failed");
		owner["finishDispatchCommit"](item, { ...next, dispatchId: randomUUID(), runStartedAt: Date.now() });
	});
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk", () => []);
	t.mock.method(InstancePool.prototype, "retire", noop);
	const { default: extension } = await jiti.import<typeof import("../../mpep/subagent/index.ts")>(
		"../../mpep/subagent/index.ts",
	);
	const hooks = new Map<string, Hook>();
	let tool!: Tool;
	extension({
		on(name: string, hook: Hook) { hooks.set(name, hook); },
		registerTool(value: Tool) { if (value.name === "subagent") tool = value; },
	} as unknown as ExtensionAPI);
	await hooks.get("session_start")!({}, ctx);
	t.after(() => hooks.get("session_shutdown")!({}, ctx));
	const pool = recover.mock.calls[0].this as Pool;

	let emit!: (event: object) => void;
	let warn!: (signal: AbortSignal) => void;
	let promptId!: string;
	const client = {
		alive: true,
		async verifySession() {
			if (state.failVerify) throw new Error("verify failed");
			return "memory";
		},
		onEvent(listener: typeof emit) { emit = listener; return noop; },
		onExit: () => noop,
		getState: async () => ({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 }),
		prompt: t.mock.fn(async (_task: string, options: { promptId: string; onStartUnconfirmed: typeof warn }) => {
			promptId = options.promptId;
			warn = options.onStartUnconfirmed;
			return { disposition: "started" };
		}),
	};
	const item: Instance = {
		dir: "memory", displayItems: [], usage: emptyUsage(), finalOutput: "",
		client: client as unknown as Instance["client"],
		meta: {
			id: "worker-memory", agent: "worker", cwd: ctx.cwd, task: "previous",
			sessionId: randomUUID(), dispatchId: randomUUID(), status: "kept", unread: false,
			createdAt: 1, updatedAt: 1, runStartedAt: 1,
		},
	};
	pool["instances"].set(item.meta.id, item);
	pool["leases"].set(item, {} as InstanceLease);
	pool["requireLease"] = () => pool["leases"].get(item)!;
	pool["assertLiveMailbox"] = () => item.meta;
	pool["persistMeta"] = (_item, _lease, meta = item.meta) => meta;
	pool.assertWarmResumeSource = noop;
	const finish = t.mock.method(pool, "finishDelivery", (target: Instance, result: Parameters<Pool["finishDelivery"]>[1]) => {
		if (state.interruptWrite) {
			target.delivery!.cancel.abort();
			throw new Error("uncommitted mailbox");
		}
		target.meta = terminalResultMeta(target.meta, result);
		target.finalOutput = result.output ?? "";
		if (state.readOnCommit) pool.markRead(target);
	});
	const query = t.mock.method(pool.runs, "query");
	const pins: { ref?: string; reserved: boolean }[] = [];
	const requireRun = pool.runs.require.bind(pool.runs);
	pool.runs.require = (target, ref) => {
		pins.push({ ref, reserved: pool["activeStartups"].has(target) });
		return requireRun(target, ref);
	};

	// Task ownership stays private to this observer. The producer never sees A or B.
	const runner = { getToolDefinition: (name: string) => name === "subagent" ? tool : undefined };
	const session = { sessionManager: manager, extensionRunner: runner } as unknown as AgentSession;
	const tasks = new WeakMap<object, string>();
	const remember = t.mock.fn((token: object) => { tasks.set(token, state.task); return true; });
	const resolve = t.mock.fn((context: ExtensionContext) => context === ctx ? session : undefined);
	const bind = () => {
		const observer = bindSubagentSources(session, resolve, remember);
		assert.ok(observer);
		t.after(() => observer.dispose());
		return observer;
	};
	const ref = () => committedRunRef(pool.sessionKey, item.meta)!;
	return {
		pool, item, tool, ctx, manager, runner, session, tasks, remember, resolve, bind,
		state, notices, ref, pins, query, finish, prompt: client.prompt,
		warn: (signal: AbortSignal) => warn(signal),
		report: (message: string) => emit({ type: "mpep_subagent_report", promptId, message }),
		start(receiver = tool, context = ctx) {
			const args = { instance: item.meta.id, runRef: ref(), task: "synthetic child task" };
			return receiver.execute("dispatch", args, undefined, undefined, context);
		},
		async settle() {
			await flush();
			emit({ type: "agent_start" });
			emit({ type: "agent_end", messages: [{
				role: "assistant", stopReason: "stop", content: [{ type: "text", text: "private output" }],
			}] });
			emit({ type: "agent_settled", aborted: false });
			for (let i = 0; i < 2; i++) {
				t.mock.timers.tick(500);
				await flush();
			}
			await item.runPromise;
		},
	};
}

test("the invocation captures A; only the committed unread delivery exposes its immutable selector", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	const previous = h.ref();
	const starting = h.start();
	assert.equal(h.remember.mock.callCount(), 1);
	assert.equal(h.item.starting, true);
	assert.ok(h.pool["activeStartups"].has(h.item));
	assert.equal(h.ref(), previous);
	h.state.task = "B";
	const { details } = await starting;
	assert.equal(details.runRef, h.ref());
	assert.notEqual(details.runRef, previous);
	assert.deepEqual(h.pins, [
		{ ref: previous, reserved: false },
		{ ref: details.runRef, reserved: false },
	]);
	assert.equal(h.query.mock.callCount(), 0);
	assert.equal(h.notices.length, 0);
	assert.equal(h.finish.mock.callCount(), 0);

	const warning = new AbortController();
	h.warn(warning.signal);
	assert.equal(observer.read(h.notices[0].guard), undefined);
	warning.abort();
	await h.settle();
	assert.equal(h.finish.mock.callCount(), 1);
	assert.equal(h.notices.length, 2);
	const { guard, text } = h.notices[1];
	assert.equal(guard.key, h.notices[0].guard.key);
	assert.equal(observer.read(h.notices[0].guard), undefined);
	assert.equal(observer.read({ ...guard }), undefined);
	assert.deepEqual(Object.keys(guard).sort(), ["event", "isLive", "key"]);
	assert.equal(guard.event?.eventType, "completion");
	assert.equal(guard.event?.runRef, details.runRef);
	assert.ok(text.includes(details.runRef));
	assert.doesNotMatch(text, /private output|synthetic child task/);
	const source = observer.read(guard);
	assert.ok(source && Object.isFrozen(source) && Object.isFrozen(source.token));
	assert.deepEqual(source, {
		token: {}, instanceId: h.item.meta.id, sessionId: h.item.meta.sessionId,
		dispatchId: h.item.meta.dispatchId, runRef: details.runRef,
	});
	assert.equal(h.tasks.get(source.token), "A");
	assert.equal(observer.read(guard), source);
	assert.equal(h.remember.mock.callCount(), 1);
	assert.equal(h.item.finalOutput, "private output");
	assert.equal(h.item.meta.unread, true);
	h.pool.markRead(h.item);
	guard.isLive = () => true;
	assert.equal(observer.read(guard), undefined);
});

test("nested supplements and silence reminders neither expose an origin nor claim completion", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	const { details } = await h.start();
	await flush();
	h.report("private supplement");
	t.mock.timers.tick(5_000);
	await flush();
	assert.deepEqual(h.notices.map(row => row.guard.event?.eventType), ["report", "stall"]);
	for (const row of h.notices) {
		assert.equal(row.completed, false);
		assert.equal(row.guard.event?.runRef, details.runRef);
		assert.equal(observer.read(row.guard), undefined);
	}
	assert.equal(h.finish.mock.callCount(), 0);
	await h.settle();
	assert.equal(h.notices[1].guard.isLive(), false);
	assert.deepEqual(h.notices.map(row => row.completed), [false, false, true]);
	assert.equal(observer.read(h.notices[0].guard), undefined);
	assert.equal(observer.read(h.notices[2].guard)?.runRef, details.runRef);
});

test("failed readiness or commit never binds the old mailbox or leaves a startup reserved", async t => {
	const h = await fixture(t);
	h.bind();
	const previous = h.ref();
	h.state.failVerify = true;
	await assert.rejects(h.start(), /verify failed/);
	h.state.failVerify = false;
	h.state.failCommit = true;
	await assert.rejects(h.start(), /commit failed/);
	assert.equal(h.ref(), previous);
	assert.equal(h.item.delivery, undefined);
	assert.equal(h.pool["activeStartups"].has(h.item), false);
	assert.equal(h.item.starting, false);
	assert.deepEqual(h.pins.map(pin => pin.ref), [previous, previous]);
	assert.equal(h.query.mock.callCount(), 0);
	assert.equal(h.prompt.mock.callCount(), 0);
	assert.equal(h.notices.length, 0);
});

test("an interrupted terminal write cannot publish a completion", async t => {
	const h = await fixture(t);
	h.bind();
	h.state.interruptWrite = true;
	await h.start();
	await h.settle();
	assert.equal(h.finish.mock.callCount(), 1);
	assert.equal(h.item.meta.unread, false);
	assert.equal(h.notices.length, 0);
});

test("a lease replaced while the prompt runs cannot be adopted at completion", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	await h.start();
	h.pool["leases"].set(h.item, {} as InstanceLease);
	await h.settle();
	assert.equal(h.item.meta.unread, true);
	assert.equal(h.notices.length, 1);
	assert.ok(h.notices[0].guard.isLive());
	assert.equal(observer.read(h.notices[0].guard), undefined);
});

test("a result read during mailbox publication never acquires a source", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	h.state.readOnCommit = true;
	await h.start();
	await h.settle();
	// The recorder sees the ordinary guard before the real queue filters it.
	const { guard } = h.notices[0];
	assert.equal(guard.isLive(), false);
	h.item.meta.unread = true;
	assert.equal(guard.isLive(), true);
	assert.equal(observer.read(guard), undefined);
});

test("a new dispatch on the same resident client gets its own source and cancellation fence", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	await h.start();
	await h.settle();
	const old = h.notices[0].guard;
	const first = observer.read(old)!;
	h.pool.markRead(h.item);
	assert.equal(h.item.meta.status, "awaiting_decision");
	h.state.task = "B";
	await h.start();
	await h.settle();
	const next = h.notices[1].guard;
	const second = observer.read(next)!;
	assert.notEqual(first.runRef, second.runRef);
	assert.notEqual(first.token, second.token);
	assert.equal(h.tasks.get(second.token), "B");
	assert.equal(observer.read(old), undefined);
	h.item.delivery!.cancel.abort();
	assert.equal(observer.read(next), undefined);
});

for (const change of ["named instance", "lease", "holding", "delivery", "child session", "dispatch"] as const) {
	test("a matching notice key cannot survive replacement of the original " + change, async t => {
		const h = await fixture(t);
		const observer = h.bind();
		await h.start();
		await h.settle();
		const { item, pool } = h;
		const { guard } = h.notices[0];
		assert.ok(observer.read(guard));
		switch (change) {
			case "named instance": pool["instances"].set(item.meta.id, { ...item }); break;
			case "lease": pool["leases"].set(item, {} as InstanceLease); break;
			case "holding": pool.runs.forget(item); break;
			case "delivery": item.delivery = { ...item.delivery! }; break;
			case "child session": item.meta = { ...item.meta, sessionId: randomUUID() }; break;
			case "dispatch": item.meta.dispatchId = randomUUID(); break;
		}
		guard.isLive = () => true;
		assert.equal(observer.read(guard), undefined);
	});
}

test("a copied tool or a foreign runner sharing manager and registry cannot capture an origin", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	const other = { ...h.ctx };
	const foreign = { sessionManager: h.manager, extensionRunner: { ...h.runner } } as unknown as AgentSession;
	h.resolve.mock.mockImplementation(context => context === other ? foreign : h.session);
	await h.start(h.tool, other);
	await h.settle();
	h.pool.markRead(h.item);
	h.item.meta.status = "kept";
	await h.start({ ...h.tool });
	await h.settle();
	assert.equal(h.remember.mock.callCount(), 0);
	assert.equal(h.notices.length, 2);
	for (const { guard } of h.notices) assert.equal(observer.read(guard), undefined);
});

test("recheck the exact parent runner, definition, execute, archive and binding on every read", async t => {
	const h = await fixture(t);
	const observer = h.bind();
	await h.start();
	await h.settle();
	const { guard } = h.notices[0];
	const read = () => observer.read(guard);
	assert.ok(read());
	const replace = (object: object, key: string, value: unknown) => {
		const prior = Object.getOwnPropertyDescriptor(object, key);
		Object.defineProperty(object, key, { configurable: true, value });
		assert.equal(read(), undefined, key);
		if (prior) Object.defineProperty(object, key, prior);
		else Reflect.deleteProperty(object, key);
	};
	replace(h.session, "extensionRunner", { ...h.runner });
	replace(h.runner, "getToolDefinition", () => ({ ...h.tool }));
	replace(h.tool, "execute", () => assert.fail("unexpected execution"));
	const header = h.manager.getHeader();
	replace(h.manager, "getHeader", () => ({ ...header }));
	replace(h.manager, "getSessionFile", () => "other");
	assert.ok(read());
	const replacement = h.bind();
	assert.equal(read(), undefined);
	assert.equal(replacement.read(guard), undefined);
});

for (const mode of ["unbound", "declined", "capture", "pin", "completion", "read"] as const) {
	test("ordinary dispatch and notice survive absent or failing observation: " + mode, async t => {
		const h = await fixture(t);
		const observer = mode === "unbound" ? undefined : h.bind();
		const fail = () => { throw new Error("observer unavailable"); };
		if (mode === "declined") h.remember.mock.mockImplementation(() => false);
		if (mode === "capture") h.remember.mock.mockImplementation(fail);
		if (mode === "pin") {
			const original = h.pool["assertLiveMailbox"];
			h.pool["assertLiveMailbox"] = (...args) => h.item.delivery ? fail() : original.apply(h.pool, args);
		}
		const { details } = await h.start();
		assert.equal(details.status, "running");
		assert.equal(details.runRef, h.ref());
		if (mode === "completion") h.resolve.mock.mockImplementation(fail);
		await h.settle();
		assert.equal(h.prompt.mock.callCount(), 1);
		assert.equal(h.finish.mock.callCount(), 1);
		assert.equal(h.item.meta.unread, true);
		assert.equal(h.notices.length, 1);
		const { guard, text } = h.notices[0];
		assert.ok(guard.isLive() && text.includes(details.runRef));
		if (mode === "read") {
			assert.ok(observer!.read(guard));
			h.pool["assertLiveMailbox"] = fail;
		}
		assert.equal(observer?.read(guard), undefined);
		assert.ok(guard.isLive());
		if (mode === "unbound" || mode === "declined" || mode === "capture") assert.equal(h.pins.length, 1);
	});
}
