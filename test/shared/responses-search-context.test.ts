import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after, type TestContext } from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { AssistantMessage, Message, Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import type { ContextEvent, Extension, ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { CitationCollector, type MpepWebSearchTextContent } from "../../mpep/responses-openai-hosted-tools/citations.ts";

// Redirect Pi before any runtime import. Only session lifecycle tests create
// this isolated profile; other tests project history without a session_start.
const previousDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = join(process.cwd(), "vb-test", "responses-search-context", randomUUID());
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
	if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousDir;
});

const { createEventBus, createExtensionRuntime, ExtensionRunner, getAgentDir, SessionManager, convertToLlm } =
	await import("@earendil-works/pi-coding-agent");
assert.equal(getAgentDir(), agentDir);
const { getCacheDir } = await import("../../mpep/shared/paths.ts");
const cache = join(agentDir, "mpep-cache");
assert.equal(getCacheDir(), cache);
const { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage, normalizeContext, resolveTranscript } =
	await import("@earendil-works/pi-ai");
const { default: search } = await import("../../mpep/responses-openai-hosted-tools/index.ts");

// Pi's inline factory loader is internal. Resolve it next to the installed SDK
// so registration and both event phases run without discovery of local extensions.
const { loadExtensionFromFactory } = await import(new URL(
	"./core/extensions/loader.js",
	resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
).href);

test("hosted tools: attach_video is registered through Pi as a tool, not a slash command", async () => {
	// A failed bridge import must not break search, but it must not pass this integration check either.
	const extension: Extension = await loadExtensionFromFactory(
		search, process.cwd(), createEventBus(), createExtensionRuntime(),
	);
	assert.ok(extension.tools.has("attach_video"));
	assert.equal(extension.commands.has("attach_video"), false);
});

async function runnerFor(
	factories: ExtensionFactory[], active: string[] = [], registry?: ModelRegistry, selected?: Model<string>,
) {
	const runtime = createExtensionRuntime();
	runtime.getActiveTools = () => [...active];
	runtime.setActiveTools = () => assert.fail("Request projection must not change the active tools");
	const bus = createEventBus();
	const cwd = process.cwd();
	const extensions: Extension[] = [];
	for (const factory of factories) {
		extensions.push(await loadExtensionFromFactory(factory, cwd, bus, runtime));
	}
	const runner = new ExtensionRunner(
		extensions, runtime, cwd, SessionManager.inMemory(cwd), registry ?? ({} as ModelRegistry),
	);
	if (registry) {
		// Pi creates a fresh context for each event, backed by the same manager
		// and the active agent run's signal. No provider requests leave this runner.
		const { signal } = new AbortController();
		runner.bindCore(runtime, { getSignal: () => signal, getModel: () => selected } as Parameters<typeof runner.bindCore>[1]);
	}
	runner.onError(({ event, error }) => assert.fail(`${event}: ${error}`));
	return runner;
}

async function project(history: Message[], ...factories: ExtensionFactory[]) {
	const runner = await runnerFor(factories);
	return runner.emitContext(history);
}

function citedAnswer() {
	const id = "msg_docs";
	const text = "See docs";
	const url = "https://example.test/docs";
	const source: AssistantMessage = {
		...fauxAssistantMessage([
			{ type: "text", text, textSignature: JSON.stringify({ v: 1, id, phase: "commentary" }) },
			{ type: "text", text: "Unrelated text" },
			fauxToolCall("lookup", {}, { id: "call_1" }),
		], { timestamp: 2, responseId: "resp_docs", stopReason: "toolUse" }),
		api: "openai-responses",
	};
	const item = {
		type: "message", id,
		content: [{
			type: "output_text", text,
			annotations: [{ type: "url_citation", url, text: "docs", start_index: 4, end_index: 8 }],
		}],
	};
	const collector = new CitationCollector();
	collector.observe({ type: "response.output_item.done", response_id: source.responseId, item });
	const displayed = collector.apply(source);
	assert.ok(displayed);
	const block = displayed.content[0] as MpepWebSearchTextContent;
	assert.equal(block.text, `See [docs](${url})`);
	assert.equal(block.mpepWebSearch?.sourceText, text);
	return { displayed, source, item };
}

