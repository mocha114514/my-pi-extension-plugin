import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import installContinue from "../../mpep/continue/index.ts";

// Keep the session, command dispatcher, tool loop and transcript real. Only the
// provider is scripted. The in-memory loader never discovers user extensions.
async function fixture(t: TestContext, retry = false) {
	const cwd = join(process.cwd(), "vb-test", "continue", randomUUID());
	const previous = process.env;
	process.env = { PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1", HOME: cwd, USERPROFILE: cwd };
	t.after(() => { process.env = previous; });
	const manager = SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false }, retry: { enabled: retry, maxRetries: 1, baseDelayMs: 500 },
	});
	const calls = { tool: 0, starts: 0, settled: 0 };
	let interrupt: (() => void) | undefined;
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [installContinue, pi => {
			pi.on("before_agent_start", () => { calls.starts++; });
			pi.on("agent_settled", () => { calls.settled++; });
			pi.registerTool({
				name: "step", label: "Step", description: "Run a test step", parameters: Type.Object({}),
				async execute() {
					calls.tool++;
					interrupt?.();
					return { content: [{ type: "text", text: "step result" }], details: {}, terminate: !!interrupt };
				},
			});
		}],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);

	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = createFauxCore({});
	const requests: unknown[] = [];
	t.mock.method(modelRuntime, "hasConfiguredAuth", (provider: string) => provider === faux.provider);
	t.mock.method(modelRuntime, "streamSimple", (...args: Parameters<typeof faux.streamSimple>) => {
		requests.push(structuredClone(args[1].messages));
		return faux.streamSimple(...args);
	});
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	const errors: string[] = [];
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
		assert.deepEqual(errors, []);
	});
	await session.bindExtensions({
		mode: "tui", uiContext: { notify() {} } as unknown as ExtensionUIContext, onError: error => errors.push(error.error),
	});
	const resume = () => session.prompt("/m-continue");
	const roles = () => manager.getBranch().flatMap(entry => {
		if (entry.type === "custom_message") return ["custom"];
		return entry.type === "message" && entry.message.role !== "system" ? [entry.message.role] : [];
	});
	return {
		session, manager, faux, requests, calls, resume, roles,
		stopDuringTool() { interrupt = () => { void session.abort(); }; },
	};
}

const step = () => fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
const failure = () => fauxAssistantMessage("partial answer", { stopReason: "error", errorMessage: "503 Service Unavailable" });

test("m-continue retries the failed request, retaining tool results and raw history without a new message", async t => {
	const { session, manager, faux, requests, calls, resume, roles } = await fixture(t);
	faux.setResponses([step(), failure(), fauxAssistantMessage("done")]);
	await session.prompt("work");
	const failed = manager.getLeafEntry();
	assert.ok(failed?.type === "message" && failed.message.role === "assistant" && failed.message.stopReason === "error");
	await session.sendCustomMessage({ customType: "later", content: "next prompt only", display: false }, { deliverAs: "nextTurn" });
	await resume();
	assert.equal(requests.length, 3);
	assert.deepEqual(requests[2], requests[1]);
	assert.deepEqual(calls, { tool: 1, starts: 1, settled: 2 });
	assert.deepEqual(roles(), ["user", "assistant", "toolResult", "assistant", "assistant"]);
	assert.equal(manager.getEntry(failed.id), failed);
	assert.ok(!session.messages.includes(failed.message));
	assert.equal(session.getLastAssistantText(), "done");
	assert.ok(session.isIdle);

	const branch = manager.getBranch();
	await resume();
	assert.deepEqual(manager.getBranch(), branch);
	assert.equal(requests.length, 3);
	faux.appendResponses([fauxAssistantMessage("next answer")]);
	await session.prompt("next");
	assert.deepEqual(roles().slice(-3), ["user", "custom", "assistant"]);
});

test("m-continue resumes after Esc during generation and ignores empty or busy sessions", async t => {
	const { session, faux, requests, resume, roles } = await fixture(t);
	await resume();
	assert.equal(requests.length, 0);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("not delivered");
		},
		fauxAssistantMessage("recovered"),
	]);
	const run = session.prompt("initial request");
	await entered.promise;
	const stop = session.abort();
	release.resolve();
	await Promise.all([run, stop]);
	const last = session.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "aborted");
	await Promise.all([resume(), resume()]);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[1], requests[0]);
	assert.deepEqual(roles(), ["user", "assistant", "assistant"]);
	assert.equal(session.getLastAssistantText(), "recovered");
});

test("m-continue preserves a tool batch that ended on Esc without another assistant response", async t => {
	const { session, faux, calls, resume, roles, stopDuringTool } = await fixture(t);
	stopDuringTool();
	faux.setResponses([step(), fauxAssistantMessage("done")]);
	await session.prompt("run tool");
	assert.deepEqual(roles(), ["user", "assistant", "toolResult"]);
	await resume();
	assert.equal(calls.tool, 1);
	assert.deepEqual(roles(), ["user", "assistant", "toolResult", "assistant"]);
	assert.equal(session.getLastAssistantText(), "done");
});

test("m-continue after cancelling retry backoff does not omit the previous message twice", async t => {
	const { session, manager, faux, requests, resume } = await fixture(t, true);
	faux.setResponses([failure(), fauxAssistantMessage("done")]);
	session.subscribe(event => {
		if (event.type === "auto_retry_start") queueMicrotask(() => session.abortRetry());
	});
	await session.prompt("retry");
	const edits = () => manager.getBranch().filter(entry => entry.type === "context_edit");
	assert.equal(edits().length, 1);
	assert.equal(requests.length, 1);
	await resume();
	assert.equal(edits().length, 1);
	assert.deepEqual(requests[1], requests[0]);
	assert.equal(session.getLastAssistantText(), "done");
});
