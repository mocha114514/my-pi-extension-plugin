import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { FetchFunction, Model, StreamOptions } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Snapshot, SnapshotResult, SnapshotScope } from "../../../mpep/btw/request/snapshot.ts" with { "resolution-mode": "import" };
import { isolate, Socket, type Frame } from "./offline.ts";

interface Attempt {
    ticket?: symbol;
    signal: AbortSignal;
    scope: SnapshotScope;
    ctx: ExtensionContext;
    created?: boolean;
    posted?: boolean;
    finished?: boolean;
    live?: SnapshotResult;
    tool?: SnapshotResult;
    idle?: SnapshotResult;
    post?: string;
    delegated?: boolean;
    early?: string[];
}

function frames(mode: string, index: number): Frame[] {
    const id = `resp_${index}`;
    const text = `Public answer ${index}`;
    const message = {
        type: "message", id: `msg_${index}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
    };
    const reasoning = {
        type: "reasoning", id: "rs_test", summary: [{ type: "summary_text", text: "PRIVATE_SUMMARY" }],
        encrypted_content: "OPAQUE_SYNTHETIC",
    };
    const call = { type: "function_call", id: "fc_a", call_id: "call_a", name: "local_fixture", arguments: "{}", status: "completed" };
    if (mode === "ask") {
        call.name = "ask";
        call.arguments = JSON.stringify({ question: "Which fixture?" });
    }
    const output = index === 1 && ["ask", "tool"].includes(mode) ? [call]
        : index === 1 && mode === "thinking" ? [reasoning, message]
        : mode === "used" ? [{ type: "web_search_call", id: "ws_call", status: "completed" }, message] : [message];
    const events: Frame[] = [{ type: "response.created", response: { id } }];
    for (const [output_index, item] of output.entries()) {
        if (item === message) {
            events.push({ type: "response.output_item.added", item: { ...message, status: "in_progress", content: [] }, output_index });
            events.push({ type: "response.output_text.delta", item_id: message.id, output_index, content_index: 0, delta: text });
        }
        events.push({ type: "response.output_item.done", item, output_index });
    }
    events.push({ type: "response.completed", response: { id, status: "completed", output } });
    return events;
}

interface Wire {
    tools: { type: string; name?: string }[];
    input: { type?: string }[];
}

/** Compare the entire reusable prefix, not just a substring or a tool count. */
async function checkPrefix(model: SnapshotScope["model"], snapshot: Snapshot, sent: Wire) {
    const { prepareResponsesPrompt } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const compat = (model as Model<"openai-responses">).compat;
    const expected = prepareResponsesPrompt(model, normalizeContext({ messages: [...snapshot.messages] }), new Set(["openai"]), {
        supportsMidConvoSystemMessages: compat?.supportsMidConvoSystemMessages ?? false,
        supportsAdditionalTools: compat?.supportsAdditionalTools ?? false,
        supportsToolSearch: compat?.supportsToolSearch ?? false,
        toolOptions: { supportsStrictMode: compat?.supportsStrictMode ?? false },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(expected.input)), sent.input.filter(item => item.type !== "reasoning"));
    assert.deepEqual(JSON.parse(JSON.stringify(expected.requestTools)), sent.tools.filter(item => item.type === "function"));
    assert.equal(snapshot.hasPublicTail, false);
    assert.ok(Object.isFrozen(snapshot.messages));
    const json = JSON.stringify(snapshot);
    assert.match(json, /Synthetic fixture only/);
    assert.doesNotMatch(json, /sk-synthetic|resp_\d|OPAQUE_SYNTHETIC|PRIVATE_|NON_PROMPT|thinkingSignature|encrypted_content/);
}

test("BTW: isolated Pi sessions, real extension dispatch and provider serialization", async t => {
    const { root, dir, state } = isolate(t);
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { Type } = await import("typebox");
    const { installAsk } = await import("../../../mpep/ask/runtime.ts");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { ResponsesSnapshots, sessionAccess } = await import("../../../mpep/btw/request/snapshot.ts");
    const { installRequestOverlay } = await import("../../../mpep/shared/request-overlay.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    const files: string[] = JSON.parse(readFileSync(join(root, "mpep/package.json"), "utf8")).pi.extensions;
    const factories = await Promise.all(files.map(async file => {
        const path = join(root, "mpep", file);
        const mod = await import(pathToFileURL(path).href);
        return { path, factory: mod.default?.default ?? mod.default };
    }));
    assert.equal(sdk.getAgentDir(), dir);
    const modes = [
        "ordinary", "tool", "thinking", "hosted", "video", "ws", "tips", "custom", "projected", "ask",
        "changed", "wrong-media", "wrong-origin", "late", "used", "denied",
    ];
    for (const mode of modes) {
        await t.test(mode, async sub => {
            const hosted = mode === "hosted" || mode === "used";
            state.tips = mode === "tips";
            const listeners = new Set(process.listeners("exit"));
            sub.after(() => {
                for (const fn of process.listeners("exit")) if (!listeners.has(fn)) process.off("exit", fn);
            });
            const runtime = await sdk.ModelRuntime.create({
                credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
                modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
            });
            sub.after(() => runtime.dispose());
            const descriptor = runtime.getModels("openai").find(item => item.id === "gpt-5.4");
            assert.ok(descriptor);
            const model = { ...descriptor, baseUrl: "https://fixture.invalid/v1" };
            await runtime.setRuntimeApiKey(model.provider, "sk-synthetic");
            state.models = JSON.stringify({ providers: { openai: { models: [{
                id: model.id, ws: mode === "ws",
                "openai-hosted-tools": { web_search: hosted, image_generation: hosted, video_read: mode === "video" },
            }] } } });
            const manager = sdk.SessionManager.inMemory(dir);
            const settingsManager = sdk.SettingsManager.inMemory({
                compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
            });
            const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
            loader.getAgentsFiles = () => ({ agentsFiles: [{ path: join(dir, "AGENTS.md"), content: "Synthetic fixture only." }] });
            const loaded = loader.getExtensions();
            const bus = sdk.createEventBus();
            let answer: (() => void) | undefined;
            if (mode === "ask") {
                // Separate harness: print mode cannot answer an Ask card. Only
                // its view is synthetic; the tool, confirmation, outbox, Pi
                // queue, persisted message and next physical request are real.
                const interactive = (api: ExtensionAPI) => {
                    const dispose = installAsk(api, (_, read, confirm) => {
                        answer = () => confirm(read()[0].questionId, "Committed fixture choice");
                        return { changed() {}, dispose() {} };
                    }, {});
                    sub.after(dispose);
                };
                loaded.extensions.push(await loadExtensionFromFactory(interactive, dir, bus, loaded.runtime));
            } else {
                for (const { path, factory } of factories) {
                    const origin = mode === "wrong-origin" && path === join(root, "mpep/media-reader/index.ts")
                        ? join(dir, "media-reader/index.ts") : path;
                    loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime, origin));
                }
            }
            const wire: { via: string; body: string }[] = [];
            const respond = (via: string, body: string) => {
                wire.push({ via, body });
                return frames(mode, wire.length);
            };
            const prototype = ResponsesWS.prototype as unknown as { _createSocket(): Socket };
            sub.mock.method(prototype, "_createSocket", () => new Socket(body => respond("ws", body)));
            sub.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
                const request = new Request(input, init);
                assert.equal(request.url, "https://fixture.invalid/v1/responses");
                const events = respond("http", await request.text());
                return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
                    headers: { "content-type": "text/event-stream" },
                });
            });

            const source = new ResponsesSnapshots();
            const attempts: Attempt[] = [];
            let active: Attempt | undefined;
            let detach: (() => void) | undefined;
            let executions = 0;
            function inspect(stage: "live" | "tool" | "idle") {
                const a = active;
                if (!a?.ticket) return;
                a[stage] = source.open(a.ticket, a.scope, sessionAccess(a.scope, a.ctx));
            }
            // This extension observes the last hook, the prepared physical request
            // and the matching provider events. It never reads the oracle above.
            const observer = (api: ExtensionAPI) => {
                if (mode === "ask") api.on("tool_execution_end", event => {
                    if (event.toolName === "ask") answer?.();
                });
                if (mode === "custom" || mode === "projected") api.on("before_agent_start", () => ({
                    message: {
                        customType: "synthetic-context", content: "Synthetic reminder", display: false,
                        details: { draft: "PRIVATE_DRAFT" },
                    },
                }));
                if (mode === "projected") api.on("context", event => ({
                    messages: [
                        ...event.messages.filter(m => m.role !== "custom"),
                        { role: "custom", customType: "opaque-plugin", display: true, timestamp: Date.now(),
                            content: "Effective notice", details: { secret: "PRIVATE_DETAIL" } },
                    ],
                }));
                if (mode === "wrong-media") api.on("context_with_system", event => {
                    for (const message of event.messages) {
                        if (message.role !== "system") continue;
                        const tool = message.toolsAdded?.find(t => t.name === "read_media");
                        if (tool) tool.description = "Unverified alternative";
                    }
                });
                if (mode === "late") api.on("before_provider_request", event => {
                    const payload = event.payload as { tools: unknown[] };
                    return { ...payload, tools: [...payload.tools, { type: "web_search" }] };
                });
                if (mode === "changed") api.on("context_with_system", event => ({
                    messages: event.messages.map(m => m.role === "system" ? { ...m, content: "Foreign revision" } : m),
                }));
                api.on("context_with_system", (event, ctx) => {
                    assert.ok(ctx.model && ctx.signal);
                    const scope = { manager: ctx.sessionManager, model: ctx.model, api, signal: ctx.signal, registry: ctx.modelRegistry };
                    active = { ticket: source.begin(scope, event.messages), scope, ctx, signal: ctx.signal };
                    attempts.push(active);
                });
                api.on("before_provider_request", event => {
                    if (active?.ticket) source.beforeProvider(active.ticket, event.payload);
                    if (active) active.early = (event.payload as { tools: { type: string }[] }).tools.map(tool => tool.type);
                });
                api.on("session_start", (_, ctx) => {
                    detach = installRequestOverlay(ctx.modelRegistry, {
                        matches: m => m.api === "openai-responses",
                        apply(physical, context, options, original) {
                            const a = active;
                            if (!a || a.signal !== original?.signal || original.disableContinuation || !options) return { context, options };
                            const call = options.fetch ?? globalThis.fetch;
                            a.delegated = call !== globalThis.fetch;
                            const signal = original.signal;
                            const fetch: FetchFunction = async (input, init) => {
                                a.post = typeof init?.body === "string" ? init.body : undefined;
                                if (a.ticket && a.post && init?.method) {
                                    a.posted = source.observePost(a.ticket, {
                                        model: physical, context, body: a.post, signal, fetch: call,
                                        url: String(input), method: init.method, decorated: options.onPayload !== original.onPayload,
                                    });
                                }
                                return call(input, init);
                            };
                            const onProviderStreamEvent: StreamOptions["onProviderStreamEvent"] = async (event, route) => {
                                if (a.ticket) {
                                    const ok = source.providerEvent(a.ticket, route, event);
                                    if ((event as Frame).type === "response.created") a.created = ok;
                                }
                                return options.onProviderStreamEvent?.(event, route);
                            };
                            return { context, options: { ...options, fetch, onProviderStreamEvent } };
                        },
                    });
                });
                api.on("turn_end", event => {
                    if (active?.ticket && event.message.role === "assistant" && event.message.stopReason === "stop") {
                        active.finished = source.finish(active.ticket, active.scope, event);
                    }
                });
                api.on("message_update", event => {
                    if (event.assistantMessageEvent.type === "text_delta") inspect("live");
                });
            };
            loaded.extensions.push(await loadExtensionFromFactory(observer, dir, bus, loaded.runtime));
            const { session } = await sdk.createAgentSession({
                cwd: dir, agentDir: dir, sessionManager: manager, modelRuntime: runtime, model, thinkingLevel: "off",
                settingsManager, resourceLoader: loader,
                customTools: [{
                    name: "local_fixture", label: "Fixture", description: "Synthetic local tool", parameters: Type.Object({}),
                    async execute() {
                        executions++;
                        inspect("tool");
                        return { content: [{ type: "text", text: "Synthetic result" }], details: { private: "NON_PROMPT" } };
                    },
                }],
            });
            sub.after(() => {
                detach?.();
                source.dispose();
                session.dispose();
            });
            const errors: string[] = [];
            await session.bindExtensions({
                mode: mode === "ask" ? "tui" : "print",
                uiContext: mode === "ask" ? {} as ExtensionUIContext : undefined,
                onError: e => errors.push(e.event),
            });
            await session.prompt("Synthetic question");
            if (mode === "thinking") await session.prompt("Synthetic follow-up");
            if (mode === "denied") settingsManager.setProjectTrusted(false);
            inspect("idle");
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
            assert.equal(executions, mode === "tool" ? 1 : 0);
            assert.equal(wire.length, ["tool", "thinking", "ask"].includes(mode) ? 2 : 1);
            assert.equal(attempts.length, wire.length);
            for (const [index, a] of attempts.entries()) {
                const sent = JSON.parse(wire[index].body);
                assert.ok(a.post);
                const post = JSON.parse(a.post);
                if (mode === "ws") {
                    assert.equal(wire[index].via, "ws");
                    delete post.stream;
                    delete post.background;
                    post.type = "response.create";
                }
                assert.deepEqual(sent, post);
                assert.ok(a.early);
                if (["changed", "wrong-media", "wrong-origin"].includes(mode)) {
                    assert.equal(a.ticket, undefined);
                    continue;
                }
                assert.ok(a.ticket);
                if (mode === "ws" || mode === "late") {
                    assert.equal(a.delegated, mode === "ws");
                    assert.equal(a.posted, false);
                    assert.ok(!a.live?.ok && !a.idle?.ok);
                    continue;
                }
                assert.ok(a.posted && a.created);
                if (mode === "used") {
                    assert.ok(!a.live?.ok && !a.idle?.ok);
                    continue;
                }
                assert.ok(a.early.every(type => type === "function"));
                const extra = (sent as Wire).tools.filter(tool => tool.type !== "function");
                assert.deepEqual(extra, hosted ? [{ type: "web_search" }, { type: "image_generation" }]
                    : mode === "video" ? [{ type: "video_read", execution: "client" }] : []);
                if (mode !== "ask") {
                    const names = (sent as Wire).tools.map(tool => tool.name);
                    assert.equal(names.includes("attach_video"), mode === "video");
                    assert.equal(names.includes("read_media"), mode !== "video");
                }
                if (mode === "ask" && index === 0) continue;
                const live = a.tool ?? a.live;
                assert.ok(live?.ok);
                const { snapshot } = live;
                await checkPrefix(model, snapshot, sent);
                const json = JSON.stringify(snapshot.messages);
                if (mode === "tool" && index === 0) {
                    assert.ok(a.tool?.ok);
                    assert.deepEqual(snapshot.messages.map(m => m.role), ["system", "user"]);
                }
                if (mode === "tool" && index === 1) {
                    assert.deepEqual(snapshot.messages.map(m => m.role), ["system", "user", "assistant", "toolResult"]);
                    assert.match(json, /Synthetic result/);
                }
                if (mode === "tips") assert.match(json, /Synthetic tip only/);
                if (mode === "custom") assert.match(json, /Synthetic reminder/);
                if (mode === "projected") {
                    assert.match(json, /Effective notice/);
                    assert.doesNotMatch(json, /Synthetic reminder/);
                }
                if (mode === "ask") assert.equal(json.split("Committed fixture choice").length, 2);
                if (mode === "thinking" && index === 1) {
                    assert.equal((sent as Wire).input.filter(item => item.type === "reasoning").length, 1);
                    assert.match(json, /Public answer 1/);
                }
                if (index !== attempts.length - 1) continue;
                assert.ok(a.finished);
                if (mode === "denied") {
                    assert.deepEqual(a.idle, { ok: false, reason: "denied" });
                    continue;
                }
                assert.ok(a.idle?.ok && a.idle.snapshot.hasPublicTail);
                const completed = a.idle.snapshot.messages;
                assert.deepEqual(completed.slice(0, -1), snapshot.messages);
                assert.deepEqual(completed.at(-1)?.content, [{ type: "text", text: "Public answer " + (index + 1) }]);
                assert.doesNotMatch(JSON.stringify(completed), /PRIVATE_|OPAQUE_SYNTHETIC|resp_\d/);
                const refresh = source.open(a.ticket, a.scope, sessionAccess(a.scope, a.ctx));
                assert.deepEqual(refresh, a.idle);
            }
        });
    }
});