function transcript(answer: AssistantMessage): Message[] {
	return [
		{
			role: "system", timestamp: 0, content: "Base", sections: { mode: "initial" },
			toolsAdded: [{ name: "lookup", description: "Look up", parameters: { type: "object" } }],
		},
		{ role: "user", timestamp: 1, content: "Question" },
		answer,
		{
			role: "toolResult", timestamp: 3, toolCallId: "call_1", toolName: "lookup", isError: false,
			content: [{ type: "text", text: "Result" }],
		},
		{ role: "system", timestamp: 4, content: [{ type: "text", text: "Later" }], sections: { mode: "later" } },
		fauxAssistantMessage("Done", { timestamp: 5 }),
		{
			role: "system", timestamp: 6, content: "", toolsRemoved: [{ name: "lookup" }],
			toolsAdded: [{ name: "check", description: "Check", parameters: { type: "object" } }],
		},
		{ role: "user", timestamp: 7, content: "Follow-up" },
	];
}

async function setupProfile(t: TestContext, provider: string, models: object[]) {
	assert.equal(getAgentDir(), agentDir);
	assert.equal(getCacheDir(), cache);
	await mkdir(dirname(agentDir), { recursive: true });
	await mkdir(agentDir);
	t.after(() => rm(agentDir, { recursive: true, force: true }));
	const config = { providers: { [provider]: { models } } };
	await writeFile(join(agentDir, "models.json"), JSON.stringify(config), { flag: "wx" });
}

