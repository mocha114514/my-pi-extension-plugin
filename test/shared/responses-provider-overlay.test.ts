import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Model, Provider, StreamOptions } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { installResponsesOverlay } from "../../mpep/responses-ws/provider-overlay.ts";
import { installRequestOverlay, registerResponsesOwner } from "../../mpep/shared/request-overlay.ts";

const provider = "openai";
const virtualId = "mpep-offline-route";
const isResponses = (model: Model<string>) => model.api === "openai-responses";

async function offlinePi(t: TestContext) {
    // Registration also queues an availability check for *other* providers. Hide
    // ambient credentials before loading Pi and keep Vertex from probing gcloud ADC.
    const env = process.env;
    process.env = {
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: import.meta.filename,
        GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    const network = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("Unexpected network request");
    });
    t.after(async () => {
        // Let Pi's queued in-memory refreshes finish before restoring the environment.
        await setImmediate();
        process.env = env;
        assert.equal(network.mock.callCount(), 0);
    });

    const { InMemoryCredentialStore, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
    const { ModelRuntime, ModelRegistry } = await import("@earendil-works/pi-coding-agent");
    const credentials = new InMemoryCredentialStore();
    const modelsStore = new InMemoryModelsStore();
    const runtime = await ModelRuntime.create({
        credentials,
        modelsPath: null,
        modelsStore,
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    const registry = new ModelRegistry(runtime);
    const physical = runtime.getModels(provider).find(isResponses);
    assert.ok(physical);
    return { runtime, registry, physical, credentials, modelsStore };
}

function install(registry: ModelRegistry, feature: "ws" | "search") {
    // Distinguish the two transforms at the transport boundary without loading user rules.
    return installResponsesOverlay(registry, provider, feature, isResponses, (_model, options) =>
        options && { ...options, headers: { ...options.headers, [`x-overlay-${feature}`]: "active" } });
}

function registerRoute(registry: ModelRegistry, physical: Model<string>) {
    assert.equal(registry.find(provider, virtualId), undefined);
    registry.registerVirtualModel({
        provider, id: virtualId, name: "Offline route",
        route: () => ({ model: physical, thinkingLevel: "off" }),
    });
    const virtual = registry.find(provider, virtualId);
    assert.ok(virtual);
    assert.equal(virtual.api, "pi-virtual");
    return virtual;
}

test("Responses overlay: removing the last virtual route also removes it from Pi's catalogs", async (t) => {
    const { runtime, registry, physical } = await offlinePi(t);
    await runtime.setRuntimeApiKey(provider, "offline-openai");
    const original = runtime.getAllModels(provider);
    const virtual = registerRoute(registry, physical);
    const ws = install(registry, "ws");
    assert.equal(ws.status, "installed");
    await registry.refresh({ allowNetwork: false });
    const route = () => runtime.resolveModel(virtual, [], { reason: "direct", thinkingLevel: "off" });
    assert.equal((await route()).model.id, physical.id);
    assert.deepEqual(runtime.getAllModels(provider), [...original, virtual]);
    assert.equal(registry.find(provider, virtualId), virtual);
    assert.ok(registry.getAvailable().includes(virtual));

    registry.unregisterVirtualModel(provider, virtualId);
    await registry.refresh({ allowNetwork: false });
    await assert.rejects(route, /is not registered/);
    const stale = await registry.streamSimple(virtual, { messages: [] }).result();
    assert.equal(stale.stopReason, "error");
    assert.ok(stale.errorMessage);
    assert.match(stale.errorMessage, /is not registered/);

    const count = (models: readonly { provider: string; id: string }[]) =>
        models.filter((model) => model.provider === provider && model.id === virtualId).length;
    assert.deepEqual({
        chat: count(runtime.getModels(provider)),
        allTypes: count(runtime.getAllModels(provider)),
        registry: count(registry.getAll()),
        available: count(registry.getAvailable()),
        lookup: registry.find(provider, virtualId)?.api,
    }, { chat: 0, allTypes: 0, registry: 0, available: 0, lookup: undefined }, stale.errorMessage);
    assert.deepEqual(runtime.getAllModels(provider), original);
    assert.equal(registry.find(provider, physical.id)?.api, physical.api);
    assert.ok(registry.getAvailable().includes(physical));
    ws.dispose();
});

test("Responses overlay: live catalogs retain their receivers and Pi's credential filters", async (t) => {
    const { runtime, registry, physical, credentials, modelsStore } = await offlinePi(t);
    const virtual = registerRoute(registry, physical);
    const base = registry.getProvider(provider);
    assert.ok(base);
    const original = base.getAllModels;
    const search = install(registry, "search");
    assert.equal(search.status, "installed");
    assert.equal(registry.getProvider(provider), base);
    assert.equal(base.getAllModels, original);
    assert.equal(registry.getRegisteredNativeProvider(provider), undefined);
    assert.deepEqual(await runtime.getAllAvailable(provider), []);

    // Restore a newer catalog from memory. OpenAI allows chat but not classifiers
    // for OAuth credentials; listing models must not require refreshing a token.
    const added = { ...physical, id: "mpep-late-physical" };
    await modelsStore.write(provider, { models: [added], lastModified: Number.MAX_SAFE_INTEGER });
    await credentials.modify(provider, async () => ({
        type: "oauth", access: "offline", refresh: "offline", expires: Number.MAX_SAFE_INTEGER,
    }));
    await registry.refresh({ allowNetwork: false });
    assert.deepEqual(registry.find(provider, added.id), added);
    const all = runtime.getAllModels(provider);
    assert.ok(all.some((model) => model.type === "classifier"));
    assert.ok(all.some((model) => model.id === added.id));
    assert.equal(all.filter((model) => model === virtual).length, 1);
    assert.deepEqual(await runtime.getAllAvailable(provider), all.filter((model) => model.type !== "classifier"));
    assert.ok(search.isCurrent());
    search.dispose();
    assert.equal(registry.find(provider, virtualId), virtual);
});

test("Responses overlay: refreshing models.json drops obsolete models, endpoints and request headers", async (t) => {
    const { runtime, registry, physical } = await offlinePi(t);
    const extraId = "mpep-config-only";
    const configured = {
        baseUrl: "https://previous.invalid/v1",
        apiKey: "sk-offline",
        models: [{ id: extraId, api: "openai-responses" }],
        headers: { "x-previous-provider": "previous" },
        modelOverrides: { [physical.id]: { headers: { "x-previous-model": "previous" } } },
    };
    // Replace just the config reader. Keep the runtime's real composer, catalog,
    // authentication, request preparation and Responses adapter in the loop.
    const Config = Reflect.get(runtime, "config").constructor;
    const providers = new Map<string, object>([[provider, configured]]);
    t.mock.method(Config, "load", async () => new Config(new Map(providers)));
    const refresh = async () => {
        await registry.refresh({ allowNetwork: false, providers: [provider] });
        assert.equal(registry.getError(), undefined);
    };
    await refresh();
    assert.ok(registry.find(provider, extraId));
    const ws = install(registry, "ws");
    assert.equal(ws.status, "installed");
    const capture = async () => {
        const current = registry.find(provider, physical.id);
        assert.ok(current);
        let headers = new Headers();
        const response = await registry.streamSimple(current, { messages: [] }, {
            maxRetries: 0,
            fetch: async (_input, init) => {
                headers = new Headers(init?.headers);
                return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
                    headers: { "content-type": "text/event-stream" },
                });
            },
        }).result();
        assert.equal(response.stopReason, "stop", response.errorMessage ?? "Expected a completed request");
        assert.equal(headers.get("x-overlay-ws"), "active");
        return [current.baseUrl, headers.get("x-previous-provider"), headers.get("x-previous-model")];
    };
    assert.deepEqual(await capture(), [configured.baseUrl, "previous", "previous"]);
    providers.clear();
    await runtime.setRuntimeApiKey(provider, "sk-offline");
    await refresh();
    assert.equal(registry.find(provider, extraId), undefined);
    assert.deepEqual(await capture(), [physical.baseUrl, null, null]);
    ws.dispose();
});

