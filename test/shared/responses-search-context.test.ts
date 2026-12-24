import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after, type TestContext } from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { AssistantMessage, Message, Model, Provider, StreamOptions, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEvent, Extension, ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { CitationCollector, type MpepWebSearchTextContent } from "../../mpep/responses-openai-hosted-tools/citations.ts";
import type { MediaReader, VideoReader } from "../../mpep/shared/media/types.ts";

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
const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
const { usesNativeVideo } = await import("../../mpep/shared/media/access.ts");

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
	const runner = await runnerFor([ws, search], [], registry, selected);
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
	// Native priority is published for the physical ID, not the virtual selection.
	// It does not depend on whether the transport can currently be installed.
	assert.equal(usesNativeVideo(registry, selected), false);
	assert.equal(usesNativeVideo(registry, model), true);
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
	assert.equal(usesNativeVideo(registry, model), true);
	foreign = undefined;
	await start();
	await check(true);
	await runner.emit({ type: "session_shutdown", reason: "reload" });
	assert.equal(usesNativeVideo(registry, model), false);
	assert.equal(runtime.prepareRequest, original);

	await runner.emit({ type: "session_start", reason: "reload" });
	await start();
	cleanupSessionResources("unrelated-session");
	assert.equal(usesNativeVideo(registry, model), true);
	await check(true);
	// Direct SDK disposal invalidates extension APIs without sending shutdown.
	runner.invalidate();
	cleanupSessionResources(sessionId);
	assert.equal(usesNativeVideo(registry, model), false);
	assert.equal(runtime.prepareRequest, original);
	await check(false);
});

async function offlineResponses(t: TestContext) {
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
	const model = runtime.getModels("openai").find(m => m.api === "openai-responses");
	assert.ok(model);
	await runtime.setRuntimeApiKey(model.provider, "sk-offline");
	t.after(() => assert.equal(network.mock.callCount(), 0));
	return { runtime, registry, model };
}

async function startMediaSession(
	t: TestContext, registry: ModelRegistry, selected: Model<string>, active: string[],
	factories: ExtensionFactory[] = [search, mediaReader],
) {
	const runner = await runnerFor(factories, active, registry, selected);
	await runner.emit({ type: "session_start", reason: "startup" });
	t.after(async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); });
	await runner.emitBeforeAgentStart({ messageType: "user", prompt: "fixture" }, { cwd: agentDir });
	await runner.emit({ type: "agent_start" });
	return runner;
}

type MediaRunner = Awaited<ReturnType<typeof startMediaSession>>;

function mediaDeclarations(runner: MediaRunner, names = ["read_media", "attach_video"]) {
	return names.map(name => {
		const definition = runner.getToolDefinition(name);
		assert.ok(definition, `Expected Pi to register ${name}`);
		return structuredClone({ name, description: definition.description, parameters: definition.parameters });
	});
}

interface ResponsesBody {
	tools?: { type: string; name?: string; parameters?: { properties?: Record<string, unknown> } }[];
	input?: { type?: string; call_id?: string; output?: string | { type: string; audio_url?: string }[] }[];
}

