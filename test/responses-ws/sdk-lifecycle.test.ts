import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Model } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };

import type { WsRequestContext } from "../../mpep/responses-ws/ws-client.ts" with { "resolution-mode": "import" };

const model = {
    api: "openai-responses", provider: "fixture", id: "fixture", name: "Fixture",
    baseUrl: "https://fixture.invalid/v1", input: ["text"], reasoning: false,
    contextWindow: 32000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"openai-responses">;
const created = { type: "response.created", response: { id: "resp_1" } };
const completed = { type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } };
const disconnect = Symbol("abnormal close");

/** Replace only the physical adapter. SDK 6 owns error wrapping, iterators and reconnect;
 * Pi and its nested SDK 7 own fetch cancellation, SSE parsing and error classification. */
async function fixture(t: TestContext, ...frames: (object | typeof disconnect)[]) {
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { normalizeContext, isRetryableAssistantError } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const { ResponsesWsPool } = await import("../../mpep/responses-ws/ws-client.ts");
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const owner = new AbortController();
    const pool = new ResponsesWsPool();
    const counts = { sockets: 0, sends: 0, http: 0 };
    const events: unknown[] = [];
    t.after(() => pool.dispose());
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const context: WsRequestContext = {
        provider: model.provider, sessionId: "fixture", signal: owner.signal, env: { no_proxy: "*" },
    };
    const transport = { autoOpen: true, sockets: [] as Socket[] };

    class Socket extends EventEmitter {
        readonly platformSocket = this;
        readyState = 0;

        constructor(readonly handshakeTimeout?: number) { super(); }

        open() {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.emit("open");
        }

        send() {
            counts.sends++;
            for (const frame of frames) {
                if (frame === disconnect) return this.close(1006);
                this.emit("message", JSON.stringify(frame), false);
            }
        }

        close(code = 1000) {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.emit("close", code, "");
        }

        terminate() { this.close(1006); }
    }

    // ExactUrlResponsesWS delegates to this protected SDK factory, never to a network socket.
    const prototype = ResponsesWS.prototype as unknown as { _createSocket(): Socket };
    t.mock.method(prototype, "_createSocket", function (this: { _wsOptions: { handshakeTimeout?: number } }) {
        counts.sockets++;
        const socket = new Socket(this._wsOptions.handshakeTimeout);
        transport.sockets.push(socket);
        if (transport.autoOpen) queueMicrotask(() => socket.open());
        return socket;
    });

    function request(apiKey = "offline-test-token") {
        const fetch = createWsFetch(pool, context, async () => {
            counts.http++;
            throw new Error("Unexpected HTTP fallback");
        });
        return streamSimple(model, normalizeContext({ messages: [] }), {
            apiKey, signal: owner.signal, timeoutMs: context.timeoutMs, maxRetries: 0, fetch,
            onProviderStreamEvent: event => { events.push(event); },
        }).result();
    }

    function connect(websocketConnectTimeoutMs?: number) {
        transport.autoOpen = false;
        return pool.acquire(new URL("responses", model.baseUrl + "/"), new Headers(), { ...context, websocketConnectTimeoutMs });
    }

    return { owner, pool, request, counts, frames, events, isRetryableAssistantError, transport, context, connect };
}

for (const setting of [0, "disabled"] as const) {
    test(`WS connect: Pi ${setting} installs neither handshake nor open deadline`, async t => {
        const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
        const settings = SettingsManager.inMemory({ websocketConnectTimeoutMs: setting });
        const budget = settings.getWebSocketConnectTimeoutMs();
        assert.equal(budget, 0);
        const f = await fixture(t);
        const schedule = t.mock.method(globalThis, "setTimeout");
        const result = Promise.allSettled([f.connect(budget)]);
        await setImmediate();
        const [socket] = f.transport.sockets;
        const timers = schedule.mock.calls.map(call => call.arguments[1]);
        schedule.mock.restore();
        t.mock.timers.tick(60_001);
        await setImmediate();
        const state = socket.readyState;
        socket.open();
        const [outcome] = await result;
        assert.deepEqual({ handshake: socket.handshakeTimeout, timers, state, result: outcome.status }, {
            handshake: undefined, timers: [], state: 0, result: "fulfilled",
        });
        assert.equal(getEventListeners(f.owner.signal, "abort").length, 0);
        if (outcome.status === "fulfilled") outcome.value.release(false);
        assert.equal(socket.readyState, 3);
    });
}

