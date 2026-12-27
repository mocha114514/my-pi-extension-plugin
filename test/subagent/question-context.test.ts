import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import {
	askChildEnv, askResultDetails, createAskCard, createAskChannel, getAskBridge,
} from "../../mpep/shared/ask.ts";
import { AnswerWait, QuestionContext } from "../../mpep/subagent/delivery/answer-wait.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess, type AskReplyState } from "../../mpep/subagent/rpc/client.ts";
import type { InstanceLease } from "../../mpep/subagent/storage/lease.ts";
import { memoryRpc } from "./helpers/memory-rpc.ts";

const question = "Which synthetic color?";
const options = ["green", "blue"];
const noUi = (): never => { throw new Error("Unexpected widget"); };

/** Two independent Pi runtimes, no disk sessions, provider discovery or child processes. */
async function host(t: TestContext, install: (pi: ExtensionAPI) => void) {
	const cwd = join(tmpdir(), `memory-${randomUUID()}`);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, extensionFactories: [install],
		noExtensions: true, noContextFiles: true, noPromptTemplates: true, noSkills: true, noThemes: true,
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
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
		noTools: "builtin", model: faux.getModel(), modelRuntime,
	});
	const errors: string[] = [];
	await session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
		assert.deepEqual(errors, []);
	});
	return { session, faux };
}

// Real runRef and lease pinning, with the mailbox represented by an in-memory record.
function fixturePool() {
	const pool = new InstancePool("question-context");
	pool["assertLiveMailbox"] = item => item.meta;
	function attach(client: RpcSubprocess): Instance {
		const id = "worker-fixture";
		const item: Instance = {
			client, dir: "memory", displayItems: [], usage: emptyUsage(), finalOutput: "",
			meta: {
				id, agent: "worker", task: "fixture", sessionId: randomUUID(), dispatchId: randomUUID(),
				status: "running", createdAt: 1, updatedAt: 2,
			},
		};
		pool["instances"].set(id, item);
		pool["leases"].set(item, {} as InstanceLease);
		return item;
	}
	return { pool, attach };
}

function settled(session: AgentSession) {
	return new Promise<void>(resolve => {
		const off = session.subscribe(event => {
			if (event.type !== "agent_settled") return;
			off();
			resolve();
		});
	});
}

test("a delivered child question survives actual compaction in subsequent requests only until answered", async t => {
	let parentApi!: ExtensionAPI;
	let questions!: QuestionContext;
	const { pool, attach } = fixturePool();
	const parent = await host(t, pi => {
		parentApi = pi;
		installAsk(pi, noUi, {});
		questions = new QuestionContext(pi, () => pool);
	});
	const channel = createAskChannel();
	const child = await host(t, pi => { installAsk(pi, noUi, askChildEnv(channel)); });
	const { client, trace, errors } = memoryRpc(t, child.session, channel);
	const { session, faux } = parent;
	const manager = session.sessionManager;
	const promptId = randomUUID();
	const controller = new AbortController();
	const item = attach(client);
	const wait = new AnswerWait({
		client, promptId, questions, source: item.meta.id, taskId: item.meta.dispatchId, signal: controller.signal,
		lookup: () => getAskBridge(parentApi, session.extensionRunner.createContext()),
		isCurrent: () => true, ownership: () => "owned", turn: () => 1,
		display() {}, resume() {}, interrupted: reason => assert.fail(reason), mismatch: error => assert.fail(error),
	});
	const off = client.onEvent(event => wait.observe(event));
	try {
		child.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("ask", { question, options }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Waiting."), fauxAssistantMessage("Received."),
		]);
		faux.setResponses([fauxAssistantMessage("Noted.")]);
		const ready = Promise.all([settled(session), settled(child.session)]);
		await client.prompt("Ask the fixture question.", { promptId, onSent() {}, onPreflightRejected() {} });
		await ready;
		await flush();
		assert.ok(wait.park());
		const id = trace.questionId;
		assert.ok(id);
		const notice = manager.getBranch().find(e => e.type === "custom_message" && e.customType === "mpep-ask-child");
		assert.ok(notice?.type === "custom_message" && typeof notice.content === "string");
		const original = notice.content;
		assert.equal(manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === notice.customType).length, 1);
		assert.ok(original.includes(id) && original.includes(question) && original.includes(JSON.stringify(options)));

		faux.setResponses([fauxAssistantMessage("Other work."), fauxAssistantMessage("Summary."), fauxAssistantMessage("Prefix.")]);
		await session.prompt("Unrelated work.");
		await session.compact();
		assert.ok(!manager.buildContextEntries().some(e => e.id === notice.id));
		assert.equal(manager.getEntry(notice.id), notice);

		const occurrences: number[] = [];
		async function next() {
			faux.setResponses([context => {
				const text = JSON.stringify(context.messages);
				occurrences.push(text.split(JSON.stringify(original)).length - 1);
				return fauxAssistantMessage("OK.");
			}]);
			await session.prompt("Continue normal work.");
		}
		await next();
		await next();
		assert.deepEqual(occurrences, [1, 1]);
		assert.equal(trace.replies, 0);
		assert.equal(manager.getBranch().filter(e => e.type === "custom_message" && e.customType === notice.customType).length, 1);

		const received = settled(child.session);
		const reply = session.getToolDefinition("ask_reply")!;
		await reply.execute("reply", { questionId: id, answer: "green" }, undefined, undefined,
			session.extensionRunner.createToolContext("reply", undefined));
		await received;
		assert.equal(wait.hasPending, false);
		await next();
		assert.deepEqual(occurrences, [1, 1, 0]);
		assert.equal(trace.replies, 1);
		assert.deepEqual(errors, []);
	} finally {
		off();
		wait.close();
	}
});

