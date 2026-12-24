import assert from "node:assert/strict";
import test from "node:test";
import {
    getCurrentTools,
    normalizeContext,
    type Message,
    type Model,
    type Provider,
    type StreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
    emptyHostedToolsRules,
    parseHostedToolsRules,
} from "../../mpep/responses-openai-hosted-tools/config.ts";
import { injectHostedTools } from "../../mpep/responses-openai-hosted-tools/payload.ts";
import { installHostedToolsRouting } from "../../mpep/responses-openai-hosted-tools/request-routing.ts";
import { installVideoTools } from "../../mpep/responses-openai-hosted-tools/video-tools.ts";
import { parseWsRules } from "../../mpep/responses-ws/config.ts";
import { installResponsesOverlay } from "../../mpep/responses-ws/provider-overlay.ts";
import { usesNativeVideo } from "../../mpep/shared/media/access.ts";

const model = { provider: "custom", id: "arbitrary/model", api: "openai-responses" };
const off = { web_search: false, image_generation: false, video_read: false };
const all = { web_search: true, image_generation: true, video_read: true };
const key = "openai-hosted-tools";

function documentFor(flags: unknown, overrides = {}) {
    return JSON.stringify({ providers: {
        [model.provider]: {
            models: [{ id: model.id, [key]: flags }],
            modelOverrides: overrides,
        },
    } });
}

test("hosted tools: only explicit members override, including false and override-only models", () => {
    const rules = parseHostedToolsRules(documentFor({ web_search: true, image_generation: true }, {
        [model.id]: { [key]: { web_search: false, video_read: true } },
        extra: { [key]: { web_search: true } },
    }));
    assert.deepEqual(rules.forModel(model), { ...all, web_search: false });
    assert.deepEqual(rules.forModel({ ...model, id: "extra" }), { ...off, web_search: true });
    assert.deepEqual([...rules.providers], [model.provider]);
    assert.equal(parseHostedToolsRules(documentFor({})).providers.size, 0);
    assert.deepEqual(emptyHostedToolsRules().forModel(model), off);
    for (const other of [
        undefined,
        { ...model, id: `${model.id}-preview` },
        { ...model, provider: "Custom" },
        { ...model, api: "pi-virtual" },
        { ...model, api: "openai-completions" },
    ]) assert.deepEqual(rules.forModel(other), off);
});

test("Responses flags: only chat models vote, even with colliding image and classifier IDs", () => {
    const parse = (models: object[], modelOverrides = {}) => {
        const text = JSON.stringify({ providers: { [model.provider]: { models, modelOverrides } } });
        return { ws: parseWsRules(text).enabled(model.provider, model.id), hosted: parseHostedToolsRules(text).forModel(model) };
    };
    const shared = { id: model.id, ws: true, [key]: all };
    const nonChat = [
        { id: model.id, type: "image" },
        { id: model.id, type: "classifier", ws: "invalid", [key]: "ignored" },
    ];
    for (const chat of [shared, { ...shared, type: "chat" }]) {
        assert.deepEqual(parse([chat, ...nonChat]), { ws: true, hosted: all });
        assert.deepEqual(parse([...nonChat, chat], {
            [model.id]: { ws: false, [key]: { image_generation: false } },
        }), { ws: false, hosted: { ...all, image_generation: false } });
    }
    assert.deepEqual(parse([{ ...shared, type: "image" }, { ...shared, type: "classifier" }]), { ws: false, hosted: off });
    assert.throws(() => parse([shared, { id: model.id, type: "chat" }]), /ambiguous duplicate/);
    assert.throws(() => parse([shared, { id: model.id, ws: true }]), /ambiguous duplicate/);
    assert.deepEqual(parse([shared, { id: model.id }], {
        [model.id]: { ws: false, [key]: off },
    }), { ws: false, hosted: off });
});

