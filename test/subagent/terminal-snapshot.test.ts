import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { askChildEnv, createAskChannel, type AskBridge, type ChildAsk } from "../../mpep/shared/ask.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import { snapshotTerminal } from "../../mpep/subagent/delivery/terminal-snapshot.ts";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess, RpcTransportError } from "../../mpep/subagent/rpc/client.ts";
import { memoryRpc } from "./helpers/memory-rpc.ts";

const body = "  untrimmed\n\nlast line  ";
const text = (text: string) => ({ type: "text", text });
const usage = { input: 3, output: 2, cacheRead: 5, cacheWrite: 7, cost: { total: 0.25 }, totalTokens: 17 };

function segment(stopReason = "length") {
	return [
		{ role: "system", content: "system" },
		{ role: "user", content: [text("question")] },
		{ role: "assistant", content: [text("not the answer")], stopReason: "toolUse", usage },
		{ role: "toolResult", details: { private: true }, content: [text("not output")] },
		{ role: "assistant", content: [text("earlier")], stopReason: "toolUse", usage },
		{ role: "toolResult", content: [text("another tool")] },
		{
			role: "assistant", stopReason, usage, errorMessage: "original provider error",
			content: [text("  untrimmed\n"), { type: "thinking", thinking: "omit" }, text("last line  ")],
		},
	];
}

test("seven messages reduce to three scalar fields, with no lazy access to the last assistant", () => {
	const { proxy, revoke } = Proxy.revocable(segment(), {});
	const snapshot = snapshotTerminal(proxy);
	revoke();
	assert.deepEqual(Reflect.ownKeys(snapshot).sort(), ["error", "output", "reason"]);
	for (const field of Object.values(Object.getOwnPropertyDescriptors(snapshot))) {
		assert.ok("value" in field && (field.value === undefined || typeof field.value === "string"));
	}
	assert.deepEqual(snapshot, { reason: "length", error: undefined, output: body });
	assert.deepEqual(snapshotTerminal(segment("error")), {
		reason: "error", error: "original provider error", output: "",
	});
	assert.deepEqual(snapshotTerminal([...segment(), { role: "assistant", stopReason: "error" }]), {
		reason: "error", error: "provider error (the final turn ended with stopReason 'error')", output: "",
	});
	assert.deepEqual(snapshotTerminal([...segment(), { role: "assistant", content: [] }]), {
		reason: undefined, error: undefined, output: "",
	});
});

/** Count reads after the synchronous RPC callback, not when V8 happens to collect
 * an object. Keep the source usable so a regression fails an assertion rather
 * than throwing in an asynchronous poll or stalling the run. */
function observeSegments(client: RpcSubprocess) {
	const reads: number[] = [];
	const subscribe = client.onEvent.bind(client);
	client.onEvent = listener => subscribe(event => {
		if (event.type !== "agent_end" || !Array.isArray(event.messages)) return listener(event);
		const index = reads.push(0) - 1;
		let returned = false;
		const messages = new Proxy(event.messages, {
			get(target, key, receiver) {
				if (returned) reads[index]++;
				return Reflect.get(target, key, receiver);
			},
		});
		listener({ ...event, messages });
		returned = true;
	});
	return reads;
}

function start(t: TestContext, client: RpcSubprocess, sessionId: string) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const reads = observeSegments(client);
	const item: Instance = {
		meta: {
			id: "worker-test", agent: "worker", task: "fixture", sessionId, dispatchId: randomUUID(),
			status: "running", createdAt: 1, updatedAt: 1, runStartedAt: 1,
		},
		dir: join(tmpdir(), randomUUID()), client, displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	const pool = new InstancePool("synthetic");
	t.mock.method(pool, "ownershipState", () => "owned");
	t.mock.method(pool, "finishDelivery", (_: Instance, result: TerminalResult) => {
		item.meta = terminalResultMeta(item.meta, result);
		item.finalOutput = result.output ?? "";
	});
	let question: ChildAsk | undefined;
	const bridge: AskBridge = {
		signal: new AbortController().signal,
		register(request) {
			question = request;
			return () => { question = undefined; };
		},
	};
	const approval = { pending: false };
	const dispatch = createRunDispatcher({
		activePool: () => pool, askBridge: () => bridge,
		generations: new WeakMap(), needsReap: new WeakSet(), pendingPrompts: new WeakSet(),
		deleteApprovals: {
			openRun: () => ({ hasPending: () => approval.pending, close() {} }),
		} as unknown as DeleteApprovalBroker,
		queueNotice() {},
	});
	dispatch(item, item.meta.task, pool);
	async function poll() {
		await flush();
		for (let i = 0; i < 2; i++) {
			t.mock.timers.tick(500);
			await flush();
		}
	}
	return { item, approval, reads, poll, question: () => question };
}

