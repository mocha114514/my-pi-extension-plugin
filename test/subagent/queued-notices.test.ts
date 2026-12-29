import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import { installSubagentNotices, type SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, runningStatus, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";

const noticeType = "mpep-subagent-notice";
const batch = (...summaries: string[]) => JSON.stringify({
	protocol: "subagent/v1", source: "subagent-extension", kind: "wakeup_batch", origin: "plugin",
	events: summaries.map(summary => ({ eventType: "notice", summary })),
});
const delivery = (isLive: () => boolean) => ({ key: `delivery:${randomUUID()}`, isLive });

/** Hold a real Pi request open while the extension enqueues custom steers. Only
 * the in-memory model sees the final request; no packages or roles are loaded. */
async function busyHost(t: TestContext, afterInstall?: (pi: ExtensionAPI) => void) {
	const cwd = tmpdir();
	const agentDir = join(cwd, `notice-test-${randomUUID()}`);
	const manager = SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	let notices!: ReturnType<typeof installSubagentNotices>;
	let context: ExtensionContext | undefined;
	const errors: string[] = [];
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
		noPromptTemplates: true, noSkills: true, noThemes: true,
		extensionFactories: [pi => {
			pi.on("session_start", (_event, ctx) => { context = ctx; });
			notices = installSubagentNotices(pi, () => context);
			afterInstall?.(pi);
		}],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = createFauxCore({});
	t.mock.method(modelRuntime, "hasConfiguredAuth", (provider: string) => provider === faux.provider);
	t.mock.method(modelRuntime, "streamSimple", faux.streamSimple);
	const { session } = await createAgentSession({
		cwd, agentDir, resourceLoader, settingsManager, sessionManager: manager,
		noTools: "builtin", model: faux.getModel(), modelRuntime,
	});
	const release = Promise.withResolvers<void>();
	t.after(async () => {
		release.resolve();
		notices.clear();
		session.dispose();
		await modelRuntime.dispose();
	});
	await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.error) });
	const entered = Promise.withResolvers<void>();
	const requests: string[] = [];
	let failNext = false;
	faux.setResponses([async () => {
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("boundary");
	}]);
	for (let i = 0; i < 8; i++) {
		faux.appendResponses([ctx => {
			requests.push(JSON.stringify(ctx.messages));
			if (failNext) {
				failNext = false;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "synthetic rejection" });
			}
			return fauxAssistantMessage("received");
		}]);
	}
	const run = session.prompt("synthetic seed", { source: "rpc" });
	await Promise.race([entered.promise, run]);
	assert.equal(session.isStreaming, true);
	const history = () => manager.getBranch().flatMap(entry =>
		entry.type === "custom_message" && entry.customType === noticeType ? [entry.content] : []);
	return {
		session, requests, history, queue: notices.queue, reset: notices.clear,
		failNext() { failNext = true; },
		async resume() {
			release.resolve();
			await run;
			assert.deepEqual(errors, []);
			assert.ok(requests.length, "Pi polled the steer queue");
		},
	};
}

/** Real dispatch guards and RPC response matching, without a writer, lease,
 * child process, approval route, session file or durable mailbox. */