test("hosted tools: legacy search flags alone do not enable tools or provider routing", () => {
    const rules = parseHostedToolsRules(JSON.stringify({ providers: {
        [model.provider]: {
            models: [{ id: model.id, "offical-search": true }],
            modelOverrides: { extra: { "offical-search": true } },
        },
    } }));
    assert.equal(rules.providers.size, 0);
    assert.deepEqual(rules.forModel(model), off);
    assert.deepEqual(rules.forModel({ ...model, id: "extra" }), off);
});

test("hosted tools: JSONC, strict booleans, sanitized errors and independent WS rules", () => {
    const jsonc = `{
        // Each reader interprets only its own fields.
        "providers": { "custom": {
            "models": [{ "id": "arbitrary/model", "ws": true, "openai-hosted-tools": { "video_read": true, }, }],
            "modelOverrides": { "arbitrary/model": { "ws": false } },
        } },
    }`;
    assert.deepEqual(parseHostedToolsRules(jsonc).forModel(model), { ...off, video_read: true });
    assert.equal(parseWsRules(jsonc).enabled(model.provider, model.id), false);
    assert.throws(() => parseHostedToolsRules(documentFor(true)), /openai-hosted-tools must be an object/);
    for (const member of Object.keys(all)) {
        const invalid = documentFor({ [member]: "private-value" }, { [model.id]: { ws: true } });
        assert.throws(() => parseHostedToolsRules(invalid), {
            message: `Invalid model hosted tool rules: ${key}.${member} must be a boolean.`,
        });
        assert.equal(parseWsRules(invalid).enabled(model.provider, model.id), true);
    }
    const invalidWs = documentFor(all, { [model.id]: { ws: 1 } });
    assert.deepEqual(parseHostedToolsRules(invalidWs).forModel(model), all);
    assert.throws(() => parseWsRules(invalidWs), { message: "Invalid model transport rules: ws must be a boolean." });
});

test("hosted tools: declare each selected tool once and preserve caller tools and parameters", () => {
    const declarations = [
        { type: "web_search" },
        { type: "image_generation" },
        { type: "video_read", execution: "client" },
    ];
    const original = { tools: [{ type: "function", name: "video_read" }], tool_choice: "auto", store: false };
    const snapshot = structuredClone(original);
    for (let mask = 0; mask < 8; mask++) {
        const flags = { web_search: !!(mask & 1), image_generation: !!(mask & 2), video_read: !!(mask & 4) };
        const output = injectHostedTools(original, flags);
        const selected = declarations.filter((_, i) => mask & (1 << i));
        assert.deepEqual(output, { ...snapshot, tools: [...snapshot.tools, ...selected] });
        assert.equal(injectHostedTools(output, flags), output);
        assert.deepEqual(original, snapshot);
    }
    const preview = { type: "web_search_preview_2025_03_11", search_context_size: "low" };
    const image = { type: "image_generation", quality: "high" };
    const partial = { tools: [preview, image] };
    assert.deepEqual(injectHostedTools(partial, all), { tools: [preview, image, declarations[2]] });
    assert.deepEqual(injectHostedTools({}, all), { tools: declarations });
    for (const invalid of [null, [], { tools: null }, { tools: {} }]) {
        assert.equal(injectHostedTools(invalid, all), invalid);
    }
});