test("Responses lifecycle: late models, changed APIs, external ownership and SDK disposal", async (t) => {
	const { cleanupSessionResources } = await import("@earendil-works/pi-ai");
	const { default: ws } = await import("../../mpep/responses-ws/index.ts");
	const model = { id: "late", api: "openai-responses", provider: "fixture" } as Model<string>;
	await setupProfile(t, model.provider, [{
		id: model.id, ws: true, "openai-hosted-tools": { web_search: true, video_read: true },
	}]);

	// Emulate a dynamic provider with non-enumerable capabilities and methods
	// that cannot be called with a plain-object clone as their receiver.
	let catalog: Model<string>[] = [];
	let foreign: Provider | undefined;
	let sent: StreamOptions | undefined;
	class DynamicProvider {
		readonly id = model.provider;
		#current = () => catalog;
		get chatApis() { return ["openai-responses"]; }
		get imageApis() { return ["fixture-image"]; }
		get classifierApis() { return ["fixture-classifier"]; }
		getDefaultModelId() { return this.#current()[0]?.id; }
		getModels() { return this.#current(); }
		streamSimple(_model: Model<string>, _context: unknown, options?: StreamOptions) {
			assert.equal(this, base);
			sent = options;
		}
	}
	const base = new DynamicProvider() as unknown as Provider;
	const runtime = { async prepareRequest() { return { provider: base, model }; } };
	const original = runtime.prepareRequest;
	const registry = {
		runtime,
		getRegisteredNativeProvider: () => foreign,
		getRegisteredProviderConfig: () => undefined,
		getProvider: () => base,
		hasConfiguredAuth: () => true,
	} as unknown as ModelRegistry;
	const selected = { ...model, api: "pi-virtual", id: "virtual" };
	const runner = await runnerFor([ws, search], ["read_video"], registry, selected);
	const genericVisible = async () => {
		const [head] = await runner.emitContext([{
			role: "system", timestamp: 0, content: "",
			toolsAdded: [{ name: "read_video", description: "Read video", parameters: { type: "object" } }],
		}]);
		return head.role === "system" && head.toolsAdded?.[0]?.name === "read_video";
	};
	const sessionId = runner.createContext().sessionManager.getSessionId();
	const start = () => runner.emitBeforeAgentStart({ messageType: "user", prompt: "fixture" }, { cwd: agentDir });
	const fetch = async () => assert.fail("Unexpected HTTP request");
	const onPayload = () => undefined;
	const check = async (enabled: boolean) => {
		const { provider } = await runtime.prepareRequest();
		assert.deepEqual(provider.chatApis, base.chatApis);
		assert.deepEqual(provider.imageApis, base.imageApis);
		assert.deepEqual(provider.classifierApis, base.classifierApis);
		assert.equal(provider.getDefaultModelId?.(), catalog[0]?.id);
		assert.equal(provider.getModels(), catalog);
		sent = undefined;
		provider.streamSimple(model, normalizeContext({ messages: [] }), { fetch, onPayload });
		const options = sent as StreamOptions | undefined;
		assert.ok(options);
		assert.equal(options.fetch !== fetch, enabled);
		assert.equal(options.onPayload !== onPayload, enabled);
	};

	await runner.emit({ type: "session_start", reason: "startup" });
	await start();
	assert.equal(runtime.prepareRequest, original);
	assert.equal(await genericVisible(), true);
	catalog = [model];
	await start();
	await check(true);
	catalog = [{ ...model, api: "other-api" }];
	await check(false);
	catalog = [];
	await start();
	await check(false);
	catalog = [model];
	await start();
	await check(true);

	foreign = base;
	await check(false);
	await start();
	assert.equal(runtime.prepareRequest, original);
	assert.equal(foreign, base);
	assert.equal(await genericVisible(), false);
	foreign = undefined;
	await start();
	await check(true);
	await runner.emit({ type: "session_shutdown", reason: "reload" });
	assert.equal(runtime.prepareRequest, original);

	await runner.emit({ type: "session_start", reason: "reload" });
	await start();
	cleanupSessionResources("unrelated-session");
	await check(true);
	// Direct SDK disposal invalidates extension APIs without sending shutdown.
	runner.invalidate();
	cleanupSessionResources(sessionId);
	assert.equal(runtime.prepareRequest, original);
	await check(false);
});

test("hosted video: an unauthenticated external A cannot suppress read_video on virtual route B", async (t) => {
	const external = "fixture-a";
	await setupProfile(t, external, [{ id: "native", "openai-hosted-tools": { video_read: true } }]);
	// Registration queues availability checks for every built-in. Supply only
	// synthetic state, including a dummy Vertex key to avoid ambient ADC probes.
	const env = process.env;
	process.env = {
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir, HOME: agentDir, USERPROFILE: agentDir,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	t.after(() => { process.env = env; });
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const { InMemoryCredentialStore, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
	const { ModelRuntime, ModelRegistry } = await import("@earendil-works/pi-coding-agent");
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	t.after(() => runtime.dispose());
	const registry = new ModelRegistry(runtime);
	const b = runtime.getModels("openai").find(m => m.api === "openai-responses");
	assert.ok(b);
	await runtime.setRuntimeApiKey(b.provider, "sk-offline");
	registry.registerProvider(external, {
		api: "openai-responses", baseUrl: "https://fixture.invalid/v1",
		models: [{ id: "native", name: "Native", reasoning: false, input: ["text"],
			cost: b.cost, contextWindow: 32000, maxTokens: 1024 }],
	});
	const a = registry.find(external, "native");
	assert.ok(a);
	let target = a;
	registry.registerVirtualModel({
		provider: b.provider, id: "fixture-route", name: "Fixture route",
		route: () => ({ model: target, thinkingLevel: "off" }),
	});
	await registry.refresh({ allowNetwork: false });
	const virtual = registry.find(b.provider, "fixture-route");
	assert.ok(virtual);
	const resolve = () => runtime.resolveModel(virtual, [], { reason: "direct", thinkingLevel: "off" });
	assert.equal(registry.hasConfiguredAuth(a), false);
	await assert.rejects(resolve, /no credentials/);
	const runner = await runnerFor([search], ["read_video", "attach_video"], registry, virtual);
	await runner.emit({ type: "session_start", reason: "startup" });
	t.after(async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); });
	await runner.emitBeforeAgentStart({ messageType: "user", prompt: "fixture" }, { cwd: agentDir });
	const context = () => runner.emitContext([{
		role: "system", timestamp: 0, content: "",
		toolsAdded: ["read_video", "attach_video"].map(name => ({ name, description: name, parameters: { type: "object" } })),
	}]);

	// Inspect what the real Responses adapter sends, not only the pre-route tool list.
	target = b;
	let names: string[] = [];
	const reply = await registry.streamSimple(virtual, { messages: convertToLlm(await context()) }, {
		maxRetries: 0,
		fetch: async (input, init) => {
			const body = await new Request(input, init).json() as { tools?: { name: string }[] };
			names = body.tools?.map(tool => tool.name) ?? [];
			const item = { type: "function_call", id: "fc_video", call_id: "call_video", name: "read_video", arguments: "{}" };
			const events = [
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { status: "completed", output: [item] } },
			];
			return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	assert.equal(reply.provider, b.provider);
	assert.equal(reply.stopReason, "toolUse", reply.errorMessage ?? "Expected a tool call from B");
	const call = reply.content.find(block => block.type === "toolCall");
	assert.ok(call);
	await runner.emitMessageEnd({ type: "message_end", message: reply });
	const permission = await runner.emitToolCall({ type: "tool_call", toolName: call.name, toolCallId: call.id, input: {} });
	assert.deepEqual({ names, blocked: permission?.block === true }, { names: ["read_video"], blocked: false });

	// Once A can actually be chosen, keep the existing fail-closed policy.
	await runtime.setRuntimeApiKey(external, "sk-offline-a");
	target = a;
	assert.equal((await resolve()).model.provider, external);
	const [head] = await context();
	assert.equal(head.role, "system");
	assert.deepEqual(head.toolsAdded ?? [], []);
	assert.equal(network.mock.callCount(), 0);
});

test("hosted images: publish image-only and mixed replies, then replay only the provider content", async (t) => {
	const { source, displayed, item } = citedAnswer();
	const { api, provider } = source;
	const models = [
		{ id: "images-only", "openai-hosted-tools": { image_generation: true } },
		{ id: source.model, "openai-hosted-tools": { web_search: true, image_generation: true } },
	];
	await setupProfile(t, provider, models);
	let foreign: Provider | undefined;
	const base = { id: provider, getModels: () => models.map(({ id }) => ({ api, provider, id })) };
	const runtime = { async prepareRequest() { return { provider: base }; } };
	const original = runtime.prepareRequest;
	const registry = {
		runtime,
		getRegisteredNativeProvider: () => foreign,
		getRegisteredProviderConfig: () => undefined,
		getProvider: () => base,
	} as unknown as ModelRegistry;
	const runner = await runnerFor([search], [], registry);
	const notices: unknown[] = [];
	runner.setUIContext({ ...runner.getUIContext(), notify: (text, level) => { notices.push({ text, level }); } });
	await runner.emit({ type: "session_start", reason: "startup" });
	await runner.emitBeforeAgentStart({ messageType: "user", prompt: "fixture" }, { cwd: agentDir });
	assert.notEqual(runtime.prepareRequest, original);
	await runner.emit({ type: "agent_start" });

	const image = {
		type: "image_generation_call", id: "ig_test", status: "completed",
		result: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>').toString("base64"),
	};
	const observe = (message: AssistantMessage, output: unknown[]) => runner.emit({
		type: "provider_stream_event", api, provider, model: message.model,
		data: { type: "response.completed", response: { id: message.responseId, status: "completed", output } },
	});
	const finish = (message: AssistantMessage) => runner.emitMessageEnd({ type: "message_end", message });
	const empty: AssistantMessage = {
		...source, model: "images-only", responseId: "resp_img", content: [], stopReason: "stop",
	};
	await observe(empty, [image]);
	const only = await finish(empty);
	assert.ok(only?.role === "assistant" && only.content.length === 1);
	const link = only.content[0];
	assert.ok(link.type === "text" && link.text.includes(pathToFileURL(cache).href));
	assert.deepEqual(notices, []);

	await observe(source, [item, image, { ...image, id: "ig_bad", result: "not-valid-image-data" }]);
	const mixed = await finish(source);
	assert.ok(mixed?.role === "assistant");
	assert.deepEqual(mixed.content.slice(0, -1), displayed.content);
	const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
	assert.deepEqual(notices, [{ text: translate("responsesHostedTools.imageFailed"), level: "warning" }]);

	// Losing the route must stop collection. Ending the run must then discard
	// the pending response without deleting either previously published image.
	const pending = { ...empty, responseId: "resp_pending" };
	await observe(pending, [image]);
	foreign = base as unknown as Provider;
	const detached = { ...empty, responseId: "resp_detached" };
	await observe(detached, [image]);
	assert.equal(await finish(detached), undefined);
	await runner.emit({ type: "agent_end", messages: [only, mixed] });
	assert.equal(await finish(pending), undefined);
	await runner.emit({ type: "session_shutdown", reason: "quit" });
	assert.equal(runtime.prepareRequest, original);
	assert.equal((await readdir(cache, { recursive: true })).filter(file => file.endsWith(".svg")).length, 2);

	// A new extension instance without loaded rules still strips display-only links.
	assert.deepEqual(await project([only], search), [empty]);
	assert.deepEqual(await project(transcript(mixed), search), transcript(source));
});

test("search context: restore signed text only for the request, preserving prompt and tool updates in place", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const snapshot = structuredClone(history);
	const projected = await project(history, search);
	assert.deepEqual(history, snapshot);
	assert.deepEqual(projected.find(message => message.role === "assistant"), source);
	assert.deepEqual(projected, transcript(source));
});

test("hosted tools: Pi chains video permissions and citation restoration on the same request", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const head = history[0];
	assert.ok(head.role === "system");
	const generic = { name: "read_video", description: "Read video", parameters: { type: "object" } };
	head.toolsAdded = [...(head.toolsAdded ?? []), generic, { ...generic, name: "attach_video" }];
	const snapshot = structuredClone(history);
	const active = ["lookup", "read_video"];
	const runner = await runnerFor([search], active);
	const projected = await runner.emitContext(history);
	const expected = transcript(source);
	assert.ok(expected[0].role === "system");
	expected[0].toolsAdded?.push(generic);
	assert.deepEqual(projected, expected);
	assert.deepEqual(history, snapshot);

	// The message_end observer must survive the search handler, and permissions
	// must be checked again if Pi revokes the tool after building the request.
	const call = fauxToolCall("read_video", {}, { id: "call_video" });
	await runner.emitMessageEnd({ type: "message_end", message: { ...source, content: [call] } });
	const event = { type: "tool_call" as const, toolName: call.name, toolCallId: call.id, input: {} };
	assert.notEqual((await runner.emitToolCall(event))?.block, true);
	active.pop();
	assert.equal((await runner.emitToolCall(event))?.block, true);
});

test("search context: signature matching uses Pi's exact JSON prefix and preserves raw legacy IDs", () => {
	const { source, item } = citedAnswer();
	const signature = ' {"v":1,"id":"msg_docs"}';
	const message: AssistantMessage = { ...source, content: [{ type: "text", text: "See docs", textSignature: signature }] };
	const collector = new CitationCollector();
	collector.observe({ type: "response.output_item.done", response_id: message.responseId, item });
	assert.equal(collector.apply(message), undefined);
	collector.observe({ type: "response.output_item.done", response_id: message.responseId, item: { ...item, id: signature } });
	assert.ok(collector.apply(message));

	// A valid v1 envelope with no usable ID is not itself a legacy ID.
	const empty = '{"v":1,"id":""}';
	collector.observe({ type: "response.output_item.done", response_id: message.responseId, item: { ...item, id: empty } });
	assert.equal(collector.apply({ ...message, content: [{ type: "text", text: "See docs", textSignature: empty }] }), undefined);
});

test("search context: clean compaction, split turns and edited branches without changing history or image receipts", async () => {
	const runner = await runnerFor([search]);
	const { displayed, source } = citedAnswer();
	const link = { type: "text" as const, text: "local image", mpepImageGeneration: { version: 1 } };
	const enhanced = { ...displayed, content: [...displayed.content, link] };
	const receipt = {
		role: "custom", customType: "mpep-image-generation-result", content: "Saved locally: example.png",
		timestamp: 3, display: false,
	};
	const original = [enhanced, receipt];
	const snapshot = structuredClone(original);
	const preparation = { messagesToSummarize: original, turnPrefixMessages: [enhanced] };
	const signal = new AbortController().signal;
	await runner.emit({
		type: "session_before_compact", signal, preparation, reason: "manual", branchEntries: [], willRetry: false,
	} as unknown as import("@earendil-works/pi-coding-agent").SessionBeforeCompactEvent);
	assert.deepEqual(preparation.messagesToSummarize, [source, receipt]);
	assert.deepEqual(preparation.turnPrefixMessages, [source]);
	assert.deepEqual(original, snapshot);

	const message = { type: "message", id: "a", message: enhanced };
	const edit = { type: "context_edit", targetId: "a", replacement: { content: enhanced.content } };
	const omitted = { ...edit, replacement: null };
	const entries = [message, edit, omitted];
	const branch = entries.slice();
	const before = structuredClone(entries);
	await runner.emit({
		type: "session_before_tree", signal,
		preparation: { entriesToSummarize: branch, userWantsSummary: true },
	} as unknown as import("@earendil-works/pi-coding-agent").SessionBeforeTreeEvent);
	assert.deepEqual(branch, [{ ...message, message: source }, { ...edit, replacement: { content: source.content } }, omitted]);
	assert.deepEqual(entries, before);
});

test("search context: normal citation replay does not add a system message or alter a lone prompt", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed).slice(0, 4);
	const expected = transcript(source).slice(0, 4);
	assert.deepEqual(await project(history, search), expected);
	assert.deepEqual(await project(history.slice(1), search), expected.slice(1));
});