for (const setting of [undefined, 37]) {
    test(`WS connect: ${setting ?? "unset"} keeps matching physical and open deadlines`, async t => {
        const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
        const settings = SettingsManager.inMemory({ websocketConnectTimeoutMs: setting });
        const budget = settings.getWebSocketConnectTimeoutMs();
        assert.equal(budget, setting);
        const f = await fixture(t);
        const failed = assert.rejects(f.connect(budget), /connection timed out/);
        await setImmediate();
        const [socket] = f.transport.sockets;
        const expected = setting ?? 60_000;
        assert.equal(socket.handshakeTimeout, expected);
        t.mock.timers.tick(expected - 1);
        await setImmediate();
        assert.equal(socket.readyState, 0);
        t.mock.timers.tick(1);
        await failed;
        assert.equal(socket.readyState, 3);
        assert.equal(getEventListeners(f.owner.signal, "abort").length, 0);
    });
}

for (const action of ["abort", "dispose", "close"] as const) {
    test(`WS connect: ${action} ends a disabled wait without advancing the clock or reconnecting`, async t => {
        const f = await fixture(t);
        const errors = { abort: /aborted/, dispose: /disposed/, close: /closed before it opened/ };
        const failed = assert.rejects(f.connect(0), errors[action]);
        await setImmediate();
        const [socket] = f.transport.sockets;
        assert.equal(socket.readyState, 0);
        if (action === "abort") f.owner.abort();
        if (action === "dispose") f.pool.dispose();
        if (action === "close") socket.close(1006);
        await failed;
        assert.equal(socket.readyState, 3);
        assert.equal(getEventListeners(f.owner.signal, "abort").length, 0);
        t.mock.timers.tick(60_001);
        await setImmediate();
        assert.deepEqual(f.counts, { sockets: 1, sends: 0, http: 0 });
    });
}

test("WS connect: disabling open timeout does not disable Pi's outer SDK request budget", async t => {
    const f = await fixture(t);
    f.transport.autoOpen = false;
    f.context.websocketConnectTimeoutMs = 0;
    f.context.timeoutMs = 25;
    const pending = f.request();
    await setImmediate();
    assert.equal(f.transport.sockets[0].readyState, 0);
    t.mock.timers.tick(25);
    assert.equal((await pending).stopReason, "error");
    assert.equal(f.transport.sockets[0].readyState, 3);
    assert.equal(f.owner.signal.aborted, false);
    assert.deepEqual(f.counts, { sockets: 1, sends: 0, http: 0 });
});

for (const accepted of [false, true]) {
    test(`WS connect: disabled handshake keeps the ${accepted ? "stream idle" : "first response"} budget`, async t => {
        const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
        const f = await fixture(t, ...accepted ? [created] : []);
        const fetch = createWsFetch(f.pool, {
            ...f.context, websocketConnectTimeoutMs: 0, timeoutMs: 25,
        }, async () => {
            f.counts.http++;
            return new Response("fallback", { status: 429 });
        });
        const pending = fetch(`${model.baseUrl}/responses`, {
            method: "POST", body: JSON.stringify({ model: model.id, stream: true, input: [] }),
        }).then(response => response.text());
        const check = assert.rejects(pending, accepted ? /server accepted/i : /idle timeout after 25ms/i);
        await setImmediate();
        t.mock.timers.tick(24);
        await setImmediate();
        assert.equal(f.transport.sockets[0].readyState, 1);
        assert.equal(f.counts.http, 0);
        t.mock.timers.tick(1);
        await check;
        assert.deepEqual(f.counts, { sockets: 1, sends: 1, http: 0 });
    });
}

test("WS SDK: a socket lost between acquisition and send is provably unsent", async t => {
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const f = await fixture(t);
    const fetch = createWsFetch({
        async acquire(...args) {
            const lease = await f.pool.acquire(...args);
            f.transport.sockets[0].close(1006);
            return lease;
        },
    }, f.context, async () => {
        f.counts.http++;
        return new Response("fallback");
    });
    const response = await fetch(model.baseUrl + "/responses", { method: "POST", body: "{}" });
    assert.equal(await response.text(), "fallback");
    assert.deepEqual(f.counts, { sockets: 1, sends: 0, http: 1 });
});

test("WS connect: recovered physical socket inherits disabled handshake without replaying the create", async t => {
    const f = await fixture(t, created, disconnect);
    f.context.websocketConnectTimeoutMs = 0;
    assert.match((await f.request()).errorMessage ?? "", /server accepted/i);
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.deepEqual(f.transport.sockets.map(socket => socket.handshakeTimeout), [undefined, undefined]);
    assert.deepEqual(f.counts, { sockets: 2, sends: 1, http: 0 });
});