/** Capture the genuine Ask ticket but let each negative case choose exactly what Pi saved. */
async function scenario(t: TestContext) {
	const channel = createAskChannel();
	const client = new RpcSubprocess("memory", [], askChildEnv(channel));
	client.alive = true;
	const { pool, attach } = fixturePool();
	const item = attach(client);
	const state = { current: true, ownership: "owned" as ReturnType<InstancePool["ownershipState"]> };
	const notices: Parameters<ExtensionAPI["sendMessage"]>[0][] = [];
	let api!: ExtensionAPI;
	let questions!: QuestionContext;
	const { session } = await host(t, pi => {
		api = pi;
		installAsk({ ...pi, sendMessage(notice) { notices.push(notice); } }, noUi, {});
		questions = new QuestionContext(pi, () => pool);
	});
	const manager = session.sessionManager;
	const runner = session.extensionRunner;
	const controller = new AbortController();
	const wait = new AnswerWait({
		client, promptId: randomUUID(), questions, taskId: item.meta.dispatchId, source: item.meta.id,
		signal: controller.signal, lookup: () => getAskBridge(api, runner.createContext()),
		isCurrent: () => state.current, ownership: () => state.ownership, turn: () => 1,
		display() {}, resume() {}, interrupted() {}, mismatch: error => assert.fail(error),
	});
	t.after(() => wait.close());
	function ask() {
		const card = createAskCard(question, options);
		const index = notices.length;
		wait.observe({
			type: "tool_execution_end", toolName: "ask", isError: false,
			result: { details: askResultDetails(channel, card) },
		});
		assert.equal(notices.length, index + 1);
		const notice = notices[index];
		return {
			id: card.questionId, notice,
			save: (value = notice) => manager.appendCustomMessageEntry(value.customType, value.content, value.display, value.details),
			reply: () => session.getToolDefinition("ask_reply")!.execute("reply", {
				questionId: card.questionId, answer: "green",
			}, undefined, undefined, runner.createToolContext("reply", undefined)),
		};
	}
	const compact = (keep: string | null = null) => manager.appendCompaction("same summary", keep, 100);
	const context = () => runner.emitContext(manager.buildSessionProjection().messages);
	async function visible() {
		const messages = await context();
		return messages.flatMap(message => message.role === "custom" && message.customType === "mpep-ask-child"
			? [(message.details as { questionId: string }).questionId] : []);
	}
	return { session, manager, client, item, pool, controller, state, questions, ask, compact, context, visible };
}