// Capture both parts of the provider request without opening a socket or consulting a profile.
function captureProvider(physical: Model<string>, active: string[] = []) {
    type ContextHook = (event: { type: "context_with_system"; messages: Message[] }, ctx: object) => { messages: Message[] } | void;
    const contextHooks: ContextHook[] = [];
    let captured: StreamOptions | undefined;
    let sent: TranscriptContext;
    const capture = (_model: unknown, context: TranscriptContext, options?: StreamOptions) => {
        sent = context;
        captured = options;
    };
    const base = {
        id: physical.provider,
        getModels: () => [physical, { ...physical, id: "other" }],
        stream: capture,
        streamSimple: capture,
    };
    const runtime = {
        async prepareRequest(model: Model<string>) {
            return { model, provider: base as unknown as Provider };
        },
    };
    const registry = {
        runtime,
        getRegisteredNativeProvider: () => undefined,
        getRegisteredProviderConfig: () => undefined,
        getProvider: () => base,
    } as unknown as ModelRegistry;
    const pi = {
        on(event: string, hook: ContextHook) {
            if (event === "context_with_system") contextHooks.push(hook);
        },
        getActiveTools: () => [...active],
        setActiveTools: () => assert.fail("A request must not change the global tool selection"),
    } as unknown as ExtensionAPI;
    const prepare = (messages: Message[]) => {
        for (const hook of contextHooks) {
            messages = hook({ type: "context_with_system", messages }, { model: physical })?.messages ?? messages;
        }
        return normalizeContext({ messages });
    };
    const dispatch = async (
        path: "stream" | "streamSimple",
        target: Model<string>,
        options?: Pick<StreamOptions, "onPayload" | "onResponse" | "onProviderStreamEvent" | "disableContinuation">,
        context = normalizeContext({ messages: [] }),
    ) => {
        const { provider } = await runtime.prepareRequest(target);
        captured = undefined;
        provider[path](target, context, options);
        return captured as StreamOptions | undefined;
    };
    const sentTools = () => getCurrentTools(sent.messages).map(tool => tool.name);
    return { registry, pi, prepare, dispatch, sentTools };
}

test("hosted tools: physical routes project only permitted video tools and share WS without leaking state", async () => {
    const physical = model as Model<string>;
    const active = ["lookup", "attach_video"];
    const { pi, registry, prepare, dispatch, sentTools } = captureProvider(physical, active);
    let rules = parseHostedToolsRules(documentFor({ image_generation: true }, {
        other: { [key]: all },
    }));
    const ws = installResponsesOverlay(registry, model.provider, "ws", () => true,
        (_model, options) => options && { ...options, headers: { "x-test-ws": "active" } });
    assert.equal(ws.status, "installed");
    const wrapped: Model<string>[] = [];
    const observed: unknown[] = [];
    const bridge = {
        wrapOptions<T extends StreamOptions>(target: Model<string>, options: T): T {
            wrapped.push(target);
            const previous = options.onPayload!;
            return {
                ...options,
                onPayload: async (...args: Parameters<typeof previous>) => {
                    const result = await previous(...args);
                    observed.push(result);
                    return result;
                },
            };
        },
    };
    const videoTools = installVideoTools(pi, () => rules);
    videoTools.bindSession(registry);
    const hosted = installHostedToolsRouting(registry, model.provider, () => rules, videoTools, bridge,
        () => assert.fail("Unexpected video setup failure"));
    assert.equal(hosted.status, "installed");
    // Pi prepares the transcript before it resolves a virtual choice to a physical model.
    const history: Message[] = [{
        role: "system", timestamp: 0, content: "Base",
        toolsAdded: active.map(name => ({ name, description: name, parameters: { type: "object" } })),
    }];
    const snapshot = structuredClone(history);
    const request = prepare(history);
    const replacement = { tools: [{ type: "function", name: "lookup" }], store: false };
    const onPayload = async () => replacement;
    for (const path of ["stream", "streamSimple"] as const) {
        const options = await dispatch(path, physical, { onPayload }, request);
        assert.deepEqual(sentTools(), ["lookup"]);
        assert.ok(options?.onPayload);
        assert.equal(options.headers?.["x-test-ws"], "active");
        assert.deepEqual(await options.onPayload({}, physical), {
            ...replacement,
            tools: [...replacement.tools, { type: "image_generation" }],
        });
        assert.equal(await options.onPayload({}, { ...physical, id: "other" }), replacement);
        assert.equal((await dispatch(path, physical, {}))?.onPayload, undefined);
        assert.equal(await dispatch(path, physical), undefined);
        assert.equal((await dispatch(path, { ...physical, api: "pi-virtual" }, { onPayload }))?.onPayload, onPayload);
    }

    const video = { ...physical, id: "other" };
    // The native extension publishes priority for the physical route. The generic
    // tool owns its own declaration and is not installed in this transport fixture.
    assert.equal(usesNativeVideo(registry, physical), false);
    assert.equal(usesNativeVideo(registry, video), true);
    const onResponse = () => {};
    const onProviderStreamEvent = () => {};
    assert.equal((await dispatch("stream", video, {}))?.onPayload, undefined);
    const warm = await dispatch("streamSimple", video, { onPayload, disableContinuation: true }, request);
    assert.deepEqual(sentTools(), ["lookup"]);
    assert.equal(warm?.onPayload, onPayload);
    assert.deepEqual(wrapped, []);

    for (const path of ["stream", "streamSimple"] as const) {
        const options = await dispatch(path, video, { onPayload, onResponse, onProviderStreamEvent }, request);
        assert.deepEqual(sentTools(), ["lookup", "attach_video"]);
        assert.ok(options?.onPayload);
        assert.equal(options.onResponse, onResponse);
        assert.equal(options.onProviderStreamEvent, onProviderStreamEvent);
        assert.equal(options.headers?.["x-test-ws"], "active");
        const result = await options.onPayload({}, video);
        assert.deepEqual(result, injectHostedTools(replacement, all));
        // The video wrapper must observe the finalized hosted payload, not the raw Pi payload.
        assert.equal(observed.at(-1), result);
    }
    assert.deepEqual(wrapped, [video, video]);
    assert.equal(observed.length, 2);
    assert.deepEqual(history, snapshot);
    assert.deepEqual(getCurrentTools(request.messages).map(tool => tool.name), ["lookup"]);

    // A child may inherit a transcript but not its tools. Losing the local attachment
    // permission must not turn the physical model's native capability on or off.
    active.splice(1);
    const restricted = prepare(history);
    assert.equal(videoTools.canAttach(), false);
    assert.equal(usesNativeVideo(registry, video), true);
    const allowed = await dispatch("stream", video, { onPayload }, restricted);
    assert.deepEqual(sentTools(), ["lookup"]);
    assert.ok(allowed?.onPayload);
    assert.deepEqual(await allowed.onPayload({}, video), injectHostedTools(replacement, all));
    await dispatch("streamSimple", physical, { onPayload }, restricted);
    assert.deepEqual(sentTools(), ["lookup"]);
    const hook = (await dispatch("stream", video, { onPayload: () => undefined }))?.onPayload;
    assert.ok(hook);
    rules = emptyHostedToolsRules();
    assert.equal(await hook(replacement, video), replacement);
    hosted.dispose();
    videoTools.resetSession();
    assert.ok(ws.isCurrent());
    ws.dispose();
});