for (const action of ["recover", "abort", "dispose"] as const) {
    test(`WS SDK: ${action} after accepted disconnect without resubmitting`, async t => {
        const f = await fixture(t, created, disconnect);
        const message = await f.request();
        assert.match(message.errorMessage ?? "", /server accepted/i);
        assert.equal(f.isRetryableAssistantError(message), false);
        assert.equal(f.owner.signal.aborted, false);
        if (action === "abort") f.owner.abort();
        if (action === "dispose") f.pool.dispose();

        // Advance beyond SDK 6's first jittered delay. No second request has been made yet.
        t.mock.timers.tick(2000);
        await setImmediate();
        assert.deepEqual(f.counts, { sockets: action === "recover" ? 2 : 1, sends: 1, http: 0 });
        if (action !== "recover") return;

        f.frames.splice(0, f.frames.length, completed);
        assert.equal((await f.request()).stopReason, "stop");
        assert.deepEqual(f.counts, { sockets: 2, sends: 2, http: 0 });
    });
}

test("WS SDK: nested and flat refusals keep Pi's provider retry classification", async t => {
    const f = await fixture(t);
    for (const code of ["invalid_prompt", "server_error"]) {
        const error = { code, message: "Rejected offline-test-token", type: "invalid_request_error", param: null };
        for (const event of [
            { type: "error", status: code === "server_error" ? 500 : 400, error },
            { ...error, type: "error", sequence_number: 1 },
        ]) {
            f.frames.splice(0, f.frames.length, event);
            const message = await f.request();
            assert.equal(message.stopReason, "error");
            assert.equal(f.isRetryableAssistantError(message), code === "server_error", message.errorMessage ?? code);
            assert.match(message.errorMessage ?? "", new RegExp(`${code}: Rejected \\[redacted\\]`));
        }
    }
    assert.equal(f.counts.http, 0);
});

test("WS SDK: scrub incomplete diagnostics but preserve Pi stop reasons and output", async t => {
    const incomplete = (reason: string) => ({
        type: "response.incomplete", response: {
            id: "resp_1", status: "incomplete", incomplete_details: { reason },
            output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "offline-test-token" }] }],
        },
    });
    const f = await fixture(t, incomplete("rejected offline-test-token"));
    const rejected = await f.request();
    assert.equal(rejected.errorMessage, "Response incomplete: rejected [redacted]");
    assert.equal(rejected.rawStopReason, "incomplete.rejected [redacted]");
    assert.deepEqual(f.events, [incomplete("rejected [redacted]")]);

    // Even a short credential matching part of an enum must not change Pi's classification.
    for (const reason of ["max_output_tokens", "content_filter", "max_messages", "steered"]) {
        f.frames.splice(0, f.frames.length, incomplete(reason));
        const message = await f.request(reason.split("_")[0]);
        assert.equal(message.rawStopReason, `incomplete.${reason}`);
        assert.equal(message.stopReason, reason === "max_output_tokens" ? "length" : "error");
        assert.deepEqual(f.events.at(-1), incomplete(reason));
    }
});

test("WS SDK: scrub failed terminal errors without changing normal output", async t => {
    const part = { type: "output_text", text: "offline-test-token", annotations: [] };
    const item = { type: "message", role: "assistant", id: "msg", content: [part] };
    const done = { type: "response.output_item.done", output_index: 0, item };
    const failure = {
        type: "response.failed", response: {
            id: "resp_1", status: "failed", error: { code: "invalid_prompt", message: "Rejected offline-test-token" },
        },
    };
    const f = await fixture(t, created, done, failure);
    const message = await f.request();
    assert.equal(message.stopReason, "error");
    assert.equal(message.errorMessage, "invalid_prompt: Rejected [redacted]");
    assert.equal(f.isRetryableAssistantError(message), false);
    assert.deepEqual(f.events, [created, done, {
        ...failure, response: { ...failure.response, error: { code: "invalid_prompt", message: "Rejected [redacted]" } },
    }]);
    assert.deepEqual(f.counts, { sockets: 1, sends: 1, http: 0 });

    // Pi uses the incomplete reason when response.error is absent.
    f.frames.splice(0, f.frames.length, {
        type: "response.failed",
        response: { id: "resp_2", status: "failed", error: null, incomplete_details: { reason: "offline-test-token" } },
    });
    const fallback = await f.request();
    assert.equal(fallback.errorMessage, "incomplete: [redacted]");
    assert.equal(f.isRetryableAssistantError(fallback), false);
});