// Capture the finalized HTTP body after Pi serialization and all request overlays.
// Return one synthetic SSE item through the real Responses parser.
async function sendResponses(
	runner: MediaRunner, registry: ModelRegistry, selected: Model<string>, history: Message[], item: object,
) {
	const projected = await runner.emitContext(history);
	const ctx = runner.createContext();
	let body: ResponsesBody = {};
	const reply = await registry.streamSimple(selected, { messages: convertToLlm(projected) }, {
		maxRetries: 0,
		sessionId: ctx.sessionManager.getSessionId(),
		signal: ctx.signal,
		onPayload: () => undefined,
		fetch: async (input, init) => {
			body = await new Request(input, init).json() as ResponsesBody;
			const events = [
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { status: "completed", output: [item] } },
			];
			return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	return { projected, body, reply };
}

async function mediaRequest(
	runner: MediaRunner, registry: ModelRegistry, selected: Model<string>,
	history: Message[], args: Record<string, unknown>,
) {
	const name = "read_media";
	const { projected, body, reply } = await sendResponses(runner, registry, selected, history, {
		type: "function_call", id: "fc_media", call_id: "call_media", name, arguments: JSON.stringify(args),
	});
	const tools = body.tools ?? [];
	assert.equal(reply.stopReason, "toolUse", reply.errorMessage ?? "Expected a tool call");
	const call = reply.content.find(block => block.type === "toolCall");
	assert.ok(call && call.name === name);
	await runner.emitMessageEnd({ type: "message_end", message: reply });
	const event = { type: "tool_call" as const, toolName: call.name, toolCallId: call.id, input: call.arguments };
	const permission = await runner.emitToolCall(event);
	const names = tools.filter(tool => tool.type === "function").map(tool => tool.name);
	return { projected, tools, names, reply, event, blocked: permission?.block === true };
}

test("hosted video: an unauthenticated external A cannot suppress read_media on virtual route B", async (t) => {
	const external = "fixture-a";
	await setupProfile(t, external, [{ id: "native", "openai-hosted-tools": { video_read: true } }]);
	const { runtime, registry, model: b } = await offlineResponses(t);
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
	const runner = await startMediaSession(t, registry, virtual, ["read_media", "attach_video"]);
	const history: Message[] = [{
		role: "system", timestamp: 0, content: "", toolsAdded: mediaDeclarations(runner),
	}];
	const request = () => mediaRequest(runner, registry, virtual, history, { path: "clip.mp4" });

	target = b;
	const ordinary = await request();
	assert.equal(ordinary.reply.provider, b.provider);
	assert.deepEqual(ordinary.names, ["read_media"]);
	const properties = ordinary.tools.find(tool => tool.name === "read_media")?.parameters?.properties;
	assert.ok(properties?.count);
	assert.equal(properties.audio, undefined);
	assert.equal(ordinary.blocked, false);

	// A is externally owned: no attachment bridge, but native priority still
	// rules out generic video. Assert at dispatch, not before virtual resolution.
	await runtime.setRuntimeApiKey(external, "sk-offline-a");
	target = a;
	assert.equal((await resolve()).model.provider, external);
	const externalRequest = await request();
	assert.equal(externalRequest.reply.provider, external);
	assert.deepEqual(externalRequest.names, []);
	assert.equal(externalRequest.blocked, true);
});

test("media reader: audio and frame selection reach Responses without the hosted extension", async (t) => {
	const { registry, model } = await offlineResponses(t);
	await setupProfile(t, model.provider, [{ id: model.id, "media-reader": { audio: true } }]);
	const active = ["read_media"];
	const runner = await startMediaSession(t, registry, model, active, [mediaReader]);
	const history: Message[] = [
		{ role: "system", timestamp: 0, content: "", toolsAdded: mediaDeclarations(runner, active) },
		{ role: "user", timestamp: 1, content: "Inspect the recording." },
	];
	const result = await mediaRequest(runner, registry, model, history, {
		path: "clip.mp4", count: 1, audio: true,
	});
	assert.deepEqual(result.names, ["read_media"]);
	const properties = result.tools.find(tool => tool.name === "read_media")?.parameters?.properties;
	assert.ok(properties?.audio && properties.count);
	assert.equal(result.blocked, false);
});

for (const audio of [false, true]) {
	test(`hosted video: native attachment with generic audio ${audio ? "enabled" : "disabled"}`, async (t) => {
		const { registry, model } = await offlineResponses(t);
		await setupProfile(t, model.provider, [{
			id: model.id, "openai-hosted-tools": { video_read: true }, "media-reader": { audio },
		}]);
		const runner = await startMediaSession(t, registry, model, ["read_media", "attach_video"]);
		const history: Message[] = [
			{ role: "system", timestamp: 0, content: "", toolsAdded: mediaDeclarations(runner) },
			{ role: "user", timestamp: 1, content: "Inspect the recording." },
		];
		const result = await mediaRequest(runner, registry, model, history, {
			path: "recording.wav", audio: true,
		});
		assert.ok(result.tools.some(tool => tool.type === "video_read"));
		assert.deepEqual(result.names.sort(), audio ? ["attach_video", "read_media"] : ["attach_video"]);
		assert.equal(result.blocked, !audio);
		if (audio) {
			const properties = result.tools.find(tool => tool.name === "read_media")?.parameters?.properties;
			assert.ok(properties);
			assert.deepEqual(Object.keys(properties).sort(), ["audio", "endSeconds", "path", "startSeconds"]);
		}
	});
}

// The production entry point constructs its decoder internally. Inject only the
// reader here; permissions, clip retention and payload conversion stay connected.
function withMediaReader(reader: MediaReader & VideoReader): ExtensionFactory {
	return async pi => {
		const { loadMediaRules } = await import("../../mpep/media-reader/config.ts");
		const { installMediaPermissions } = await import("../../mpep/media-reader/access/permissions.ts");
		const { installMediaRouting } = await import("../../mpep/media-reader/access/routing.ts");
		const { createMediaTool } = await import("../../mpep/media-reader/tool/definition.ts");
		const { createToolAudioStore } = await import("../../mpep/shared/tool-audio.ts");
		const permissions = installMediaPermissions(pi);
		const store = createToolAudioStore(pi);
		pi.registerTool(createMediaTool({
			getReader: () => reader,
			requireAccess: permissions.requireAccess,
			stageAudio: store.register,
		}));
		let detach: (() => void) | undefined;
		pi.on("session_start", async (_event, ctx) => {
			const rules = await loadMediaRules(join(agentDir, "models.json"));
			detach = installMediaRouting(ctx, rules, permissions, store);
		});
		pi.on("session_shutdown", () => detach?.());
	};
}

test("media reader: a successful read reaches its Responses tool output alongside native video", async t => {
	const { registry, model } = await offlineResponses(t);
	await setupProfile(t, model.provider, [{
		id: model.id, "openai-hosted-tools": { video_read: true }, "media-reader": { audio: true },
	}]);
	const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
	const silence = wavFromPcm(Buffer.alloc(320), 16_000, 1);
	const encoded = silence.toString("base64");
	const media = withMediaReader({
		async probe() {
			return { durationSeconds: 0.01, width: 0, height: 0, sourceFps: 0, hasAudio: true };
		},
		async readAudio(_path, { startSeconds }) {
			return { startSeconds, mimeType: "audio/wav", data: silence };
		},
		readFrames: () => assert.fail("Unexpected frame decoding"),
		readVideo: () => assert.fail("Unexpected video read"),
	});
	const runner = await startMediaSession(t, registry, model, ["read_media", "attach_video"], [search, media]);
	const history: Message[] = [
		{ role: "system", timestamp: 0, content: "", toolsAdded: mediaDeclarations(runner) },
		{ role: "user", timestamp: 1, content: "Inspect the recording." },
	];
	const { reply, event, blocked } = await mediaRequest(runner, registry, model, history, {
		path: "silence.wav", audio: true,
	});
	assert.equal(blocked, false);
	const tool = runner.getToolDefinition(event.toolName);
	assert.ok(tool);
	const { toolCallId, toolName, input } = event;
	const ctx = runner.createToolContext(toolCallId, runner.createContext().signal);
	const started = performance.now();
	const result = await tool.execute(toolCallId, input, ctx.signal, undefined, ctx);
	const durationMs = Math.round(performance.now() - started);

	// Pi reports the original input and details before finalizing the result.
	// A listener can observe this call without returning any replacement.
	const hook = await runner.emitToolResult({
		type: "tool_result", toolCallId, toolName, input,
		content: result.content, details: result.details, usage: result.usage,
		...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
		isError: result.isError === true,
	});
	const isError = hook?.isError ?? (result.isError === true);
	const finalized = {
		...result,
		content: hook?.content ?? result.content,
		details: hook?.details ?? result.details,
		usage: hook?.usage ?? result.usage,
	};
	if (hook?.structuredContent !== undefined) finalized.structuredContent = hook.structuredContent;
	else if (hook?.content) delete finalized.structuredContent;
	await runner.emit({ type: "tool_execution_end", toolCallId, toolName, result: finalized, isError, durationMs });

	// Pi's extension API leaves details untyped. Check that the actual value
	// survives session serialization, but pass the original to the message hooks.
	const details = finalized.details;
	assert.ok(details && typeof details === "object" && "mpepAudio" in details);
	assert.deepEqual<ToolResultMessage["details"]>(details, JSON.parse(JSON.stringify(details)));
	const message: ToolResultMessage = {
		role: "toolResult", toolCallId, toolName, isError, durationMs, timestamp: Date.now(),
		content: finalized.content ?? [], details, usage: finalized.usage,
	};
	await runner.emit({ type: "message_start", message });
	const completed = (await runner.emitMessageEnd({ type: "message_end", message })) ?? message;
	assert.ok(completed.role === "toolResult" && !completed.isError);
	history.push(reply, structuredClone(completed));
	const next = await sendResponses(runner, registry, model, history, {
		type: "message", role: "assistant", id: "msg_done", status: "completed",
		content: [{ type: "output_text", text: "Done.", annotations: [] }],
	});
	assert.equal(next.reply.stopReason, "stop", next.reply.errorMessage ?? "Expected the follow-up to complete");
	assert.ok(next.body.tools?.some(tool => tool.type === "video_read"));
	const output = next.body.input?.find(item =>
		item.type === "function_call_output" && item.call_id === "call_media")?.output;
	assert.ok(Array.isArray(output));
	assert.ok(output.some(part => part.type === "input_text"));
	assert.deepEqual(output.filter(part => part.type === "input_audio"), [
		{ type: "input_audio", audio_url: `data:audio/wav;base64,${encoded}` },
	]);
	assert.equal(JSON.stringify(history).includes(encoded), false);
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

test("hosted tools: Pi chains media permissions and citation restoration on the same request", async (t) => {
	const { registry, model } = await offlineResponses(t);
	await setupProfile(t, model.provider, [{ id: model.id, "openai-hosted-tools": { web_search: true } }]);
	const active = ["check", "read_media"];
	const runner = await startMediaSession(t, registry, model, active);
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const head = history[0];
	assert.ok(head.role === "system");
	head.toolsAdded?.push(...mediaDeclarations(runner));
	const snapshot = structuredClone(history);
	const result = await mediaRequest(runner, registry, model, history, { path: "clip.mp4" });
	assert.deepEqual(history, snapshot);
	assert.deepEqual(result.names.sort(), ["check", "read_media"]);
	assert.ok(result.tools.some(tool => tool.type === "web_search"));

	// The generic declaration can be narrowed after routing. Everything else,
	// including the original tool timeline, should match the signed transcript.
	const restored = result.projected.map(message => message.role === "system" && message.toolsAdded
		? { ...message, toolsAdded: message.toolsAdded.filter(tool => tool.name !== "read_media") }
		: message);
	assert.deepEqual(restored, transcript(source));

	// Revoking the tool after the request must still prevent execution.
	assert.equal(result.blocked, false);
	active.pop();
	assert.equal((await runner.emitToolCall(result.event))?.block, true);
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
