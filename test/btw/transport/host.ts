import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { FetchFunction, StreamOptions } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/snapshot.ts" with { "resolution-mode": "import" };
import { isolate, type Socket } from "../request/offline.ts";

export const endpoint = "https://fixture.invalid/v1";
export const modelId = "gpt-5.4";

interface WebSocketFixture {
    holdMain: boolean;
    connect(url: URL, headers: Headers, retries: number, followRedirects: boolean): Socket;
}

interface CacheFixture {
    sessionId?: string;
    retention?: StreamOptions["cacheRetention"];
    compat?: { supportsExplicitPromptCacheMode?: boolean; promptCacheKeyMode?: "disabled" };
    changeAfterHook?: (body: Record<string, unknown>) => void;
}

/** This observer exists only in the test worker. Neither wire oracle
 * supplies evidence to the observer. */
export async function host(t: TestContext, http: FetchFunction, ws?: WebSocketFixture, cache?: CacheFixture) {
    const { root, dir, state } = isolate(t);
    t.mock.method(globalThis, "fetch", http);
    if (ws) {
        const { ResponsesWS } = await import("openai/resources/responses/ws");
        const prototype = ResponsesWS.prototype as unknown as { _createSocket(url: URL): Socket };
        type Client = {
            _wsOptions: { headers: Record<string, string>; followRedirects: boolean };
            _reconnectOptions: { maxRetries: number };
        };
        t.mock.method(prototype, "_createSocket", function (this: Client, url: URL) {
            const { headers, followRedirects } = this._wsOptions;
            return ws.connect(url, new Headers(headers), this._reconnectOptions.maxRetries, followRedirects);
        });
    }
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { Type } = await import("typebox");
    const { installRequestOverlay } = await import("../../../mpep/shared/request-overlay.ts");
    const { ResponsesSnapshots, sessionAccess } = await import("../../../mpep/btw/request/snapshot.ts");
    const { createResponsesCapture } = await import("../../../mpep/btw/transport/capture.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    const files: string[] = JSON.parse(readFileSync(join(root, "mpep/package.json"), "utf8")).pi.extensions;
    const settings = sdk.SettingsManager.inMemory({
        compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const manager = sdk.SessionManager.inMemory(dir, { id: cache?.sessionId });
    // Both the Pi catalog and the hosted layer read the synthetic in-memory file.
    const modelOverrides = cache?.compat ? { [modelId]: { compat: cache.compat } } : undefined;
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint, modelOverrides } } });
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
    });
    t.after(() => runtime.dispose());
    await runtime.setRuntimeApiKey("openai", "sk-synthetic");
    const model = runtime.getModel("openai", modelId);
    assert.ok(model && model.baseUrl === endpoint && model.api === "openai-responses");
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint, modelOverrides, models: [{
        id: modelId, ws: !!ws, "openai-hosted-tools": { web_search: true, image_generation: true },
    }] } } });
    state.tips = true;
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings });
    loader.getAgentsFiles = () => ({ agentsFiles: [{ path: join(dir, "AGENTS.md"), content: "Synthetic instructions" }] });
    const loaded = loader.getExtensions();
    const bus = sdk.createEventBus();
    for (const file of files) {
        const path = join(root, "mpep", file);
        const mod = await import(pathToFileURL(path).href);
        loaded.extensions.push(await loadExtensionFromFactory(mod.default?.default ?? mod.default, dir, bus, loaded.runtime, path));
    }

    const counts = { contexts: 0, payloads: 0, overlays: 0, providerEvents: 0, executions: 0, events: 0 };
    const source = new ResponsesSnapshots();
    const revoked = new AbortController();
    let active: { ticket?: symbol; scope: SnapshotScope; ctx: ExtensionContext } | undefined;
    let detach: (() => void) | undefined;
    const observer = (api: ExtensionAPI) => {
        api.on("context_with_system", (event, ctx) => {
            counts.contexts++;
            assert.ok(ctx.model && ctx.signal);
            const scope = { manager: ctx.sessionManager, model: ctx.model, signal: ctx.signal, api, registry: ctx.modelRegistry };
            active = { scope, ctx, ticket: source.begin(scope, event.messages) };
        });
        api.on("before_provider_request", event => {
            counts.payloads++;
            if (active?.ticket) source.beforeProvider(active.ticket, event.payload);
            cache?.changeAfterHook?.(event.payload as Record<string, unknown>);
        });
        api.on("session_start", (_, ctx) => {
            detach = installRequestOverlay(ctx.modelRegistry, {
                matches: m => m.api === "openai-responses",
                apply(model, context, options, original) {
                    counts.overlays++;
                    const ticket = active?.ticket;
                    if (!ticket || !options || !original?.signal || original.signal !== active?.scope.signal || original.disableContinuation) {
                        return { context, options };
                    }
                    const signal = original.signal;
                    const call = options.fetch ?? globalThis.fetch;
                    const fetch: FetchFunction = (input, init) => {
                        assert.ok(typeof init?.body === "string" && init.method);
                        source.observePost(ticket, {
                            model, context, signal, fetch: call, method: init.method, url: String(input), body: init.body,
                            init, decorated: options.onPayload !== original.onPayload,
                        });
                        return call(input, init);
                    };
                    const onProviderStreamEvent: StreamOptions["onProviderStreamEvent"] = (data, physical) => {
                        counts.providerEvents++;
                        source.providerEvent(ticket, physical, data);
                        return options.onProviderStreamEvent?.(data, physical);
                    };
                    const policy = cache?.retention ? { cacheRetention: cache.retention } : {};
                    return { context, options: { ...options, ...policy, fetch, onProviderStreamEvent } };
                },
            });
        });
        api.on("turn_end", event => {
            if (active?.ticket && event.message.role === "assistant" && event.message.stopReason === "stop") {
                source.finish(active.ticket, active.scope, event);
            }
        });
    };
    loaded.extensions.push(await loadExtensionFromFactory(observer, dir, bus, loaded.runtime));
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, sessionManager: manager, modelRuntime: runtime, model, thinkingLevel: "off",
        settingsManager: settings, resourceLoader: loader,
        customTools: [{
            name: "local_fixture", label: "Fixture", description: "Synthetic tool", parameters: Type.Object({}),
            async execute() {
                counts.executions++;
                return { content: [{ type: "text", text: "Main tool result" }], details: { hidden: "PRIVATE_DETAILS" } };
            },
        }],
    });
    const errors: string[] = [];
    const started = Promise.withResolvers<void>();
    const deltas: string[] = [];
    const unsubscribe = session.subscribe(event => {
        counts.events++;
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            deltas.push(event.assistantMessageEvent.delta);
            started.resolve();
        }
    });
    t.after(() => {
        revoked.abort();
        unsubscribe();
        detach?.();
        source.dispose();
        session.dispose();
        assert.equal(state.network, 0);
        assert.deepEqual(errors, []);
    });
    await session.bindExtensions({ mode: "print", onError: e => errors.push(e.event) });
    const main = session.prompt("Main question");
    if (ws?.holdMain) {
        await Promise.race([main, started.promise]);
        assert.ok(deltas.length, "the main stream ended before its first public delta");
    } else await main;
    assert.deepEqual(errors, []);
    assert.ok(active?.ticket);
    const registry = active.scope.registry;
    const open = () => {
        assert.ok(active?.ticket);
        return source.open(active.ticket, active.scope, sessionAccess(active.scope, active.ctx));
    };
    const capture = createResponsesCapture({
        registry, revoked: revoked.signal, isProjectTrusted: () => settings.isProjectTrusted(), open,
    });
    const baseline = () => ({
        ...counts, session: manager.getSessionId(), leaf: manager.getLeafId(), model: session.model?.id,
        branch: JSON.stringify(manager.getBranch()), pending: session.pendingMessageCount,
    });
    return { capture, baseline, runtime, registry, session, settings, revoked, count: files.length, main, deltas, open };
}
