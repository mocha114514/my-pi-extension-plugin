import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
	createFauxCore, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { askChildEnv, createAskChannel, type AskBridge, type ChildAsk } from "../../mpep/shared/ask.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";
import { memoryRpc } from "./helpers/memory-rpc.ts";

function start(t: TestContext, client: RpcSubprocess, sessionId: string) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const item: Instance = {
		meta: {
			id: "worker-preview", agent: "worker", task: "fixture", sessionId, dispatchId: randomUUID(),
			status: "running", createdAt: 1, updatedAt: 1, runStartedAt: 1,
		},
		dir: tmpdir(), client, displayItems: [], usage: emptyUsage(), finalOutput: "",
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
	const dispatch = createRunDispatcher({
		activePool: () => pool, askBridge: () => bridge,
		generations: new WeakMap(), needsReap: new WeakSet(), pendingPrompts: new WeakSet(),
		deleteApprovals: { openRun: () => ({ hasPending: () => false, close() {} }) } as unknown as DeleteApprovalBroker,
		queueNotice() {},
	});
	const updates: Instance["displayItems"][] = [];
	dispatch(item, false, item.meta.task, pool, ({ details }) => updates.push(details.displayItems));
	async function poll() {
		await flush();
		for (let i = 0; i < 2; i++) {
			t.mock.timers.tick(500);
			await flush();
		}
	}
	const texts = () => item.displayItems.filter(row => row.type === "text").map(row => row.text);
	return { item, updates, poll, texts, question: () => question };
}

/** Use the actual Ask tool, RPC submission gate and Pi's two settled runs.
 * The model deliberately emits several deltas and a private thinking block. */
async function askSession(t: TestContext, waiting: string) {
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
	const faux = createFauxCore({ tokenSize: { min: 1, max: 1 } });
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
		fauxAssistantMessage(waiting),
		fauxAssistantMessage([fauxThinking("private reasoning"), fauxText("FINAL\nfull body  ")]),
	]);
	const link = memoryRpc(t, session, channel);
	return { ...link, ...start(t, link.client, session.sessionId) };
}

for (const waiting of ["WAIT", "WAIT\nsecond line"]) {
	test(`Pi Ask resumes a ${waiting.includes("\n") ? "closed" : "short"} first line without reusing it`, async t => {
		const run = await askSession(t, waiting);
		await run.poll();
		const question = run.question();
		assert.ok(question && run.item.delivery?.waitingAnswer);
		assert.deepEqual(run.texts(), ["WAIT"]);
		const parked = run.updates.at(-1)!;
		const progress: string[] = [];
		let starts = 0;
		let thinking = false;
		const off = run.client.onEvent(event => {
			const role = (event.message as { role?: string } | undefined)?.role;
			if (event.type === "message_start" && role === "assistant") starts++;
			if (event.type !== "message_update") return;
			const delta = event.assistantMessageEvent as { type: string };
			if (delta.type === "thinking_delta") thinking = true;
			if (delta.type === "text_delta") progress.push(run.texts()[0]);
			else if (!progress.length) assert.deepEqual(run.texts(), ["WAIT"]);
		});
		t.after(off);
		assert.equal(await question.deliver("fixture"), "started");
		await run.poll();
		await run.item.runPromise;
		assert.deepEqual(run.errors, []);
		assert.equal(starts, 1);
		assert.ok(thinking && progress.length > 1);
		assert.deepEqual(run.texts(), ["FINAL"]);
		assert.ok(progress.every(value => value && "FINAL".startsWith(value)));
		assert.equal(parked.at(-1)?.text, "WAIT", "old progress snapshots must stay detached");
		assert.equal(run.item.finalOutput, "FINAL\nfull body  ");
		assert.equal(run.item.usage.turns, 3);
		assert.deepEqual(run.trace.settled, [false, false]);
		assert.equal(run.trace.replies, 1);
	});
}

/** Match the RPC projection: message_update carries no full assistant message.
 * Exercise empty deltas and tool boundaries independently of model chunking. */
async function stream(t: TestContext) {
	const sessionId = randomUUID();
	const client = new RpcSubprocess(tmpdir(), [], undefined, undefined, { id: sessionId });
	client.alive = true;
	t.mock.method(client, "prompt", async () => ({ disposition: "started" }));
	t.mock.method(client, "getState", async () => ({ sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 }));
	const run = start(t, client, sessionId);
	await flush();
	const send = (event: object) => client["handleData"](`${JSON.stringify(event)}\n`);
	const begin = (role = "assistant") => send({ type: "message_start", message: { role, content: [] } });
	const update = (type: string, delta = "", contentIndex = 0) =>
		send({ type: "message_update", assistantMessageEvent: { type, delta, contentIndex } });
	const text = (delta: string) => update("text_delta", delta);
	async function finish(aborted = false) {
		send({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "body" }] }] });
		send({ type: "agent_settled", aborted });
		await run.poll();
		await run.item.runPromise;
		assert.equal(run.item.finalOutput, aborted ? "" : "body");
	}
	begin();
	text("WAIT");
	return { ...run, send, begin, update, text, finish };
}

test("empty, tool and thinking frames never replace the last visible preview", async t => {
	const run = await stream(t);
	run.send({ type: "auto_retry_start" });
	run.send({ type: "agent_start" });
	run.send({ type: "turn_start" });
	run.begin();
	run.update("thinking_delta", "private reasoning");
	run.update("toolcall_delta", "private arguments");
	run.update("text_start");
	run.text("");
	run.text("   ");
	assert.deepEqual(run.texts(), ["WAIT"]);
	run.text("\nnot the first line");
	assert.deepEqual(run.texts(), ["WAIT"]);
	run.begin();
	run.text(" ".repeat(201));
	assert.deepEqual(run.texts(), ["WAIT"], "the truncation marker alone is not an answer");
	run.begin();
	run.text("  ");
	assert.deepEqual(run.texts(), ["WAIT"]);
	run.text("next");
	assert.deepEqual(run.texts(), ["  next"]);
	assert.doesNotMatch(JSON.stringify(run.updates), /private|not the first/);
	await run.finish(true);
});

test("only an assistant boundary starts a new line budget, not another block or a queue event", async t => {
	const run = await stream(t);
	run.begin("custom");
	run.begin("user");
	run.begin("toolResult");
	run.update("text_start", "", 1);
	run.update("text_delta", "ing", 1);
	assert.deepEqual(run.texts(), ["WAITing"]);
	run.begin();
	const full = "x".repeat(200);
	run.text(full);
	assert.deepEqual(run.texts(), [full]);
	run.text("!\nmore");
	assert.deepEqual(run.texts(), [full + "..."]);
	run.begin();
	run.text("next\nhidden");
	run.text("ignored");
	assert.deepEqual(run.texts(), ["next"]);
	run.send({ type: "tool_execution_start", toolName: "fixture", args: { secret: "hidden" } });
	run.begin();
	run.update("thinking_delta", "hidden");
	assert.deepEqual(run.texts(), ["next"]);
	run.text("after tool");
	assert.deepEqual(run.texts(), ["next", "after tool"]);
	assert.doesNotMatch(JSON.stringify(run.updates), /hidden|ignored/);
	await run.finish();
});