test("Responses overlay: WS and search share dispatch and detach independently of a live route", async (t) => {
    const { runtime, registry, physical } = await offlinePi(t);
    await runtime.setRuntimeApiKey(provider, "offline-openai");
    const search = install(registry, "search");
    const ws = install(registry, "ws");
    assert.equal(search.status, "installed");
    assert.equal(ws.status, "installed");
    const virtual = registerRoute(registry, physical);

    // Keep Pi's router, request auth and Responses adapter real. Only the HTTP
    // boundary is synthetic, and no URL or credential leaves the test process.
    const requests: string[][] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("authorization"), "Bearer offline-openai");
        requests.push(["ws", "search"].filter((name) => headers.has("x-overlay-" + name)));
        return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
            headers: { "content-type": "text/event-stream" },
        });
    };
    const options = { fetch, maxRetries: 0 };
    const routed = await registry.streamSimple(virtual, { messages: [] }, options).result();
    assert.equal(routed.stopReason, "stop", routed.errorMessage ?? "Expected the virtual route to complete");
    assert.equal(routed.model, physical.id);
    search.dispose();
    assert.ok(ws.isCurrent());
    const direct = await registry.stream(physical, { messages: [] }, options).result();
    assert.equal(direct.stopReason, "stop", direct.errorMessage ?? "Expected the physical request to complete");
    assert.deepEqual(requests, [["ws", "search"], ["ws"]]);
    ws.dispose();
    assert.equal(registry.getRegisteredNativeProvider(provider), undefined);
    assert.equal(registry.find(provider, virtualId), virtual);
});