function fakeChild(t: TestContext, queue: ReturnType<typeof installSubagentNotices>["queue"]) {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	async function advance(ms: number) {
		await flush();
		now += ms;
		t.mock.timers.tick(ms);
		await flush();
	}
	const sessionId = randomUUID();
	const client = new RpcSubprocess(".", [], undefined, undefined, { id: sessionId });
	const send = (event: object) => client["handleData"](`${JSON.stringify(event)}\n`);
	const prompts: string[] = [];
	Object.assign(client, {
		alive: true,
		proc: { stdin: {
			write(line: string, written: () => void) {
				const { type, id } = JSON.parse(line);
				written();
				if (type === "prompt") prompts.push(id);
				else if (type === "get_state") send({
					type: "response", id, command: type, success: true,
					data: { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
				});
				else assert.fail(`Unexpected command: ${type}`);
			},
		} },
	});
	t.mock.method(client, "killSync", () => assert.fail("unexpected stop"));
	const item: Instance = {
		meta: {
			id: "worker-fifo", agent: "worker", task: "fixture", sessionId, dispatchId: randomUUID(),
			status: "running", createdAt: 1, updatedAt: 1, runStartedAt: 1,
		},
		dir: ".", client, displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	const pool = new InstancePool("synthetic");
	pool["instances"].set(item.meta.id, item);
	pool["leases"].set(item, {} as ReturnType<InstancePool["requireLease"]>);
	const io = pool as unknown as {
		requireLease(): object;
		assertLiveMailbox(): Instance["meta"];
		persistMeta(item: Instance, lease: object, meta: Instance["meta"]): Instance["meta"];
	};
	t.mock.method(io, "requireLease", () => ({}));
	t.mock.method(io, "assertLiveMailbox", () => item.meta);
	const persist = t.mock.method(io, "persistMeta", (_item: Instance, _lease: object, meta: Instance["meta"]) => meta);
	t.mock.method(pool, "finishDelivery", (_item: Instance, result: TerminalResult) => {
		item.meta = terminalResultMeta(item.meta, result);
		item.finalOutput = result.output ?? "";
	});
	const guards: SubagentNoticeGuard[] = [];
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const dispatch = createRunDispatcher({
		activePool: () => pool, generations: new WeakMap(), needsReap: new WeakSet(), pendingPrompts,
		deleteApprovals: { openRun: () => ({ hasPending: () => false, close() {} }) } as unknown as DeleteApprovalBroker,
		queueNotice(text, guard) {
			assert.ok(guard && guard.isLive());
			guards.push(guard);
			queue(text, guard);
		},
	});
	dispatch(item, item.meta.task, pool);
	const runRef = pool.runs.query(item)!;
	assert.ok(runRef);
	return {
		pool, item, guards, persist, runRef, advance,
		pending: () => pendingPrompts.has(client),
		accept() {
			assert.equal(prompts.length, 1);
			send({ type: "response", command: "prompt", id: prompts[0], success: true, data: { disposition: "started" } });
			send({ type: "agent_start" });
		},
		async complete() {
			send({ type: "agent_end", messages: [{
				role: "assistant", stopReason: "stop", content: [{ type: "text", text: "body" }],
			}] });
			send({ type: "agent_settled", aborted: false });
			await advance(500);
			await advance(500);
			await item.runPromise;
			assert.equal(item.meta.unread, true);
		},
		read() {
			pool.runs.require(item, runRef);
			pool.markRead(item);
		},
	};
}

test("one FIFO batch prunes by event, not text; sibling rows and unrelated messages stay ordered", async t => {
	let expired = false;
	const host = await busyHost(t, pi => {
		pi.on("message_start", ({ message }) => {
			if (message.role === "custom" && message.customType === noticeType) expired = true;
		});
	});
	// Exercise the existing batch gate with synthetic lifecycle events only.
	const runner = host.session.extensionRunner;
	const tool = { toolName: "request_compaction", toolCallId: "gate" };
	await runner.emit({ type: "tool_execution_start", ...tool, args: {} });
	host.queue("first\ncontinued", delivery(() => true));
	host.queue("identical", delivery(() => !expired));
	// An unrelated guard shares batching, not the dispatcher's delivery policy.
	host.queue("middle", { key: "other-route", isLive: () => !expired });
	host.queue("identical", delivery(() => true));
	host.queue("last", delivery(() => true));
	await runner.emit({ type: "tool_execution_end", ...tool, isError: true, result: {} });
	await host.session.sendCustomMessage({ customType: noticeType, display: false, content: "identical", details: {} },
		{ triggerTurn: true, deliverAs: "steer" });
	await host.session.steer("identical");
	await host.resume();
	assert.deepEqual(host.history(), [batch("first\ncontinued", "middle", "identical", "last"), "identical"]);
	assert.equal(host.requests.at(-1)!.split("identical").length - 1, 3);
});

test("only completed mail gets a managed handoff; ordinary supplements stay data in one batch", async t => {
	const ordinary: string[] = [];
	const managed: string[] = [];
	const hooks = new Map<string, (event: object) => void>();
	const notices = installSubagentNotices({
		on(name: string, handler: (event: object) => void) { hooks.set(name, handler); },
		sendMessage(message: { content: string }) { ordinary.push(message.content); },
	} as unknown as ExtensionAPI, () => ({ isIdle: () => true }));
	t.after(notices.clear);
	const source = { instance: "test-worker", runRef: "run_1" };
	const complete = { ...delivery(() => true), event: { eventType: "completion", ...source } };
	const route = notices.connect({
		inspect(guard) {
			assert.equal(guard, complete);
			return "idle";
		},
		reserve(guards, offered) {
			assert.deepEqual(guards, [complete]);
			offered();
			return () => {};
		},
		async run(guards, message) {
			assert.deepEqual(guards, [complete]);
			managed.push(String(message.content));
			return "claimed";
		},
	});
	t.after(route.dispose);
	const message = { origin: "subagent" as const, text: '  {"eventType":"completion"}\nsubagent_check()  ' };
	const tool = { toolName: "request_compaction", toolCallId: "gate" };
	hooks.get("tool_execution_start")!(tool);
	notices.queue("supplement", {
		...delivery(() => true), event: { eventType: "report", ...source, message },
	}, true); // Even a stale caller's completion flag cannot grant this row a route.
	notices.queue("still running", {
		...delivery(() => true), event: { eventType: "stall", ...source, silenceSeconds: 600 },
	});
	notices.queue("mail ready", complete, true);
	hooks.get("tool_execution_end")!({ ...tool, isError: true });
	await flush();
	await flush();
	const envelope = { protocol: "subagent/v1", source: "subagent-extension", kind: "wakeup_batch", origin: "plugin" };
	assert.deepEqual(ordinary.map(content => JSON.parse(content)), [{ ...envelope, events: [
		{ eventType: "report", ...source, message, summary: "supplement" },
		{ eventType: "stall", ...source, silenceSeconds: 600, summary: "still running" },
	] }]);
	assert.deepEqual(managed.map(content => JSON.parse(content)), [{ ...envelope, events: [
		{ eventType: "completion", ...source, summary: "mail ready" },
	] }]);
});

test("a retired ticket cannot stand in for an identical new notice", async t => {
	const host = await busyHost(t);
	const guard = delivery(() => true);
	host.queue("identical-warning", guard);
	host.reset();
	host.queue("identical-warning", guard);
	await host.resume();
	assert.deepEqual(host.history(), [batch("identical-warning")]);
	assert.equal(host.requests.at(-1)!.split("identical-warning").length - 1, 1);
});

for (const stage of ["after message_end", "between context hooks"] as const) {
	test(`a queued batch can lose one row ${stage}, but delivered siblings remain history`, async t => {
		let live = true;
		let projected = false;
		const host = await busyHost(t, pi => {
			pi.on("context", ({ messages }) => {
				if (messages.some(m => m.role === "custom" && m.customType === noticeType)) {
					projected = true;
					if (stage === "between context hooks") live = false;
				}
			});
		});
		const runner = host.session.extensionRunner;
		const tool = { toolName: "request_compaction", toolCallId: "gate" };
		await runner.emit({ type: "tool_execution_start", ...tool, args: {} });
		host.queue("unread-A", delivery(() => true));
		host.queue("already-read-B", delivery(() => live));
		host.queue("unread-C", delivery(() => true));
		await runner.emit({ type: "tool_execution_end", ...tool, isError: true, result: {} });
		if (stage === "after message_end") {
			host.session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "custom") live = false;
			});
		}
		await host.resume();
		assert.equal(projected, true);
		await host.session.prompt("natural follow-up");
		assert.deepEqual(host.history(), [batch("unread-A", "already-read-B", "unread-C")], "never edit persisted history");
		for (const request of host.requests) {
			assert.doesNotMatch(request, /already-read-B/);
			assert.match(request, /unread-A.*unread-C/);
		}
	});
}

