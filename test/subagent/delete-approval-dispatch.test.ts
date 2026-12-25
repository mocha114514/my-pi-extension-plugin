import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
	createExtensionRuntime, ExtensionRunner,
	type Extension, type ModelRegistry, type SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	DELETE_RELAY_END_PREFIX, decodeDeleteDecision, decodeDeleteRelay, encodeDeleteRequest,
} from "../../mpep/shared/delete-approval.ts";
import {
	DeleteApprovalBroker, type DeleteApprovalOwnership,
} from "../../mpep/subagent/delete-approval/broker.ts";
import { DeleteApprovalRelay } from "../../mpep/subagent/delete-approval/relay.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import { committedRunRef } from "../../mpep/subagent/mailbox/run-ref.ts";
import type { Instance, InstancePool } from "../../mpep/subagent/pool.ts";
import type { RpcEvent, RpcSubprocess, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/rpc/client.ts";

// Pi handles the extension lifecycle and wraps the select. Only a fake local
// channel connects it to the actual dispatcher and broker. There is no writer,
// tool implementation, mailbox, background service or external agent.
function fixture(t: TestContext, relay?: DeleteApprovalRelay) {
	const events = new Set<(event: RpcEvent) => void>();
	const exits = new Set<(code: number | null) => void>();
	const writes: RpcUIResponse[] = [];
	let handler: RpcUIRequestHandler | undefined;
	const submission = Promise.withResolvers<{ disposition: string }>();
	const client = {
		alive: true,
		prompt: () => submission.promise,
		stderrText: () => "",
		onEvent(callback: (event: RpcEvent) => void) {
			events.add(callback);
			return () => events.delete(callback);
		},
		onExit(callback: (code: number | null) => void) {
			exits.add(callback);
			return () => exits.delete(callback);
		},
		onUIRequest(callback: RpcUIRequestHandler) {
			handler = callback;
			return () => { if (handler === callback) handler = undefined; };
		},
	};
	const instance = {
		meta: { id: "resident", sessionId: "session", agent: "fixture", dispatchId: "one", status: "running" },
		client: client as unknown as RpcSubprocess, displayItems: [],
	} as unknown as Instance;
	let ownership: DeleteApprovalOwnership = "owned";
	let probes = 0;
	const pool = {
		sessionKey: "memory",
		ownershipState() { probes++; return ownership; },
		observePromptEnd() {},
		metaWithRunTiming: () => instance.meta,
	} as unknown as InstancePool;
	let active = pool;
	const generations = new WeakMap([[instance, 1]]);
	const broker = new DeleteApprovalBroker(() => {}, undefined, relay);
	const dispatch = createRunDispatcher({
		activePool: () => active, deleteApprovals: broker, generations,
		needsReap: new WeakSet(), pendingPrompts: new WeakSet(), queueNotice() {},
	});
	const jobs: Promise<unknown>[] = [];
	const handlers: Extension["handlers"] = new Map();
	for (const type of ["agent_start", "turn_start", "tool_execution_start"] as const) {
		handlers.set(type, [async event => {
			for (const callback of [...events]) callback(event as RpcEvent);
		}]);
	}
	const runner = new ExtensionRunner(
		[{ path: "<synthetic>", handlers } as Extension], createExtensionRuntime(), "/fixture",
		{ getSessionId: () => "session" } as SessionManager, {} as ModelRegistry,
	);
	runner.setUIContext({
		...runner.getUIContext(),
		select: (title, options) => new Promise(resolve => {
			const respond = (response: RpcUIResponse) => {
				writes.push(response);
				resolve("value" in response ? response.value : undefined);
				return true;
			};
			// Mirror the RPC fallback for an unclaimed select.
			if (!handler?.({ method: "select", title, options }, respond)) respond({ cancelled: true });
		}),
	}, "rpc");
	async function begin() {
		dispatch(instance, false, "inert", pool);
		jobs.push(instance.runPromise!);
		await runner.emit({ type: "agent_start" });
		await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
	}
	const start = (toolCallId: string) => runner.emit({
		type: "tool_execution_start", toolCallId, toolName: "fixture", args: {},
	});
	const message = (toolCallId: string) => encodeDeleteRequest({
		toolCallId, toolName: "fixture", cwd: "/fixture", command: "synthetic", reasons: ["fixture"], arguments: {},
	});
	const request = (id: string) => runner.getUIContext().select(message(id), ["deny", "approve"]);
	t.after(async () => {
		instance.delivery?.cancel.abort();
		client.alive = false;
		for (const exit of [...exits]) exit(0);
		submission.resolve({ disposition: "handled" });
		await Promise.all(jobs);
		assert.equal(events.size, 0);
		assert.equal(exits.size, 0);
		assert.equal(handler, undefined);
	});
	return {
		begin, start, request, message, broker, writes, instance, generations,
		handler: () => handler,
		ref: () => committedRunRef(pool.sessionKey, instance.meta),
		lease: (value: DeleteApprovalOwnership) => { ownership = value; },
		probes: () => probes,
		replacePool: () => { active = { ...pool } as InstancePool; },
	};
}

const cancelled = { cancelled: true };

test("dispatch approval: retry alone keeps each live request with its own decision", async t => {
	const f = fixture(t);
	await f.begin();
	const ref = f.ref();
	assert.ok(ref);
	await f.start("a");
	const a = f.request("a");
	const first = f.broker.list()[0].requestId;
	f.lease("retry");
	await f.start("b");
	const b = f.request("b");
	assert.deepEqual(f.broker.list().map(item => item.ownership), ["retry", "retry"]);
	assert.throws(() => f.broker.decide(first, "deny", "fixture"), /temporarily unverified/);
	assert.deepEqual(f.writes, []);
	f.lease("owned");
	assert.equal(f.ref(), ref);
	f.broker.decide(first, "deny", "fixture");
	assert.equal(decodeDeleteDecision(await a)?.decision, "deny");
	assert.equal(f.writes.length, 1);
	const [second] = f.broker.list();
	assert.notEqual(first, second.requestId);
	f.broker.decide(second.requestId, "deny", "second");
	assert.equal(decodeDeleteDecision(await b)?.reason, "second");
});

test("dispatch approval: retirement releases all waiters during retry without waiting for a poll", async t => {
	const f = fixture(t);
	await f.begin();
	await f.start("one");
	const one = f.request("one");
	f.lease("retry");
	await f.start("two");
	const two = f.request("two");
	await f.start("late");
	const ids = f.broker.list().map(item => item.requestId);
	assert.equal(ids.length, 2);
	f.generations.set(f.instance, 2);
	f.instance.delivery!.cancel.abort();
	assert.deepEqual(f.writes, [cancelled, cancelled]);
	assert.deepEqual(await Promise.all([one, two]), [undefined, undefined]);
	const late = f.request("late");
	assert.equal(f.writes.length, 3);
	assert.equal(await late, undefined);
	f.lease("owned");
	assert.deepEqual(f.broker.list(), []);
	for (const id of ids) assert.throws(() => f.broker.decide(id, "deny", "fixture"), /retired/);
});

test("dispatch approval: identity loss beats retry even without a cancellation callback", async t => {
	for (const change of ["generation", "dispatch", "delivery", "pool", "session"] as const) {
		const f = fixture(t);
		await f.begin();
		f.lease("retry");
		await f.start("one");
		await f.start("late");
		const pending = f.request("one");
		assert.equal(f.broker.list().length, 1);
		const probes = f.probes();
		switch (change) {
			case "generation": f.generations.set(f.instance, 2); break;
			case "dispatch": f.instance.meta.dispatchId = "replacement"; break;
			case "delivery": f.instance.delivery = { ...f.instance.delivery!, cancel: new AbortController() }; break;
			case "pool": f.replacePool(); break;
			case "session": f.instance.meta = { ...f.instance.meta, sessionId: "replacement" }; break;
		}
		const late = f.request("late");
		assert.deepEqual(f.writes, [cancelled, cancelled], change);
		assert.equal(f.probes(), probes, "stale work must not probe another task's lease");
		assert.deepEqual(await Promise.all([pending, late]), [undefined, undefined]);
		assert.deepEqual(f.broker.list(), []);
	}
});

test("dispatch approval: lease recovery cannot authorize a request for a replaced dispatch", async t => {
	const f = fixture(t);
	await f.begin();
	await f.start("same");
	const pending = f.request("same");
	f.lease("retry");
	const [old] = f.broker.list();
	assert.equal(old.ownership, "retry");
	f.instance.meta.dispatchId = "two";
	f.lease("owned");
	// Decide is the first observation of replacement, with no intervening list or poll.
	assert.throws(() => f.broker.decide(old.requestId, "approve", "stale"), /retired/);
	assert.deepEqual(f.writes, [cancelled]);
	assert.equal(await pending, undefined);
});

test("dispatch approval: a resident successor cannot inherit a previous request or listener", async t => {
	const f = fixture(t);
	await f.begin();
	await f.start("same");
	const old = f.request("same");
	const previousId = f.broker.list()[0].requestId;
	const oldHandler = f.handler()!;
	const oldRef = f.ref();
	const previous = f.instance.delivery!;
	f.generations.set(f.instance, 2);
	f.instance.meta.dispatchId = "two";
	await f.begin();
	assert.notEqual(f.ref(), oldRef);
	assert.equal(await old, undefined);
	await f.start("same");
	const current = f.request("same");
	const id = f.broker.list()[0].requestId;
	assert.notEqual(id, previousId);
	previous.cancel.abort();
	// Neither a delayed registration nor an already captured callback owns the
	// successor, even though the client, instance and raw call ID all match.
	const stale = f.broker.openRun({
		instanceId: f.instance.meta.id, agent: "fixture", client: f.instance.client!,
		dispatchSignal: previous.cancel.signal, isCurrent: () => "lost",
	});
	assert.equal(stale.hasPending(), false);
	assert.equal(oldHandler({ method: "select", title: f.message("same"), options: ["deny", "approve"] }, () => false), false);
	assert.throws(() => f.broker.decide(previousId, "approve", "retired"), /retired/);
	assert.deepEqual(f.writes, [cancelled]);
	assert.deepEqual(f.broker.list().map(row => row.requestId), [id]);
	f.broker.decide(id, "deny", "new");
	assert.equal(decodeDeleteDecision(await current)?.reason, "new");
});

test("dispatch approval: a buffered relay reply is discarded on retirement, not on retry", async t => {
	const dialogs: Array<{ id: string; reply(value: string): void; signal?: AbortSignal }> = [];
	const notices: string[] = [];
	const relay = new DeleteApprovalRelay(() => ({
		mode: "rpc", hasUI: true,
		ui: {
			select: (title, _options, opts) => new Promise(resolve => {
				const { relayId } = decodeDeleteRelay(title)!;
				dialogs.push({ id: relayId, reply: resolve, signal: opts?.signal });
			}),
			notify: message => { notices.push(message); },
		},
	}));
	const f = fixture(t, relay);
	await f.begin();
	await f.start("same");
	const pending = f.request("same");
	const dialog = dialogs[0];
	f.lease("retry");
	dialog.reply(JSON.stringify({ relayId: dialog.id, decision: "approve", reason: "synthetic" }));
	await flush();
	assert.equal(f.broker.list()[0].ownership, "retry");
	assert.deepEqual(f.writes, []);
	f.instance.delivery!.cancel.abort();
	assert.equal(dialog.signal?.aborted, true);
	assert.deepEqual(notices, [DELETE_RELAY_END_PREFIX + dialog.id]);
	assert.deepEqual(f.writes, [cancelled]);
	f.lease("owned");
	assert.deepEqual(f.broker.list(), []);
	assert.equal(await pending, undefined);
});