test("search context: no citation leaves Pi's request array and all messages unchanged", async () => {
	const history = transcript(citedAnswer().source);
	let before: ContextEvent["messages"] | undefined;
	const projected = await project(history, pi => {
		pi.on("context_with_system", event => { before = event.messages; });
	}, search);
	assert.equal(projected, before);
	assert.deepEqual(projected, history);
});

test("search context: ordinary hooks see the display copy, and a shallow list copy preserves the system timeline", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	let seen: ContextEvent["messages"] | undefined;
	const projected = await project(history, search, pi => {
		pi.on("context", event => {
			seen = structuredClone(event.messages);
			return { messages: event.messages.slice() };
		});
	});
	assert.deepEqual(seen, history.filter(message => message.role !== "system"));
	assert.deepEqual(projected, transcript(source));
});

test("search context: a separate context edit or an unsupported transport can still fold system messages", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const baseline = await project(history);
	assert.deepEqual(baseline, history);
	const request = normalizeContext({ messages: convertToLlm(baseline) });
	assert.deepEqual(resolveTranscript(request, true).messages, history);
	const head = getCurrentSystemMessage(history);
	assert.deepEqual(resolveTranscript(request, false).messages, [head, ...history.filter(m => m.role !== "system")]);

	const extra: Message = { role: "user", timestamp: 8, content: "Added by another extension" };
	const append: ExtensionFactory = pi => {
		pi.on("context", event => ({ messages: [...event.messages, extra] }));
	};
	const edited = await project(history, append);
	assert.deepEqual(edited, [...resolveTranscript(request, false).messages, extra]);
	const projected = await project(history, search, append);
	assert.deepEqual(projected, [head, ...transcript(source).filter(m => m.role !== "system"), extra]);
});
