import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager,
	SettingsManager, type AgentSession, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { askChildEnv, createAskChannel, getAskBridge, type AskBridge } from "../../mpep/shared/ask.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import type { SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";
import { renderSubagentResult } from "../../mpep/subagent/ui/render.ts";
import extension from "../../mpep/subagent/index.ts";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { memoryRpc } from "./helpers/memory-rpc.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { canonicalId } from "../../mpep/subagent/storage/paths.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

/** Use Pi's actual prompt, tool loop and settlement events without provider discovery or disk sessions. */
async function memoryPi(t: TestContext, cwd: string, extensionFactories: ExtensionFactory[]) {
	const agentDir = process.env.PI_CODING_AGENT_DIR!;
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, extensionFactories, settingsManager,
		noExtensions: true, noContextFiles: true, noPromptTemplates: true, noSkills: true, noThemes: true,
	});
	// Load only the inline factories. A full reload would also resolve installed packages.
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
		cwd, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
		noTools: "builtin", model: faux.getModel(), modelRuntime,
	});
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
	});
	await session.bindExtensions({ mode: "rpc" });
	return { session, faux };
}

/** Keep the real lookup, read transition and sweep filter. Stop before acquiring leases or admitting drops. */
function capturePool(t: TestContext) {
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk", () => []);
	return () => {
		const pool = recover.mock.calls.at(-1)?.this as InstancePool;
		assert.ok(pool, "session_start initialized the extension pool");
		const storage = pool as unknown as {
			requireLease(item: Instance, retry?: string): object;
			assertLiveMailbox(item: Instance): Instance["meta"];
			persistMeta(item: Instance, lease: object, meta: Instance["meta"]): Instance["meta"];
			admitDrop(item: Instance): Promise<boolean>;
			probeIdentity(): undefined;
			probeLegacy(): never[];
			discoverKey(): undefined;
		};
		const lease = t.mock.method(storage, "requireLease", () => ({}));
		t.mock.method(storage, "assertLiveMailbox", (item: Instance) => item.meta);
		const persist = t.mock.method(storage, "persistMeta", (_item: Instance, _lease: object, meta: Instance["meta"]) => meta);
		t.mock.method(storage, "discoverKey", () => undefined);
		t.mock.method(storage, "probeLegacy", () => []);
		t.mock.method(storage, "probeIdentity", () => undefined);
		// The sandbox has no mailbox directories. Keep the real enumeration completeness check.
		const candidates = t.mock.method(storage, "admitDrop", async () => false);
		const instances = pool["instances"];
		t.mock.method(pool, "retire", () => instances.clear());
		function insert(id: string, sessionId: string = randomUUID()): Instance {
			const item: Instance = {
				meta: {
					id, sessionId, dispatchId: randomUUID(), agent: "worker", task: "fixture",
					status: "running", createdAt: 1, updatedAt: 1, runStartedAt: 1,
				},
				dir: pool.directoryFor(id), displayItems: [], finalOutput: "", usage: emptyUsage(),
			};
			instances.set(canonicalId(id), item);
			pool["leases"].set(item, {} as ReturnType<InstancePool["requireLease"]>);
			return item;
		}
		return { pool, candidates, instances, insert, lease, persist };
	};
}

test("host lookup prefers exact IDs, accepts unique hyphenated suffixes and refuses ambiguous ones", async t => {
	const host = sandbox(t).runner();
	const opened = capturePool(t);
	await host.emit("session_start");
	const { pool, instances, insert } = opened();
	const read = t.mock.method(pool, "markRead");
	const check = (instance: string, runRef?: string) => host.call("subagent_check", { instance, runRef });
	const first = insert("worker-build");
	const longer = insert("worker-doc-worker-build");
	const original = (await check(first.meta.id)).details;
	assert.equal(original.instanceId, first.meta.id);
	assert.ok(original.runRef);
	assert.equal((await check("doc-worker-build")).details.instanceId, longer.meta.id);
	await assert.rejects(check("build"), /Ambiguous/);
	instances.delete(first.meta.id);
	assert.equal((await check(first.meta.id)).details.instanceId, longer.meta.id);
	await assert.rejects(check(first.meta.id, original.runRef), /subagent_list/);
	const replacement = insert(first.meta.id);
	await assert.rejects(check(first.meta.id, original.runRef), /subagent_list/);
	const prior = (await check(first.meta.id)).details.runRef;
	replacement.meta.dispatchId = randomUUID();
	await assert.rejects(check(first.meta.id, prior), /subagent_list/);
	assert.equal(read.mock.callCount(), 0);
	instances.clear();
});