// Pi can call the same fetch again for a provider retry or start a fresh
// provider request on an Agent retry. Neither is an adapter fallback.
for (const [fault, retry, turns, attempts] of [
    ["disconnect", "none", 1, 1],
    ["disconnect", "provider", 1, 2],
    ["ping then disconnect", "agent", 2, 2],
    ["SDK timeout", "agent", 2, 2],
    ["ping then SDK timeout", "agent", 2, 2],
    ["ping then acceptance", "both", 1, 1],
] as const) {
    test(`WS dispatch: ${fault}, retry=${retry}`, async t => {
        const { randomUUID } = await import("node:crypto");
        const { join } = await import("node:path");
        const { pathToFileURL } = await import("node:url");
        const { syncBuiltinESMExports } = await import("node:module");
        const { resolve } = await import("import-meta-resolve");
        const fs = (await import("node:fs/promises")).default;
        const previous = process.env;
        const dir = join(process.cwd(), "vb-test", `ws-dispatch-${randomUUID()}`);
        process.env = {
            HOME: dir, USERPROFILE: dir, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir,
            GOOGLE_CLOUD_API_KEY: "offline-vertex",
        };
        t.after(() => { process.env = previous; });
        const http = t.mock.method(globalThis, "fetch", async () => new Response("Unexpected HTTP", { status: 400 }));
        const sdk = await import("@earendil-works/pi-coding-agent");
        const ai = await import("@earendil-works/pi-ai");
        const { default: ws } = await import("../../mpep/responses-ws/index.ts");
        const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
        const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
        const runtime = await sdk.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
        });
        const physical = runtime.getModels("openai").find(m => m.api === model.api);
        assert.ok(physical);
        await runtime.setRuntimeApiKey(physical.provider, "offline-test-token");
        const requests = t.mock.method(runtime, "streamSimple");
        const provider = runtime.getProvider(physical.provider);
        assert.ok(provider);
        const streamSimple = provider.streamSimple.bind(provider);
        let fetches = 0;
        const counted: typeof provider.streamSimple = (route, context, options) => {
            const fetch = options?.fetch;
            assert.ok(fetch);
            return streamSimple(route, context, {
                ...options,
                fetch(...args) {
                    fetches++;
                    return fetch(...args);
                },
            });
        };
        t.mock.method(provider, "streamSimple", counted);
        const timeout = fault.endsWith("timeout");
        const settingsManager = sdk.SettingsManager.inMemory({
            compaction: { enabled: false }, cacheWarming: "off",
            retry: {
                enabled: retry === "agent" || retry === "both", maxRetries: 1, baseDelayMs: 100,
                provider: { maxRetries: retry === "provider" || retry === "both" ? 1 : 0, timeoutMs: 25 },
            },
        });
        const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        const loaded = resourceLoader.getExtensions();
        loaded.extensions.push(await loadExtensionFromFactory(ws, dir, sdk.createEventBus(), loaded.runtime));
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, modelRuntime: runtime, model: physical, settingsManager, resourceLoader,
            sessionManager: sdk.SessionManager.inMemory(dir), noTools: "all",
        });
        t.after(async () => { session.dispose(); await runtime.dispose(); });
        assert.equal(sdk.getAgentDir(), dir);
        const rules = { providers: { openai: { models: [{ id: physical.id, ws: true }] } } };
        const read = t.mock.method(fs, "readFile", async (file: unknown) => {
            assert.equal(file, join(dir, "models.json"));
            return JSON.stringify(rules);
        });
        syncBuiltinESMExports();
        try {
            await session.bindExtensions({ mode: "print", onError: e => assert.fail(e.error) });
        } finally {
            read.mock.restore();
            syncBuiltinESMExports();
        }
        const f = await fixture(t);
        if (fault.startsWith("ping")) f.frames.push({ type: "ping" });
        if (fault === "ping then acceptance") f.frames.push(created);
        if (!timeout) f.frames.push(disconnect);
        f.transport.autoOpen = !timeout;
        const outcomes: string[] = [];
        session.subscribe(event => {
            if (event.type === "message_end" && event.message.role === "assistant") {
                outcomes.push(event.message.errorMessage ?? event.message.stopReason);
            }
        });
        const pending = session.prompt("synthetic");
        await setImmediate();
        if (timeout) {
            // Open 5 ms into the SDK budget. Its deadline now precedes WS idle.
            t.mock.timers.tick(5);
            f.transport.autoOpen = true;
            f.transport.sockets[0].open();
            await setImmediate();
            t.mock.timers.tick(20);
            await setImmediate();
        }
        assert.equal(f.counts.sends, 1);
        f.frames.splice(0, f.frames.length, completed);
        t.mock.timers.tick(501);
        await setImmediate();
        await pending;
        const observed = [requests.mock.callCount(), fetches, f.counts.sends, http.mock.callCount()];
        t.diagnostic(`Pi requests / adapter calls / WS creates / HTTP: ${observed.join(" / ")}`);
        assert.deepEqual(observed, [turns, attempts, attempts, 0]);
        assert.equal(outcomes.length, turns);
        if (fault === "ping then acceptance") assert.match(outcomes[0], /server accepted/i);
        else assert.ok(outcomes.every(result => !/server accepted|offline-test-token/i.test(result)));
        if (attempts > 1) assert.equal(outcomes.at(-1), "stop");
    });
}