test("only a matching original ticket removed by a valid cut qualifies; no ordinary history is reconstructed", async t => {
	const { ask, compact, visible, session, manager } = await scenario(t);
	const original = ask();
	const source = original.save();
	const copied = ask();
	copied.save(structuredClone(copied.notice));
	const changed = ask();
	changed.save({ ...changed.notice, content: "changed" });
	const absent = ask();
	manager.appendMessage({ role: "user", content: String(absent.notice.content), timestamp: 1 });
	const retained = compact(source);
	const onlySummary = () => manager.buildSessionProjection().messages.filter(message => message.role === "compactionSummary");
	// Removing a retained message from a request alone is not compaction.
	assert.deepEqual(await session.extensionRunner.emitContext(onlySummary()), onlySummary());
	compact("nonexistent");
	assert.deepEqual(await visible(), []);
	compact(retained);
	assert.deepEqual(await visible(), [original.id]);
});

test("same text is not identity; preserve both IDs once and never undo context edits", async t => {
	const { ask, compact, manager, context, session, visible } = await scenario(t);
	const first = ask();
	const second = ask();
	const firstId = first.save();
	const secondId = second.save();
	const replaced = ask();
	manager.appendContextEdit(replaced.save(), { content: replaced.notice.content });
	compact();
	assert.deepEqual(await visible(), [first.id, second.id]);
	const projected = await context();
	assert.deepEqual(await session.extensionRunner.emitContext(projected), projected);
	manager.appendContextEdit(firstId, null);
	assert.deepEqual(await visible(), [second.id]);
	manager.appendContextEdit(secondId, { content: "redacted" });
	compact();
	assert.deepEqual(await visible(), []);
});

test("leaving and returning to a shared compacted ancestor revokes projection, not the live question", async t => {
	const { ask, compact, session, manager, visible, questions } = await scenario(t);
	const pending = ask();
	pending.save();
	const cut = compact();
	const leaf = manager.appendCustomEntry("branch-marker", {});
	assert.deepEqual(await visible(), [pending.id]);
	await session.navigateTree(cut);
	assert.deepEqual(await visible(), []);
	await session.navigateTree(leaf);
	assert.deepEqual(await visible(), []);
	assert.equal(questions["pending"].size, 0);
});

for (const change of ["generation", "dispatch", "lease", "cancel"] as const) {
	test(`a ${change} change cannot revive an earlier question`, async t => {
		const { ask, compact, state, controller, visible, pool, item, questions } = await scenario(t);
		const pending = ask();
		pending.save();
		compact();
		state.ownership = "retry";
		assert.deepEqual(await visible(), []);
		state.ownership = "owned";
		assert.deepEqual(await visible(), [pending.id]);
		if (change === "generation") state.current = false;
		if (change === "dispatch") item.meta.dispatchId = randomUUID();
		if (change === "lease") pool["leases"].set(item, {} as InstanceLease);
		if (change === "cancel") controller.abort();
		assert.deepEqual(await visible(), []);
		assert.equal(questions["pending"].size, 0);
	});
}

for (const outcome of ["started", "queued", "rejected"] as const) {
	test(`sending and unknown writes stay hidden; late ${outcome} is not guessed`, async t => {
		const { ask, compact, client, visible } = await scenario(t);
		const pending = ask();
		pending.save();
		compact();
		const entered = Promise.withResolvers<AskReplyState>();
		const finish = Promise.withResolvers<never>();
		t.mock.method(client, "getState", async () => ({}));
		const replyToAsk: RpcSubprocess["replyToAsk"] = (_prompt, _card, _answer, state) => {
			assert.ok(state);
			entered.resolve(state);
			return finish.promise;
		};
		t.mock.method(client, "replyToAsk", replyToAsk);
		const reply = assert.rejects(pending.reply(), /unknown receipt/);
		const receipt = await entered.promise;
		assert.deepEqual(await visible(), []);
		finish.reject(new Error("unknown receipt"));
		await reply;
		assert.deepEqual(await visible(), []);
		receipt.outcome = outcome;
		assert.deepEqual(await visible(), outcome === "rejected" ? [pending.id] : []);
	});
}
