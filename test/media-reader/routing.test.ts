import assert from "node:assert/strict";
import test from "node:test";
import {
	getCurrentTools, normalizeContext, type Message, type Model, type StreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { getAudioAdapter } from "../../mpep/media-reader/adapters/index.ts";
import { parseMediaRules } from "../../mpep/media-reader/config.ts";
import { installMediaPermissions, mediaMode } from "../../mpep/media-reader/access/permissions.ts";
import { installMediaRouting } from "../../mpep/media-reader/access/routing.ts";
import { getMediaDeclaration } from "../../mpep/media-reader/tool/definition.ts";
import { installResponsesOverlay } from "../../mpep/responses-ws/provider-overlay.ts";
import { registerNativeVideoPolicy, type MediaAccess } from "../../mpep/shared/media/access.ts";
import { createToolAudioStore, type ToolAudioPlan } from "../../mpep/shared/tool-audio.ts";

const model = (api: string, id = "enabled") => ({ provider: "test", id, api }) as Model<string>;
const responses = model("openai-responses");
const video = model("openai-responses", "disabled");
const chat = model("openai-completions");
const google = model("google-vertex");
const anthropic = model("anthropic-messages");
const rules = parseMediaRules(JSON.stringify({
	providers: {
		test: {
			models: [
				{ id: "enabled", "media-reader": { audio: true } },
				{ id: "disabled", "media-reader": { audio: true } },
			],
			modelOverrides: { disabled: { "media-reader": { audio: false } } },
		},
	},
}));

function history(): Message[] {
	return [{
		role: "system", content: "Keep the read_media mention", timestamp: 1,
		toolsAdded: [getMediaDeclaration("full"), { name: "codemode", description: "script", parameters: {} }],
	}];
}

function parameters(context: TranscriptContext) {
	const tool = getCurrentTools(context.messages).find(item => item.name === "read_media");
	return (tool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
}

/** Drive the real dispatcher and event hooks with in-memory requests. No Pi session or profile. */
function fixture(plan: ToolAudioPlan = [], external?: Model<string>, hasClips = () => plan.length > 0) {
	const active = new Set(["read_media", "codemode"]);
	const handlers = new Map<string, (event: object, ctx: ExtensionContext) => unknown>();
	const pi = {
		on: (name: string, handler: (event: object, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		getActiveTools: () => [...active],
		setActiveTools: () => assert.fail("mutated the global tool list"),
	} as unknown as ExtensionAPI;
	const models = [responses, video, google, chat, anthropic];
	const provider = {
		id: "test", getModels: () => models,
		streamSimple: (_model: Model<string>, context: TranscriptContext, options: StreamOptions) => ({ context, options }),
	};
	const foreign = external && { ...provider, id: external.provider, getModels: () => [external] };
	const getProvider = (id: string) => foreign && id === foreign.id ? foreign : provider;
	const runtime = { prepareRequest: async (model: Model<string>) => ({ provider: getProvider(model.provider), model }) };
	const registry = {
		runtime, getAll: () => external ? [...models, external] : models, getProvider,
		hasConfiguredAuth: () => true,
		getRegisteredNativeProvider: (id: string) => id === foreign?.id ? foreign : undefined,
		getRegisteredProviderConfig: () => undefined,
	} as unknown as ModelRegistry;
	const ctx = {
		model: model("pi-virtual", "selected"), modelRegistry: registry,
		sessionManager: { getSessionId: () => "session" }, signal: new AbortController().signal,
	} as unknown as ExtensionContext;
	const permissions = installMediaPermissions(pi);
	const planned: MediaAccess[] = [];
	const dispose = installMediaRouting(ctx, rules, permissions, {
		hasClips,
		plan: (_context, access) => { planned.push(access); return plan; },
	});
	function emit(name: string, event: object, owner = ctx) {
		return handlers.get(name)?.({ type: name, ...event }, owner) as { messages?: Message[]; block?: boolean } | undefined;
	}
	function prepare(messages = history(), owner = ctx) {
		const transformed = emit("context_with_system", { messages }, owner);
		return normalizeContext({ messages: transformed?.messages ?? messages });
	}
	async function dispatch(target: Model<string>, context = prepare(), options: StreamOptions = {}) {
		const prepared = await runtime.prepareRequest(target);
		return prepared.provider.streamSimple(target, context, {
			signal: ctx.signal, sessionId: "session", onPayload: payload => payload, ...options,
		});
	}
	function reply(target: Model<string>, name = "read_media", owner = ctx) {
		emit("message_end", { message: {
			role: "assistant", api: target.api, provider: target.provider, model: target.id,
			content: [{ type: "toolCall", id: "call", name, arguments: {} }],
		} }, owner);
	}
	function call(input: object = {}, id = "call", parent?: string, owner = ctx) {
		return emit("tool_call", { toolName: "read_media", toolCallId: id, parentToolCallId: parent, input }, owner)?.block;
	}
	return { active, ctx, registry, planned, prepare, dispatch, reply, call, emit, dispose, ...permissions };
}

test("media routing: opt in by provider and model, then gate on the actual API and native policy", () => {
	const registry = {} as ModelRegistry;
	for (const api of ["google-generative-ai", "google-vertex", "google-interactions", "openai-completions", "openai-responses"]) {
		assert.equal(mediaMode(registry, rules, model(api)), "full");
	}
	assert.equal(getAudioAdapter("google-vertex"), getAudioAdapter("google-generative-ai"));
	for (const target of [video, anthropic, model("pi-virtual"), { ...responses, provider: "other" }]) {
		assert.equal(mediaMode(registry, rules, target), "basic");
	}
	const native = () => true;
	const old = registerNativeVideoPolicy(registry, native);
	const current = registerNativeVideoPolicy(registry, native);
	old();
	assert.equal(mediaMode(registry, rules, responses), "audio-only");
	assert.equal(mediaMode(registry, rules, video), "hidden");
	assert.equal(mediaMode({} as ModelRegistry, rules, responses), "full");
	current();
	assert.equal(mediaMode(registry, rules, responses), "full");
});

test("media routing: a virtual selection grants only the issued physical declaration", async t => {
	const f = fixture();
	t.after(f.dispose);
	const original = history();
	const baseline = f.prepare(original);
	assert.ok(parameters(baseline)?.count);
	assert.equal(parameters(baseline)?.audio, undefined);
	const { context } = await f.dispatch(google, baseline);
	assert.ok(parameters(context)?.audio);
	assert.ok(parameters(context)?.frameIndices);
	assert.ok(parameters(normalizeContext({ messages: original }))?.audio);
	f.reply(google);
	assert.equal(f.call({ audio: true }), undefined);
	assert.equal(f.requireAccess("call", f.ctx).mode, "full");
	assert.equal(f.call({}, "forged"), true);
	assert.throws(() => f.requireAccess("call", { ...f.ctx, sessionManager: { ...f.ctx.sessionManager } }));
	f.active.delete("read_media");
	assert.throws(() => f.requireAccess("call", f.ctx));
	const disabled = f.prepare();
	f.active.add("read_media");
	assert.equal(parameters((await f.dispatch(google, disabled)).context), undefined);
	const removed = f.prepare([...history(), { role: "system", timestamp: 2, content: "", toolsRemoved: [{ name: "read_media" }] }]);
	assert.equal(parameters((await f.dispatch(google, removed)).context), undefined);

	await f.dispatch(google);
	f.reply(responses);
	assert.equal(f.call({ audio: true }), true);
	for (const target of [anthropic, video]) {
		const request = await f.dispatch(target);
		assert.equal(parameters(request.context)?.audio, undefined);
		f.reply(target);
		assert.equal(f.call({ audio: true }), true);
		assert.equal(f.call(), undefined);
		assert.equal(f.requireAccess("call", f.ctx).mode, "basic");
	}
});

test("media routing: native priority outlives bridge failure; pure audio remains independent", async t => {
	const f = fixture();
	t.after(f.dispose);
	t.after(registerNativeVideoPolicy(f.registry, m => m.api === "openai-responses"));
	// No native bridge or attachment installed in this fixture.
	assert.equal(parameters((await f.dispatch(video)).context), undefined);
	f.reply(video);
	assert.equal(f.call(), true);
	const pure = await f.dispatch(responses);
	assert.ok(parameters(pure.context)?.audio);
	assert.equal(parameters(pure.context)?.count, undefined);
	f.reply(responses);
	assert.equal(f.call({ audio: true }), undefined);
	assert.equal(f.requireAccess("call", f.ctx).mode, "audio-only");
});

const external = { ...responses, provider: "external" };

test("media routing: a foreign native candidate does not revoke unrelated physical routes", async t => {
	const f = fixture([], external);
	t.after(f.dispose);
	t.after(registerNativeVideoPolicy(f.registry, m => m.api === "openai-responses"));
	for (const target of [anthropic, google, responses, video, external, model("unknown")]) {
		const isolated = f.prepare();
		assert.equal(parameters(isolated), undefined);
		const { context } = await f.dispatch(target, isolated);
		const schema = parameters(context);
		f.reply(target);
		if (target === anthropic || target === google || target === responses) {
			assert.equal(!!schema?.count, target !== responses);
			assert.equal(!!schema?.audio, target !== anthropic);
			assert.equal(f.call(), undefined);
			assert.equal(f.requireAccess("call", f.ctx).mode,
				target === anthropic ? "basic" : target === google ? "full" : "audio-only");
		} else {
			assert.equal(schema, undefined);
			assert.equal(f.call(), true);
		}
		assert.equal(parameters(isolated), undefined);
	}
});

test("media routing: isolation never fabricates a declaration or overrides revocation", async t => {
	const f = fixture([], external);
	t.after(f.dispose);
	t.after(registerNativeVideoPolicy(f.registry, m => m.provider === external.provider));
	const removal: Message = { role: "system", content: "", timestamp: 2, toolsRemoved: [{ name: "read_media" }] };
	const absent: Message[] = [{ role: "system", content: "", timestamp: 1 }];
	for (const messages of [absent, [...history(), removal]]) {
		assert.equal(parameters((await f.dispatch(anthropic, f.prepare(messages))).context), undefined);
		f.reply(anthropic);
		assert.equal(f.call(), true);
	}
	f.active.delete("read_media");
	const disabled = f.prepare();
	f.active.add("read_media");
	assert.equal(parameters((await f.dispatch(google, disabled)).context), undefined);
	const pending = f.prepare();
	f.active.delete("read_media");
	assert.equal(parameters((await f.dispatch(anthropic, pending)).context), undefined);
	f.active.add("read_media");
	f.reply(anthropic);
	assert.equal(f.call(), true);
	const revoked = f.prepare();
	revoked.messages.push(removal);
	assert.equal(parameters((await f.dispatch(google, revoked)).context), undefined);
	const stale = f.prepare();
	f.prepare();
	assert.equal(parameters((await f.dispatch(anthropic, stale)).context), undefined);
});

function sampleHistory() {
	const messages = history();
	const head = messages[0];
	assert.equal(head.role, "system");
	head.sections = { codemode: [
		"### `read_media`", "Full tool", "", "codemode tool declaration:", "```ts",
		"declare const tools: { read_media(args: { path: string; audio?: boolean; }): Promise<string>; };", "```",
		"### `other`", "Keep this unrelated description.",
	].join("\n") };
	return messages;
}

test("media routing: isolated samples stay Codemode-only on confirmed ordinary routes", async t => {
	const f = fixture([], external);
	t.after(f.dispose);
	t.after(registerNativeVideoPolicy(f.registry, m => m.provider === external.provider));
	for (const target of [external, anthropic, google]) {
		const pending = f.prepare(sampleHistory());
		const { context } = await f.dispatch(target, pending);
		assert.equal(parameters(context), undefined);
		const head = context.messages[0];
		assert.equal(head.role, "system");
		const code = head.sections?.codemode ?? "";
		assert.ok(code.includes("Keep this unrelated description."));
		assert.equal(code.includes("read_media(args:"), target !== external);
		assert.equal(code.includes("audio?: boolean"), target === google);
		f.reply(target, "codemode");
		assert.equal(f.call({}, "call/1", "call"), target === external ? true : undefined);
	}
});

test("media routing: Codemode-only stays a sample, and nested calls require a real parent", async t => {
	const f = fixture();
	t.after(f.dispose);
	const basic = f.prepare(sampleHistory());
	const system = basic.messages[0];
	assert.equal(system.role, "system");
	assert.doesNotMatch(system.sections?.codemode ?? "", /audio\?:/);
	const { context } = await f.dispatch(chat, basic);
	assert.equal(parameters(context), undefined);
	const projected = context.messages[0];
	assert.equal(projected.role, "system");
	assert.match(projected.sections?.codemode ?? "", /audio\?: boolean/);
	assert.match(projected.sections?.codemode ?? "", /Keep this unrelated description/);
	f.reply(chat, "codemode");
	assert.equal(f.call({}, "call/other", "call"), true);
	assert.equal(f.call({}, "call/1", "forged"), true);
	assert.equal(f.call({ audio: true }, "call/1", "call"), undefined);
	assert.equal(f.requireAccess("call/1", f.ctx).mode, "full");
	f.emit("model_select", {});
	assert.throws(() => f.requireAccess("call/1", f.ctx));
});

test("media routing: skip planning until a clip is bound, without suppressing the tool or empty slots", async t => {
	const hooks = new Map<string, (event: object, ctx: ExtensionContext) => void>();
	const store = createToolAudioStore({
		on: (name: string, handler: (event: object, ctx: ExtensionContext) => void) => hooks.set(name, handler),
	} as unknown as ExtensionAPI);
	const f = fixture([], undefined, store.hasClips);
	t.after(f.dispose);
	const { context } = await f.dispatch(chat);
	assert.ok(parameters(context)?.audio);
	assert.equal(f.planned.length, 0);

	const call = { type: "toolCall" as const, id: "clip", name: "read_media", arguments: { audio: true } };
	const counters = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const batch = normalizeContext({ messages: [{
		role: "assistant", api: chat.api, provider: chat.provider, model: chat.id,
		content: [call], stopReason: "toolUse", timestamp: 1,
		usage: { ...counters, totalTokens: 0, cost: { ...counters, total: 0 } },
	}] });
	assert.deepEqual(store.plan(batch, { model: chat, mode: "full" }), [
		[{ toolCallId: "clip", toolName: "read_media", clips: [] }],
	]);
	const ref = store.register("clip", { startSeconds: 0, mimeType: "audio/wav", data: Buffer.alloc(2) }, "audio");
	await f.dispatch(chat);
	assert.equal(f.planned.length, 0);
	const result = { toolName: "read_media", toolCallId: "clip", isError: false, details: { mpepAudio: [ref] } };
	hooks.get("tool_result")!({ ...result, input: { audio: true } }, f.ctx);
	hooks.get("message_end")!({ message: { ...result, role: "toolResult", timestamp: 1 } }, f.ctx);
	await f.dispatch(chat);
	assert.equal(f.planned.length, 1);
	store.clear();
	await f.dispatch(chat);
	assert.equal(f.planned.length, 1);
});

test("media routing: concurrent owners, auxiliary requests and empty plans do not cross grants", async t => {
	const f = fixture([[{ toolCallId: "call", toolName: "read_media", clips: [] }]]);
	t.after(f.dispose);
	const sibling = { ...f.ctx, signal: new AbortController().signal };
	const first = f.prepare();
	const second = f.prepare(history(), sibling);
	const onPayload = (payload: unknown) => payload;
	const [left, right] = await Promise.all([
		f.dispatch(chat, first, { onPayload }),
		f.dispatch(google, second, { signal: sibling.signal, onPayload }),
	]);
	assert.equal(left.options.onPayload, onPayload);
	assert.equal(right.options.onPayload, onPayload);
	await f.dispatch(chat, first, { disableContinuation: true });
	await f.dispatch(chat, first, { sessionId: "foreign" });
	assert.equal(f.planned.length, 2);
	f.reply(google, "read_media", sibling);
	f.reply(chat);
	assert.equal(f.call(), undefined);
	assert.equal(f.call({}, "call", undefined, sibling), undefined);
	assert.equal(f.requireAccess("call", f.ctx).model.api, chat.api);
	assert.equal(f.requireAccess("call", sibling).model.api, google.api);
	f.emit("agent_end", {}, sibling);
	assert.throws(() => f.requireAccess("call", sibling));
	assert.equal(f.requireAccess("call", f.ctx).mode, "full");
});

test("media routing: native wrapper runs first even when installed last and composing signals", async t => {
	const f = fixture();
	t.after(f.dispose);
	const native = installResponsesOverlay(f.registry, "test", "search", () => true,
		(_model, options) => options && { ...options, signal: new AbortController().signal },
		(_model, context) => {
			assert.equal(parameters(context)?.audio, undefined);
			return context;
		},
	);
	assert.equal(native.status, "installed");
	t.after(native.dispose);
	assert.ok(parameters((await f.dispatch(responses)).context)?.audio);
	const googleRequest = await f.dispatch(google);
	assert.equal(googleRequest.options.signal, f.ctx.signal);
	assert.ok(parameters(googleRequest.context)?.audio);
});

test("media routing: an in-place Google hook cannot swap ID-less siblings after Pi conversion", async t => {
	const name = "read_media";
	const slot = (toolCallId: string, marker: number) => ({
		toolCallId, toolName: name, positionalResult: "success" as const,
		clips: [{ startSeconds: 0, mimeType: "audio/wav" as const, data: Buffer.from([marker]) }],
	});
	const f = fixture([[slot("old", 1)], [slot("a", 2), slot("b", 3)]]);
	t.after(f.dispose);
	const call = () => ({ functionCall: { name, args: { audio: true } } });
	const reply = () => ({ functionResponse: { name, response: { output: "same" } } });
	const payload = { contents: [
		{ role: "model", parts: [call()] }, { role: "user", parts: [reply()] },
		{ role: "model", parts: [call(), call()] }, { role: "user", parts: [reply(), reply()] },
	] };
	const { options } = await f.dispatch(google, f.prepare(), {
		onPayload: () => { payload.contents[3].parts.reverse(); },
	});
	const final = await options.onPayload!(payload, google) as typeof payload;
	assert.match(JSON.stringify(final.contents[1]), /AQ==/);
	assert.deepEqual(final.contents[3], payload.contents[3]);
});

test("media routing: convert only the final payload and discard stale or mismatched callbacks", async t => {
	const f = fixture([[{
		toolCallId: "clip", toolName: "read_media",
		clips: [{ startSeconds: 0, mimeType: "audio/wav", data: Buffer.from([1, 2, 3]) }],
	}]]);
	t.after(f.dispose);
	const baseline = { input: [
		{ type: "function_call", name: "read_media", call_id: "clip" },
		{ type: "function_call_output", call_id: "clip", output: "metadata" },
	] };
	const native = installResponsesOverlay(f.registry, "test", "search", () => true,
		(_model, options) => options && { ...options, onPayload: async () => baseline },
	);
	assert.equal(native.status, "installed");
	t.after(native.dispose);
	const { options } = await f.dispatch(responses);
	const send = options.onPayload;
	assert.ok(send);
	const output = await send({ input: [] }, responses);
	assert.match(JSON.stringify(output), /data:audio\/wav;base64,AQID/);
	assert.equal(baseline.input[1].output, "metadata");
	assert.equal(await send({}, video), baseline);
	f.prepare();
	assert.equal(await send({}, responses), baseline);
});