const body = "fixture-mailbox-body";
type ScriptMode = "inactive" | "on" | "only";

async function resultHost(t: TestContext, mode: ScriptMode) {
	const { root } = sandbox(t);
	const opened = capturePool(t);
	const { session, faux } = await memoryPi(t, root, [
		extension, createCodemodeExtension({ models: false, mode: mode === "only" ? "only" : undefined }),
	]);
	const storage = opened();
	const item = storage.insert("worker-result");
	item.meta.status = "awaiting_decision";
	item.meta.unread = true;
	item.finalOutput = body;
	const active = session.getActiveToolNames();
	assert.ok(active.includes("subagent_check"));
	assert.ok(!active.includes("codemode"));
	if (mode !== "inactive") session.setActiveToolsByName([...active, "codemode"]);
	t.mock.method(storage.pool, "rescanFromDisk", () => storage.pool.list());
	const list = await invoke(session, "subagent_list", {});
	const { runRef } = (list.details as { instances: { runRef: string }[] }).instances[0];
	assert.ok(runRef && JSON.stringify(list.content).includes(runRef));
	// Even a script that supplies a valid runRef must not consume the result.
	const params = { instance: item.meta.id, runRef };
	const direct = () => fauxToolCall("subagent_check", params);
	const script = (fail = false) => fauxToolCall("codemode", {
		code: `const result = await tools.subagent_check(${JSON.stringify(params)});
			${fail ? "throw Error('outer failure');" : "return result;"}`,
	});
	return { ...storage, session, faux, item, direct, script };
}

for (const mode of ["inactive", "on", "only"] as const) {
	for (const scenario of ["direct", "success", "failure", "cancel"] as const) {
		if (scenario === "direct" ? mode === "only" : mode === "inactive") continue;
		test(`Pi check, codemode ${mode}: ${scenario}`, async t => {
			const { session, faux, pool, item, candidates, lease, persist, direct, script } = await resultHost(t, mode);
			const nested = scenario !== "direct";
			const before = { ...item.meta };
			await pool.sweepUndecided();
			assert.equal(candidates.mock.callCount(), 0, "unread control");
			let aborted: boolean | undefined;
			let outerError: boolean | undefined;
			let declared: string[] = [];
			let modelSawBody = false;
			let check: { nested: boolean; text: string; payload: string; failed: boolean } | undefined;
			session.subscribe(event => {
				if (event.type === "agent_settled") aborted = event.aborted;
				if (event.type !== "tool_execution_end") return;
				if (event.toolName === "codemode") outerError = event.isError;
				if (event.toolName !== "subagent_check") return;
				check = {
					nested: event.parentToolCallId !== undefined, failed: event.isError,
					text: JSON.stringify(event.result.content), payload: event.result.details?.finalOutput,
				};
				if (scenario === "cancel") void session.abort();
			});
			faux.setResponses([
				context => {
					declared = getCurrentTools(context.messages).map(tool => tool.name);
					const call = nested ? script(scenario === "failure") : direct();
					return fauxAssistantMessage(call, { stopReason: "toolUse" });
				},
				context => {
					modelSawBody = JSON.stringify(context.messages).includes(body);
					return fauxAssistantMessage("done");
				},
			]);
			await session.prompt("Inspect the synthetic mailbox.", { source: "rpc" });
			const results = session.messages.filter(message => message.role === "toolResult");
			const contents = JSON.stringify(results.map(result => result.content));
			assert.equal(declared.includes("codemode"), mode !== "inactive");
			assert.equal(declared.includes("subagent_check"), mode !== "only");
			assert.equal(aborted, scenario === "cancel");
			assert.ok(check, contents);
			assert.equal(check.failed, false);
			assert.equal(check.nested, nested);
			assert.equal(check.payload, body);
			assert.ok(check.text.includes(body));
			assert.ok(lease.mock.calls.some(({ arguments: [target, op] }) => target === item && op === "check"));
			const returned = !nested || scenario === "success";
			assert.equal(modelSawBody, returned);
			assert.equal(contents.includes(body), returned);
			if (!nested) {
				assert.match(check.text, /Continue directly.*subagent_decide/);
				assert.doesNotMatch(check.text, /REQUIRED:|must keep/i);
				assert.equal(item.meta.unread, false);
				assert.equal(item.meta.readMailbox, before.dispatchId);
				assert.equal(candidates.mock.calls[0]?.arguments[0], item);
			} else {
				assert.equal(outerError, scenario !== "success");
				if (scenario === "failure") assert.match(contents, /outer failure/);
				assert.match(check.text, /preview only/i);
				assert.doesNotMatch(check.text, /REQUIRED:|dropped automatically/);
				assert.equal(persist.mock.callCount(), 0);
				assert.deepEqual(item.meta, before);
				assert.equal(candidates.mock.callCount(), 0);
			}
		});
	}
}

