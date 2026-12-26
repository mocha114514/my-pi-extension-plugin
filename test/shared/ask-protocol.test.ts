import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFauxCore, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import {
	askChildEnv, askReplyPrompt, askResultDetails, createAskCard, createAskChannel,
	getAskBridge, provideAskBridge, readAskChannel, readChildAsk, requireAskReceipt,
} from "../../mpep/shared/ask.ts";

// This path is never created. SDK resources and session logs stay in memory.
const cwd = join(tmpdir(), `ask-protocol-${randomUUID()}`);

function identity(sessionManager = SessionManager.inMemory(cwd)) {
	return { sessionManager, modelRegistry: {} as ExtensionContext["modelRegistry"] };
}

test("Ask protocol: Pi's event bus resolves the active local bridge synchronously, not across runtimes", () => {
	const events = createEventBus();
	const host = { events };
	const ctx = identity();
	let active = ["ask"];
	const provider = { events, getActiveTools: () => active };
	assert.equal(getAskBridge(host, ctx), undefined);
	const close = provideAskBridge(provider, () => assert.fail("inactive bridge"), ctx);
	assert.equal(getAskBridge(host, ctx), undefined);
	active = ["ask_reply"];
	const bridge = getAskBridge(host, ctx);
	assert.ok(bridge);
	assert.equal(getAskBridge(host, ctx), bridge);
	assert.equal(getAskBridge({ events: createEventBus() }, ctx), undefined);
	active = [];
	assert.equal(getAskBridge(host, ctx), undefined);
	const request = {
		card: createAskCard("Which?"), source: "worker", taskId: "original",
		deliver: async () => "queued" as const,
	};
	assert.equal(bridge.register(request), undefined);
	close();
	active = ["ask_reply"];
	assert.ok(bridge.signal.aborted);
	assert.equal(bridge.register(request), undefined);
	assert.equal(getAskBridge(host, ctx), undefined);
});

test("Ask protocol: unscoped v1 lookups and providers cannot cross into a scoped binding", () => {
	const events = createEventBus();
	const pi = { events, getActiveTools: () => ["ask_reply"] };
	const ctx = identity();
	const legacy = "mpep:ask:lookup:v1";
	const off = events.on(legacy, accept => {
		if (typeof accept === "function") accept({ signal: new AbortController().signal });
	});
	assert.equal(getAskBridge(pi, ctx), undefined);
	off();
	const close = provideAskBridge(pi, () => assert.fail("unexpected registration"), ctx);
	let exposed = false;
	events.emit(legacy, () => { exposed = true; });
	assert.equal(exposed, false);
	assert.equal(getAskBridge(pi, undefined), undefined);
	const unbound = { sessionManager: ctx.sessionManager } as typeof ctx;
	assert.equal(getAskBridge(pi, unbound), undefined);
	const peer = SessionManager.inMemory(cwd, { id: ctx.sessionManager.getSessionId() });
	assert.equal(getAskBridge(pi, { ...ctx, sessionManager: peer }), undefined);
	assert.ok(getAskBridge(pi, ctx));
	close();
	const stop = provideAskBridge(pi, () => assert.fail("unbound provider"), unbound);
	assert.equal(getAskBridge(pi, ctx), undefined);
	stop();
});

test("Ask protocol: a same-ID archive replacement invalidates lookup and cached registration", () => {
	const ctx = identity();
	const manager = ctx.sessionManager;
	const pi = { events: createEventBus(), getActiveTools: () => ["ask_reply"] };
	const close = provideAskBridge(pi, () => assert.fail("stale registration"), ctx);
	const bridge = getAskBridge(pi, ctx);
	assert.ok(bridge);
	const header = manager.getHeader()!;
	manager.newSession({ id: header.id });
	assert.notEqual(manager.getHeader(), header);
	assert.equal(getAskBridge(pi, ctx), undefined);
	assert.equal(bridge.register({
		card: createAskCard("Which?"), source: "worker", taskId: "task", deliver: async () => "queued",
	}), undefined);
	close();
});