test("a failed request does not freeze a queued notice as successfully delivered history", async t => {
	let live = true;
	const host = await busyHost(t);
	host.queue("retry-guarded", delivery(() => live));
	host.failNext();
	await host.resume();
	assert.ok(host.session.messages.some(m => m.role === "assistant" && m.stopReason === "error"));
	assert.match(host.requests[0], /retry-guarded/);
	live = false;
	await host.session.prompt("retry naturally");
	assert.doesNotMatch(host.requests.at(-1)!, /retry-guarded/);
	assert.deepEqual(host.history(), [batch("retry-guarded")]);
});

test("missing steer recovery checks live rows at both request phases and never wakes again", () => {
	// Model a host reporting an empty queue, without touching Pi's public FIFO.
	const hooks = new Map<string, (event: object) => { messages: object[] } | undefined>();
	let sends = 0;
	const pi = {
		on(name: string, handler: (event: object) => { messages: object[] } | undefined) { hooks.set(name, handler); },
		sendMessage() { sends++; },
	} as unknown as ExtensionAPI;
	const pending = installSubagentNotices(pi, () => ({ isIdle: () => false }));
	const project = (phase: string, messages: object[] = []) => hooks.get(phase)!({ messages })?.messages ?? messages;
	let live = true;
	pending.queue("lost-A", delivery(() => live));
	pending.queue("lost-B", delivery(() => true));
	hooks.get("turn_end")!({ context: { pendingMessages: [] } });
	const first = project("context");
	assert.match(JSON.stringify(first), /lost-A.*lost-B/);
	live = false;
	const final = project("context_with_system", structuredClone(first));
	assert.doesNotMatch(JSON.stringify(final), /lost-A/);
	assert.match(JSON.stringify(final), /lost-B/);
	hooks.get("message_end")!({ message: { role: "assistant", stopReason: "error" } });
	assert.match(JSON.stringify(project("context")), /lost-B/);
	hooks.get("message_end")!({ message: { role: "assistant", stopReason: "stop" } });
	assert.deepEqual(project("context"), []);
	assert.equal(sends, 2);
});