test("a subsequent direct check consumes the same result independently of its preview", async t => {
	const { session, faux, item, script, direct, candidates, persist } = await resultHost(t, "on");
	const payload = JSON.stringify({ summary: "first line\nsecond line", count: 3 }, null, 2);
	item.finalOutput = payload;
	const reads: { nested: boolean; unread?: boolean; output: string }[] = [];
	session.subscribe(event => {
		if (event.type !== "tool_execution_end" || event.toolName !== "subagent_check") return;
		reads.push({
			nested: event.parentToolCallId !== undefined,
			unread: item.meta.unread,
			output: event.result.details?.finalOutput,
		});
	});
	faux.setResponses([
		fauxAssistantMessage(script(), { stopReason: "toolUse" }),
		fauxAssistantMessage(direct(), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("Preview, then check directly.", { source: "rpc" });
	assert.deepEqual(reads, [
		{ nested: true, unread: true, output: payload },
		{ nested: false, unread: false, output: payload },
	]);
	assert.equal(persist.mock.callCount(), 1);
	assert.equal(candidates.mock.callCount(), 1);
});

test("a preview cannot bypass the check lease or disclose a rejected mailbox", async t => {
	const { session, faux, item, script, lease, persist, candidates } = await resultHost(t, "only");
	lease.mock.mockImplementation(() => { throw new Error("synthetic lease lost"); });
	faux.setResponses([fauxAssistantMessage(script(), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
	await session.prompt("Inspect the unavailable result.", { source: "rpc" });
	const messages = JSON.stringify(session.messages);
	assert.match(messages, /synthetic lease lost/);
	assert.ok(!messages.includes(body));
	assert.equal(item.meta.unread, true);
	assert.equal(persist.mock.callCount(), 0);
	assert.equal(candidates.mock.callCount(), 0);
});

for (const state of ["read", "kept", "recovered"] as const) {
	test(`a script preserves an existing ${state} mailbox and its sweep eligibility`, async t => {
		const { session, faux, script, item, candidates, persist } = await resultHost(t, "on");
		if (state !== "read") item.meta.status = state;
		if (state !== "recovered") {
			item.meta.unread = false;
			item.meta.readMailbox = item.meta.dispatchId;
		}
		const before = { ...item.meta };
		faux.setResponses([fauxAssistantMessage(script(), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await session.prompt("Inspect the existing result.", { source: "rpc" });
		assert.ok(JSON.stringify(session.messages).includes(body));
		assert.deepEqual(item.meta, before);
		assert.equal(persist.mock.callCount(), 0);
		assert.equal(candidates.mock.callCount(), state === "read" ? 1 : 0);
	});
}

function invoke(session: AgentSession, name: string, args: Record<string, string>) {
	const tool = session.getToolDefinition(name)!;
	const id = randomUUID();
	return tool.execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
}

/** Replace only mailbox publication and abort journaling, not the dispatcher's cancellation logic. */
function simulateStorage(t: TestContext, pool: InstancePool) {
	t.mock.method(pool, "ownershipState", () => "owned");
	t.mock.method(pool, "rescanFromDisk", () => pool.list());
	t.mock.method(pool, "legacyListStatus", () => ({ blocked: [], unverified: false }));
	t.mock.method(pool, "finishDelivery", (item: Instance, result: TerminalResult) => {
		item.meta = terminalResultMeta(item.meta, result);
		item.finalOutput = result.output ?? "";
	});
	t.mock.method(pool as unknown as { sealAbortIntent(item: Instance): void }, "sealAbortIntent", (item: Instance) => {
		pool["pendingAborts"].set(item, { phase: "running", client: item.client, mailbox: "fixture" });
	});
	t.mock.method(pool, "saveAbortedRun", (item: Instance, status: Instance["meta"]["status"]) => {
		item.meta.status = status;
		pool["pendingAborts"].delete(item);
	});
}

async function assertProgress(session: AgentSession, item: Instance, status: "running" | "start_unconfirmed") {
	const result = await invoke(session, "subagent_check", { instance: item.meta.id });
	assert.equal((result.details as { status: string }).status, status);
	const text = JSON.stringify(result.content);
	if (status === "start_unconfirmed") {
		assert.match(text, /120s.*still monitored.*Do not dispatch.*subagent_abort/);
	} else assert.doesNotMatch(text, /start_unconfirmed/);
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
	const collapsed = renderSubagentResult(result, { expanded: false }, theme).render(180).join("\n");
	assert.ok(collapsed.includes(`[${status}]`), collapsed);
	const list = await invoke(session, "subagent_list", {});
	const [block] = list.content;
	assert.equal(block.type, "text");
	const row = JSON.parse(block.text).data.instances.find((entry: { instance: string }) => entry.instance === item.meta.id);
	assert.equal(row.status, status);
	assert.equal(row.alive, true);
}

for (const route of ["initial", "ask_reply"] as const) {
	for (const action of ["complete", "abort"] as const) {
		test(`late Pi ${route} preflight: ${action} without replaying input`, async t => {
			const { root } = sandbox(t);
			const opened = capturePool(t);
			const channel = createAskChannel();
			const noUi = (): never => { throw new Error("RPC must not mount a widget"); };
			let bridge: () => AskBridge | undefined = () => undefined;
			const parent = await memoryPi(t, root, [extension, pi => {
				// Keep Ask's real inbox, but don't start a parent turn to display a notification.
				installAsk({ ...pi, sendMessage() {} }, noUi, {});
				bridge = () => getAskBridge(pi, parent.session.extensionRunner.createContext());
			}]);
			const { pool, insert, instances } = opened();
			simulateStorage(t, pool);
			const answering = route === "ask_reply";
			const preflight = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			let entered = 0;
			const { session, faux } = await memoryPi(t, root, [pi => {
				installAsk(pi, noUi, askChildEnv(channel));
				pi.on("before_agent_start", async () => {
					if (++entered === (answering ? 2 : 1)) await preflight.promise;
				});
			}]);
			if (answering) faux.setResponses([
				fauxAssistantMessage(fauxToolCall("ask", { question: "Fixture?" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("waiting"),
			]);
			faux.appendResponses([async () => {
				await finish.promise;
				return fauxAssistantMessage("late result");
			}]);

			let now = 0;
			t.mock.method(performance, "now", () => now);
			t.mock.timers.enable({ apis: ["setTimeout"] });
			async function advance(ms: number) {
				now += ms;
				t.mock.timers.tick(ms);
				await flush();
			}
			const { client, trace, errors, kills, retained } = memoryRpc(t, session, channel);
			const item = insert("worker-late", session.sessionId);
			item.client = client;
			const needsReap = new WeakSet<typeof client>();
			const pendingPrompts = new WeakSet<typeof client>();
			const notices: { text: string; guard?: SubagentNoticeGuard }[] = [];
			const approvals = { openRun: () => ({ hasPending: () => false, close() {} }) };
			const dispatch = createRunDispatcher({
				activePool: () => pool, generations: new WeakMap(), askBridge: bridge,
				deleteApprovals: approvals as unknown as DeleteApprovalBroker,
				needsReap, pendingPrompts,
				queueNotice: (text, guard) => notices.push({ text, guard }),
			});
			const reply = () => invoke(parent.session, "ask_reply", { questionId: trace.questionId, answer: "fixture" });
			try {
				dispatch(item, item.meta.task, pool, 600);
				await flush();
				let timeout: Promise<void> | undefined;
				if (answering) {
					await advance(500);
					await advance(500);
					assert.ok(trace.questionId && item.delivery?.waitingAnswer, JSON.stringify(trace));
					timeout = assert.rejects(reply(), /awaiting confirmation/);
					await flush();
				}
				assert.equal(entered, answering ? 2 : 1);
				assert.equal(trace.listenersAtStart.length, answering ? 1 : 0);
				// Let every liveness probe complete on schedule, including those that see a
				// streaming session before Pi has emitted agent_start or accepted the prompt.
				for (let i = 0; i < 23; i++) await advance(5_000);
				assert.equal(notices.length, 0);
				await advance(5_001);
				await timeout;
				assert.equal(item.meta.status, "running");
				assert.equal(item.meta.lastError, undefined);
				assert.equal(item.delivery?.promptEndedAt, undefined);
				assert.equal(item.finalOutput, "");
				assert.equal(needsReap.has(client), false);
				assert.equal(client.hasPendingAskReply, answering);
				assert.equal(pendingPrompts.has(client), !answering);
				assert.equal(notices.length, answering ? 0 : 1);
				if (!answering) {
					assert.match(notices[0].text, /start_unconfirmed/);
					assert.equal(notices[0].guard?.isLive(), true);
					await assertProgress(parent.session, item, "start_unconfirmed");
					const probes = trace.probes;
					await advance(5_000);
					assert.equal(trace.probes, probes + 1, "keep supervising the original request");
					assert.equal(notices.length, 1);
					assert.equal(retained().requests, 1);
				} else assert.ok(!item.delivery?.startUnconfirmed);
				preflight.resolve();
				await flush();
				assert.equal(trace.receipts.at(-1), "started");
				assert.equal(trace.listenersAtStart.length, entered);
				assert.equal(session.isStreaming, true);
				assert.ok(trace.listenersAtStart.every(count => count > 0));
				assert.equal(client.hasPendingAskReply, false);
				assert.equal(pendingPrompts.has(client), false);
				if (!answering) {
					assert.equal(notices[0].guard?.isLive(), false, "discard a deferred warning after acceptance");
					await assertProgress(parent.session, item, "running");
				}
				let abort: Promise<string> | undefined;
				if (action === "abort") {
					const lookup = await invoke(parent.session, "subagent_check", { instance: item.meta.id });
					const { runRef } = lookup.details as { runRef: string };
					abort = invoke(parent.session, "subagent_abort", { instance: item.meta.id, runRef })
						.then(() => "accepted", error => String(error));
					await flush();
				}
				finish.resolve();
				await flush();
				for (let i = 0; i < 4; i++) await advance(500);
				if (answering && action === "complete") {
					// Ask has its own passive receipt. An identical retry consumes it without a new steer.
					assert.ok(item.delivery?.waitingAnswer);
					assert.equal(item.finalOutput, "");
					await reply();
					await advance(500);
					await advance(500);
				}
				assert.deepEqual(errors, []);
				assert.equal(trace.prompts, answering ? 2 : 1);
				assert.equal(trace.replies, answering ? 1 : 0);
				assert.equal(trace.settled.length, entered);
				assert.equal(trace.settled.at(-1), action === "abort");
				assert.equal(kills.mock.callCount(), 0);
				assert.equal(item.meta.status, "awaiting_decision");
				if (action === "complete") {
					assert.equal(trace.childOutput, "late result");
					assert.equal(item.finalOutput, "late result");
					assert.equal(item.meta.unread, true);
					assert.equal(item.meta.lastError, undefined);
					assert.match(notices.at(-1)!.text, /has completed/);
					assert.equal(notices.length, answering ? 1 : 2);
				} else {
					assert.equal(await abort, "accepted");
					assert.equal(trace.aborts, 1);
					assert.equal(trace.clears, 1);
					assert.equal(item.finalOutput, "");
					assert.equal(notices.length, answering ? 0 : 1);
				}
				assert.deepEqual(retained(), { events: 0, exits: 0, requests: 0 });
			} finally {
				preflight.resolve();
				finish.resolve();
				instances.clear();
			}
		});
	}
}