test("Ask protocol: two Pi runners on one bus and manager keep separate registrations and replies", async t => {
	const eventBus = createEventBus();
	const sessionManager = SessionManager.inMemory(cwd);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const model = createFauxCore({}).getModel();
	const sessions: AgentSession[] = [];
	t.after(async () => {
		for (const session of sessions) session.dispose();
		await modelRuntime.dispose();
	});

	async function host() {
		const settingsManager = SettingsManager.inMemory({});
		const notices: unknown[] = [];
		let caller!: ExtensionAPI;
		const loader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager, eventBus,
			noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			// Separate extension APIs; only the notification sink is synthetic.
			extensionFactories: [pi => {
				installAsk({ ...pi, sendMessage(message) { notices.push(message); } }, () => assert.fail("unexpected UI"), {});
			}, pi => { caller = pi; }],
		});
		const extensions = loader.getExtensions();
		const inline = await loader["loadExtensionFactories"](extensions.runtime);
		assert.deepEqual(inline.errors, []);
		extensions.extensions.push(...inline.extensions);
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager, resourceLoader: loader, modelRuntime, model, noTools: "builtin",
		});
		sessions.push(session);
		const bind = () => session.bindExtensions({ mode: "rpc" });
		await bind();
		const context = () => session.extensionRunner.createToolContext("reply", undefined);
		const lookup = () => getAskBridge(caller, context());
		const definition = session.getToolDefinition("ask_reply")!;
		const reply = (questionId: string, ctx = context()) => definition.execute(
			"reply", { questionId, answer: "answer" }, undefined, undefined, ctx,
		);
		return { session, notices, bind, context, lookup, reply };
	}

	const a = await host();
	const original = a.lookup();
	assert.ok(original);
	const b = await host();
	const peer = b.lookup();
	assert.ok(peer && peer !== original);
	assert.equal(a.lookup(), original);
	const card = createAskCard("Which?");
	const answers: string[] = [];
	assert.ok(original.register({
		card, source: "worker", taskId: "task",
		async deliver(answer) { answers.push(answer); return "queued"; },
	}));
	assert.equal(a.notices.length, 1);
	assert.equal(b.notices.length, 0);
	await assert.rejects(b.reply(card.questionId), /No pending/);
	await assert.rejects(a.reply(card.questionId, b.context()), /not active/);
	a.session.setActiveToolsByName(["ask"]);
	assert.equal(a.lookup(), undefined);
	assert.equal(b.lookup(), peer);
	await assert.rejects(a.reply(card.questionId), /not active/);
	assert.deepEqual(answers, []);
	a.session.setActiveToolsByName(["ask", "ask_reply"]);
	await a.bind();
	assert.equal(a.lookup(), original);
	await a.reply(card.questionId);
	assert.deepEqual(answers, ["answer"]);
	await a.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
	assert.ok(original.signal.aborted);
	assert.equal(a.lookup(), undefined);
	assert.equal(b.lookup(), peer);
});

test("Ask protocol: only the direct child's successful final tool event carries a card", () => {
	const channel = createAskChannel();
	const next = createAskChannel();
	const inherited = askChildEnv(channel);
	assert.notEqual(channel, next);
	assert.equal(readAskChannel({ ...inherited, ...askChildEnv() }), undefined);
	assert.equal(readAskChannel({ ...inherited, ...askChildEnv(next) }), next);
	assert.equal(readAskChannel(askChildEnv("invalid")), undefined);
	const card = createAskCard("Which?\n继续？", ["A", "B"]);
	const event = {
		type: "tool_execution_end", toolName: "ask", toolCallId: "call-1", isError: false,
		result: { details: askResultDetails(channel, card), content: [] },
	};
	assert.deepEqual(readChildAsk(JSON.parse(JSON.stringify(event)), channel), card);
	assert.equal(readChildAsk(event, undefined), undefined);
	assert.equal(readChildAsk(event, next), undefined);
	for (const override of [
		{ type: "message_end" }, { type: "tool_execution_update" }, { toolName: "ask_reply" },
		{ isError: true }, { isError: undefined }, { result: { details: { card } } },
		{ result: { details: { channel, card: { ...card, options: [42] } } } },
		{ result: { details: { channel, card: { ...card, questionId: "" } } } },
	]) assert.equal(readChildAsk({ ...event, ...override }, channel), undefined);
});

test("Ask protocol: reply preserves provenance and exact text, RPC owns the request ID and receipt", () => {
	const card = createAskCard("Which timezone?", ["UTC"]);
	const answer = "UTC+8\n\"local\"";
	const prompt = askReplyPrompt("Christina", card, answer);
	assert.equal(prompt.type, "prompt");
	assert.equal(prompt.streamingBehavior, "steer");
	assert.ok(!("id" in prompt));
	assert.match(prompt.message, /not a user decision or approval/);
	assert.deepEqual(JSON.parse(prompt.message.split("\n")[1]), {
		source: "Christina", questionId: card.questionId, question: card.question, answer,
	});
	for (const disposition of ["queued", "started"]) {
		assert.equal(requireAskReceipt({ disposition }), disposition);
	}
	for (const data of [undefined, null, true, { success: true }, { disposition: "handled" }]) {
		assert.throws(() => requireAskReceipt(data), /did not confirm/);
	}
});