test("Responses overlay: conflicts and stale disposal respect other registrations", async (t) => {
    const { registry } = await offlinePi(t);
    const original = registry.getProvider(provider);
    assert.ok(original);
    const ws = install(registry, "ws");
    assert.equal(ws.status, "installed");
    assert.equal(install(registry, "ws").status, "conflict");

    const external = { ...original, name: "External native provider" };
    registry.registerProvider(external);
    assert.equal(install(registry, "search").status, "conflict");
    ws.dispose();
    assert.equal(registry.getRegisteredNativeProvider(provider), external);

    registry.registerProvider(provider, { name: "External config" });
    assert.equal(install(registry, "ws").status, "conflict");
    assert.equal(registry.getRegisteredProviderConfig(provider)?.name, "External config");
});

test("Responses overlay: select one owner before composing signals, including retained providers", async t => {
    const { registry: a, runtime, physical } = await offlinePi(t);
    const { ModelRegistry } = await import("@earendil-works/pi-coding-agent");
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const b = new ModelRegistry(runtime);
    await runtime.setRuntimeApiKey(provider, "offline-openai");
    const original = Reflect.get(runtime, "prepareRequest");
    const left = registerResponsesOwner(a);
    const right = registerResponsesOwner(b);
    const first = new AbortController().signal;
    const second = new AbortController().signal;
    left.bind(first);
    right.bind(second);
    assert.equal(Reflect.get(runtime, "prepareRequest"), original);

    const steps: string[] = [];
    const add = (registry: ModelRegistry, feature: "ws" | "search", name: string) => {
        const layer = installResponsesOverlay(registry, provider, feature, isResponses, (_model, options) => {
            steps.push(name);
            return options && { ...options, signal: new AbortController().signal };
        });
        assert.equal(layer.status, "installed");
        return layer;
    };
    const aWs = add(a, "ws", "a-ws");
    const aSearch = add(a, "search", "a-search");
    const bSearch = add(b, "search", "b-search");
    const bWs = add(b, "ws", "b-ws");
    assert.equal(install(b, "ws").status, "conflict");
    const detach = installRequestOverlay(a, {
        matches: isResponses,
        apply(_model, context, options, original) {
            if (original?.signal === first && options?.signal !== first) steps.push("finalizer");
            return { context, options };
        },
    });

    // Split the same two steps as ModelRuntime.stream[Simple] so a route can
    // be uninstalled between authentication and entry into the provider.
    const prepare = async (signal?: AbortSignal) => {
        const options: StreamOptions = {
            signal,
            fetch: async () => new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
                headers: { "content-type": "text/event-stream" },
            }),
        };
        const prepared: { provider: Provider; model: Model<string>; options: StreamOptions } =
            await Reflect.get(runtime, "prepareRequest").call(runtime, physical, options);
        return async (entry: "stream" | "streamSimple" = "streamSimple") => {
            const context = normalizeContext({ messages: [] });
            const result = await prepared.provider[entry](prepared.model, context, { ...prepared.options }).result();
            assert.equal(result.stopReason, "stop", result.errorMessage ?? "Offline provider failed");
            return steps.splice(0);
        };
    };
    const send = async (signal?: AbortSignal, entry?: "stream" | "streamSimple") => {
        const dispatch = await prepare(signal);
        return dispatch(entry);
    };
    assert.deepEqual(await send(first, "stream"), ["a-ws", "a-search", "finalizer"]);
    assert.deepEqual(await send(second), ["b-search", "b-ws"]);
    assert.deepEqual(await send(), []);
    const collision = new AbortController().signal;
    left.bind(collision);
    right.bind(collision);
    assert.deepEqual(await send(collision), []);

    const retained = await prepare(first);
    aWs.dispose();
    const replacement = add(a, "ws", "replacement");
    assert.deepEqual(await retained(), ["a-search", "finalizer"]);
    aWs.dispose();
    assert.ok(replacement.isCurrent());
    const stale = await prepare(first);
    aSearch.dispose();
    replacement.dispose();
    detach();
    left.dispose();
    assert.deepEqual(await stale("stream"), []);
    assert.deepEqual(await send(first), []);
    assert.deepEqual(await send(), []);
    assert.deepEqual(await send(second), ["b-search", "b-ws"]);
    bWs.dispose();
    bSearch.dispose();
    right.dispose();
    assert.equal(Reflect.get(runtime, "prepareRequest"), original);
});