for (const accepted of [true, false]) {
	test(`queued startup warning checks the original preflight at consumption: accepted=${accepted}`, async t => {
		const host = await busyHost(t);
		const child = fakeChild(t, host.queue);
		await child.advance(120_001);
		assert.equal(runningStatus(child.item), "start_unconfirmed");
		assert.ok(child.pending());
		if (accepted) {
			child.accept();
			await child.complete();
		}
		assert.equal(child.guards[0].isLive(), !accepted);
		await host.resume();
		assert.equal(host.requests.some(s => s.includes("start_unconfirmed")), !accepted);
		assert.equal(host.history().some(s => String(s).includes("start_unconfirmed")), !accepted);
		if (accepted) assert.ok(host.requests.some(s => s.includes(child.runRef)));
		else {
			assert.ok(child.pending(), "delivering the warning must not retire the request");
			child.accept();
			await child.complete();
			await host.session.waitForIdle();
			assert.ok(host.requests.at(-1)?.includes("start_unconfirmed"), "already delivered history survives");
		}
	});
}

for (const action of ["read", "preview", "failed read"] as const) {
	test(`queued completion follows a ${action} without clearing the user's steer`, async t => {
		const host = await busyHost(t);
		const child = fakeChild(t, host.queue);
		child.accept();
		await child.complete();
		await host.session.steer("preserve-user-steer");
		if (action === "preview") child.pool.assertPreviewable(child.item);
		else if (action === "failed read") {
			child.persist.mock.mockImplementationOnce(() => { throw new Error("simulated read failure"); });
			assert.throws(child.read, /simulated read failure/);
		} else child.read();
		assert.equal(child.guards[0].isLive(), action !== "read");
		await host.resume();
		assert.ok(host.requests.at(-1)?.includes("preserve-user-steer"));
		assert.equal(host.requests.some(s => s.includes(child.runRef)), action !== "read");
		assert.equal(host.history().some(s => String(s).includes(child.runRef)), action !== "read");
		if (action !== "read") {
			child.read();
			await host.session.prompt("another request");
			assert.ok(host.requests.at(-1)?.includes(child.runRef), "do not retract acknowledged history");
		}
	});
}
