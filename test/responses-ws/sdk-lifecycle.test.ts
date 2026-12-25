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
        const check = accepted ? assert.rejects(pending, /server accepted/i) : pending;
        await setImmediate();
        t.mock.timers.tick(24);
        await setImmediate();
        assert.equal(f.transport.sockets[0].readyState, 1);
        assert.equal(f.counts.http, 0);
        t.mock.timers.tick(1);
        const result = await check;
        if (!accepted) assert.equal(result, "fallback");
        assert.deepEqual(f.counts, { sockets: 1, sends: 1, http: accepted ? 0 : 1 });
    });
}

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