test("Pi Ask parks without revisiting the segment and delivers only the resumed answer", async t => {
	const channel = createAskChannel();
	const cwd = tmpdir();
	const agentDir = join(cwd, randomUUID());
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [pi => { installAsk(pi, () => assert.fail("RPC has no widget"), askChildEnv(channel)); }],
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
		cwd, agentDir, settingsManager, resourceLoader, modelRuntime, sessionManager: SessionManager.inMemory(cwd),
		model: faux.getModel(), noTools: "builtin",
	});
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
	});
	await session.bindExtensions({ mode: "rpc" });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("ask", { question: "Which?" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("waiting, not final"),
		fauxAssistantMessage(body),
	]);
	const { client, errors, trace } = memoryRpc(t, session, channel);
	const run = start(t, client, session.sessionId);
	await run.poll();
	const question = run.question();
	assert.ok(question && run.item.delivery?.waitingAnswer);
	assert.equal(run.item.delivery.staged, undefined);
	const probes = trace.probes;
	await run.poll();
	assert.equal(trace.probes, probes);
	assert.equal(await question.deliver("fixture"), "started");
	await run.poll();
	await run.item.runPromise;
	assert.deepEqual(errors, []);
	assert.equal(trace.replies, 1);
	assert.equal(run.item.finalOutput, body);
	assert.equal(run.item.usage.turns, 3);
	assert.deepEqual(run.reads, [0, 0]);
});

/** Drive terminal events and stable idle separately, without a process or mailbox. */
async function synthetic(t: TestContext) {
	const sessionId = randomUUID();
	const client = new RpcSubprocess(tmpdir(), [], undefined, undefined, { id: sessionId });
	const send = (event: object) => client["handleData"](`${JSON.stringify(event)}\n`);
	Object.assign(client, {
		alive: true,
		proc: { stdin: {
			write(line: string, written: () => void) {
				const { id, type } = JSON.parse(line);
				assert.ok(type === "prompt" || type === "get_state");
				written();
				const data = type === "prompt" ? { disposition: "started" } :
					{ sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
				send({ type: "response", id, command: type, success: true, data });
			},
		} },
	});
	const run = start(t, client, sessionId);
	await flush();
	send({ type: "agent_start" });
	return {
		...run, send,
		end: (reason?: string) => send({ type: "agent_end", messages: segment(reason) }),
		settle: (aborted = false) => send({ type: "agent_settled", aborted }),
		disconnect: () => client["handleClose"](null, new RpcTransportError("synthetic disconnect")),
	};
}

test("approval hold and stable idle preserve every usage counter and the untrimmed length result", async t => {
	const run = await synthetic(t);
	run.approval.pending = true;
	run.end();
	run.settle();
	await run.poll();
	assert.equal(run.item.meta.status, "running");
	assert.equal(run.item.finalOutput, "");
	run.approval.pending = false;
	await run.poll();
	await run.item.runPromise;
	assert.equal(run.item.finalOutput, body);
	assert.equal(run.item.meta.outputTruncated, true);
	assert.deepEqual(run.item.usage, {
		input: 9, output: 6, cacheRead: 15, cacheWrite: 21, cost: 0.75, contextTokens: 17, turns: 3,
	});
	assert.deepEqual(run.reads, [0]);
});

test("retry and compaction continuation replace the terminal evidence, not the accumulated usage", async t => {
	const run = await synthetic(t);
	run.end();
	run.send({ type: "auto_retry_start" });
	run.send({ type: "agent_start" });
	run.end("stop");
	run.send({ type: "compaction_start" });
	run.send({ type: "compaction_end" });
	run.send({ type: "turn_start" });
	run.end("error");
	run.settle();
	await run.poll();
	await run.item.runPromise;
	assert.equal(run.item.meta.lastError, "subagent run ended on a provider error: original provider error");
	assert.equal(run.item.meta.outputTruncated, undefined);
	assert.equal(run.item.finalOutput, "");
	assert.deepEqual(run.item.usage, {
		input: 27, output: 18, cacheRead: 45, cacheWrite: 63, cost: 2.25, contextTokens: 17, turns: 9,
	});
	assert.deepEqual(run.reads, [0, 0, 0]);
});

test("an interrupted stable-idle check keeps the staged length result, not its source segment", async t => {
	const run = await synthetic(t);
	run.end();
	run.settle();
	assert.equal(run.item.delivery?.staged?.observed.output, body);
	run.disconnect();
	await run.item.runPromise;
	assert.equal(run.item.finalOutput, body);
	assert.equal(run.item.meta.outputTruncated, true);
	assert.match(run.item.meta.lastError!, /interrupted before stable idle/);
	assert.deepEqual(run.reads, [0]);
});

test("a tool round cannot become a final answer even when the provider labels it as stop", async t => {
	const run = await synthetic(t);
	const messages = segment("stop");
	run.send({ type: "agent_end", messages: [...messages, {
		role: "assistant", stopReason: "stop",
		content: [text("not a report"), { type: "toolCall", name: "ask" }],
	}] });
	run.settle();
	assert.equal(run.item.delivery?.staged, undefined);
	await run.poll();
	await run.item.runPromise;
	assert.equal(run.item.finalOutput, "");
	assert.equal(run.item.meta.status, "recovered");
	assert.match(run.item.meta.lastError!, /without producing any final text/);
	assert.deepEqual(run.reads, [0]);
});

test("only stop and length can supply a body; earlier assistant text is never substituted", () => {
	for (const reason of ["aborted", "error", "toolUse", "unknown"]) {
		assert.equal(snapshotTerminal(segment(reason)).output, "", reason);
	}
	assert.equal(snapshotTerminal([...segment(), { role: "assistant", content: [text("missing reason")] }]).output, "");
});