test("hosted tools: a skipped or failed video bridge leaves search, images and the original hook intact", async () => {
    const physical = model as Model<string>;
    const rules = parseHostedToolsRules(documentFor(all));
    const skipped = { wrapOptions<T extends StreamOptions>(_model: Model<string>, options: T) { return options; } };
    const failed = { wrapOptions(): never { throw new Error("video setup failed"); } };
    for (const bridge of [skipped, undefined, failed]) {
        const active = ["attach_video"];
        const { pi, registry, prepare, dispatch, sentTools } = captureProvider(physical, active);
        let warnings = 0;
        let calls = 0;
        const videoTools = installVideoTools(pi, () => rules);
        videoTools.bindSession(registry);
        const hosted = installHostedToolsRouting(registry, model.provider, () => rules, videoTools, bridge,
            () => { warnings++; });
        assert.equal(hosted.status, "installed");
        const context = prepare([{
            role: "system", timestamp: 0, content: "",
            toolsAdded: active.map(name => ({ name, description: name, parameters: { type: "object" } })),
        }]);
        const options = await dispatch("streamSimple", physical, { onPayload: () => { calls++; } }, context);
        assert.deepEqual(sentTools(), []);
        assert.equal(videoTools.canAttach(), false);
        assert.equal(usesNativeVideo(registry, physical), true);
        assert.ok(options?.onPayload);
        const payload = { store: false };
        assert.deepEqual(await options.onPayload(payload, physical), {
            ...payload,
            tools: [{ type: "web_search" }, { type: "image_generation" }],
        });
        assert.equal(calls, 1);
        assert.equal(warnings, bridge === skipped ? 0 : 1);
        hosted.dispose();
        videoTools.resetSession();
    }
});
