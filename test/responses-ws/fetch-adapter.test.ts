import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ResponsesStreamMessage, WsLease } from "../../mpep/responses-ws/ws-client.ts" with { "resolution-mode": "import" };

const url = "https://fixture.invalid/v1/responses";
const post = { method: "POST", body: JSON.stringify({ model: "fixture", stream: true, input: [] }) };
const message = (type: string) => ({ type: "message", message: { type, response: { id: "resp_1" } } });
const close = { type: "close" };
const reject = { type: "message", message: { type: "error", error: { code: "invalid", message: "Rejected secret" } } };
const stall = Symbol("stall");

/** No SDK socket or network. A stalled read settles only through the adapter's own idle or abort path. */
async function transport(frames: unknown[], signal?: AbortSignal, timeoutMs = 1000, sendError?: Error) {
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const sent: unknown[] = [];
    const released: boolean[] = [];
    const http: Request[] = [];
    const events: AsyncIterableIterator<ResponsesStreamMessage> = {
        [Symbol.asyncIterator]() { return this; },
        async next() {
            const frame = frames.shift();
            if (frame === stall) return new Promise<IteratorResult<ResponsesStreamMessage>>(() => {});
            if (frame instanceof Error) throw frame;
            if (!frame) return { done: true, value: undefined };
            return { done: false, value: frame as ResponsesStreamMessage };
        },
    };
    const lease: WsLease = {
        events,
        interrupted: new AbortController().signal,
        send(payload) {
            sent.push(payload);
            if (sendError) throw sendError;
        },
        release: reusable => { released.push(reusable); },
        redactErrorMessage: text => text.replaceAll("secret", "[filtered]"),
    };
    const fetch = createWsFetch({ async acquire() { return lease; } }, {
        provider: "fixture", signal, timeoutMs,
    }, async (input, init) => {
        http.push(new Request(input, init));
        return new Response("HTTP fallback", { status: 429, headers: { "retry-after": "1" } });
    });
    return { fetch, sent, released, http };
}

const largePost = JSON.stringify({
    model: "fixture", stream: true, background: false,
    input: [{ role: "user", content: "中文 📎 \uFEFF \ud800 " + "A".repeat(128 * 1024) }],
});

function sdkPost(body = largePost, signal = new AbortController().signal) {
    const headers = new Headers({ "content-type": "application/json", "x-fixture": "original" });
    return { signal, method: "POST", headers, body };
}

async function expectedCreate(request: Request) {
    const { stream, background, ...fields } = await request.json() as Record<string, unknown>;
    return { ...fields, type: "response.create" };
}

test("WS: a large SDK string matches Fetch JSON without cloning the POST body", async t => {
    const init = sdkPost();
    const expected = await expectedCreate(new Request(url, init).clone());
    const f = await transport([message("response.completed")]);
    const clone = t.mock.method(Request.prototype, "clone");
    const result = f.fetch(url, init);
    init.body = post.body; // The fetch invocation already captured its input.
    assert.match(await (await result).text(), /response\.completed/);
    assert.deepEqual(f.sent, [expected]);
    assert.deepEqual(f.released, [true]);
    assert.equal(f.http.length, 0);
    assert.equal(clone.mock.callCount(), 0, "the SDK POST was already serialized");
});

test("WS: Fetch still converts raw lone surrogates, BOMs and nonstandard request inputs", async t => {
    const lone = largePost.replace("\\ud800", "\ud800");
    const cases: [string | URL | Request, RequestInit?][] = [
        [url, sdkPost(lone)],
        [url, sdkPost("\uFEFF" + largePost)],
        [url, sdkPost(post.body)],
        [url, { ...sdkPost(), body: new TextEncoder().encode(largePost) }],
        [url, { ...sdkPost(), keepalive: true }],
        [url, { ...sdkPost(), headers: new Headers({ "content-type": "text/plain" }) }],
        [url, { ...sdkPost(), method: "post" }],
        [new URL(url), sdkPost()],
        [new Request(url, sdkPost())],
    ];
    const clone = t.mock.method(Request.prototype, "clone");
    for (const [input, init] of cases) {
        const expected = await expectedCreate(new Request(input instanceof Request ? input.clone() : input, init));
        const count = clone.mock.callCount();
        const f = await transport([message("response.completed")]);
        await (await f.fetch(input, init)).text();
        assert.deepEqual(f.sent, [expected]);
        assert.equal(clone.mock.callCount(), count + 1);
    }
});

test("WS: accessor and proxy bodies are read only by Request, never by a speculative shortcut", async () => {
    for (const proxy of [false, true]) {
        let reads = 0;
        const read = () => ++reads === 1 ? largePost : post.body;
        const init = proxy ? new Proxy(sdkPost(largePost.replace("fixture", "decoy")), {
            get: (target, key) => key === "body" ? read() : Reflect.get(target, key),
        }) : { ...sdkPost(), get body() { return read(); } };
        const f = await transport([message("response.completed")]);
        await (await f.fetch(url, init)).text();
        assert.equal(reads, 1);
        assert.deepEqual(f.sent, [{ model: "fixture", input: JSON.parse(largePost).input, type: "response.create" }]);
    }
});

test("WS: unsupported or unsent large SDK posts preserve the original HTTP request", async () => {
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const endpoint = url + "?version=1";
    for (const body of [
        largePost,
        largePost.slice(0, -1),
        largePost.replace('"stream":true', '"stream":false'),
        largePost.replace('"background":false', '"background":true'),
    ]) {
        const init = sdkPost(body);
        const handshakes: [string, string | null][] = [];
        const fetch = createWsFetch({
            async acquire(target, headers) {
                handshakes.push([target.href, headers.get("x-fixture")]);
                throw new Error("offline handshake");
            },
        }, { provider: "fixture" }, async (input, options) => {
            assert.ok(input instanceof Request && !input.bodyUsed);
            assert.equal(input.method, "POST");
            assert.equal(input.url, endpoint);
            assert.equal(input.headers.get("x-fixture"), "original");
            assert.equal(options?.signal?.aborted, false);
            assert.equal(await input.text(), body);
            return new Response("original", { status: 429 });
        });
        const pending = fetch(endpoint, init);
        init.body = post.body;
        init.headers.set("x-fixture", "later");
        assert.equal((await pending).status, 429);
        assert.deepEqual(handshakes, body === largePost ? [[endpoint, "original"]] : []);
    }
});

test("WS: queued aborts beat a ready large write; an unconfirmed write never falls back", async () => {
    for (const source of ["SDK", "owner"]) {
        const controller = new AbortController();
        const f = await transport([message("response.completed")], source === "owner" ? controller.signal : undefined);
        const pending = f.fetch(url, sdkPost(largePost, source === "SDK" ? controller.signal : undefined));
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
        await assert.rejects(pending, /aborted/i);
        assert.deepEqual([f.sent.length, f.http.length], [0, 0]);
    }
    const unknown = await transport([close]);
    await assert.rejects(unknown.fetch(url, sdkPost()), /closed/i);
    assert.deepEqual([unknown.sent.length, unknown.http.length], [1, 0]);
    assert.deepEqual(unknown.released, [false]);
});

test("WS: one unconfirmed write rejects fetch without an adapter HTTP replay", async () => {
    for (const failure of [close, stall, undefined, new Error("socket hang up"), { type: "reconnecting" }, { type: "raw" }]) {
        const f = await transport([{ type: "open" }, failure], undefined, 10);
        await assert.rejects(f.fetch(url, post), /closed|timeout|socket hang up|interrupted|non-JSON/i);
        assert.equal(f.sent.length, 1);
        assert.deepEqual(f.released, [false]);
        assert.equal(f.http.length, 0);
    }
});

test("WS: an ambiguous send exception cannot prove non-delivery or leak its cause", async () => {
    const fault = new Error("write failed: secret", { cause: new Error("secret") });
    const f = await transport([], undefined, 1000, fault);
    await assert.rejects(f.fetch(url, post), (error: Error) => {
        assert.match(error.message, /write failed: \[filtered\]/);
        assert.equal(error.cause, undefined);
        return true;
    });
    assert.deepEqual([f.sent.length, f.http.length], [1, 0]);
});

test("WS: JSON ping is not acceptance and does not lock out the caller's next attempt", async () => {
    const ping = { type: "message", message: { type: "ping" } };
    const f = await transport([ping, close, ping, message("response.completed")]);
    await assert.rejects(f.fetch(url, post), /closed/);
    assert.deepEqual([f.sent.length, f.http.length], [1, 0]);
    const next = await f.fetch(url, post);
    assert.match(await next.text(), /response\.completed/);
    assert.deepEqual([f.sent.length, f.http.length], [2, 0]);
    assert.deepEqual(f.released, [false, true]);

    const accepted = await transport([ping, message("response.output_text.delta"), close]);
    const reader = (await accepted.fetch(url, post)).body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /response\.output_text\.delta/);
    await assert.rejects(reader.read(), /server accepted/i);
    assert.deepEqual([accepted.sent.length, accepted.http.length], [1, 0]);
});

test("WS: a handshake failure keeps the original POST intact and retries stay on HTTP", async () => {
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    let handshakes = 0;
    const http: Request[] = [];
    const fetch = createWsFetch({
        async acquire(): Promise<never> {
            handshakes++;
            throw new Error("handshake failed");
        },
    }, { provider: "fixture" }, async (input, init) => {
        http.push(new Request(input, init));
        return new Response("HTTP fallback", { status: 429, headers: { "retry-after": "1" } });
    });
    for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(url, post);
        assert.equal(response.status, 429);
        assert.equal(response.headers.get("retry-after"), "1");
        assert.equal(await response.text(), "HTTP fallback");
        assert.equal(await http[attempt].text(), post.body);
    }
    assert.deepEqual([handshakes, http.length], [1, 2]);
});

test("WS: acknowledgement commits even without output, including disconnects, EOF and idle expiry", async () => {
    const { isRetryableAssistantError, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    for (const kind of ["response.created", "response.queued", "response.in_progress", "response.output_item.added"]) {
        for (const failure of [close, stall, undefined, new Error("503 connection lost"), { type: "reconnected" }]) {
            const f = await transport([message(kind), failure], undefined, 10);
            const response = await f.fetch(url, post);
            assert.equal(response.headers.get("x-mpep-transport"), "websocket");
            const reader = response.body!.getReader();
            assert.ok(new TextDecoder().decode((await reader.read()).value).includes(kind));
            await assert.rejects(reader.read(), (error: Error) => {
                assert.match(error.message, /server accepted/i);
                assert.equal(isRetryableAssistantError({
                    ...fauxAssistantMessage(""), stopReason: "error", errorMessage: error.message,
                }), false);
                return true;
            });
            const repeated = await f.fetch(url, post);
            await assert.rejects(repeated.text(), /server accepted/i);
            assert.equal(f.sent.length, 1);
            assert.deepEqual(f.released, [false]);
            assert.equal(f.http.length, 0);
        }
    }
});

test("WS: caller aborts and provider rejections never become HTTP fallback or ambiguous acceptance", async () => {
    for (const accepted of [false, true]) {
        const lead = accepted ? [message("response.created")] : [];
        const rejected = await transport([...lead, reject]);
        const response = await rejected.fetch(url, post);
        await assert.rejects(response.text(), /invalid: Rejected \[filtered\]/);
        assert.deepEqual(rejected.released, [false]);
        assert.equal(rejected.http.length, 0);

        const owner = new AbortController();
        const cancelled = await transport([...lead, stall], owner.signal);
        const pending = cancelled.fetch(url, post);
        if (accepted) await pending;
        else while (!cancelled.sent.length) await new Promise(resolve => setImmediate(resolve));
        owner.abort();
        await assert.rejects(pending.then(value => value.text()), /aborted/i);
        assert.deepEqual(cancelled.released, [false]);
        assert.equal(cancelled.http.length, 0);
    }
});

test("WS: SDK socket errors and explicit server errors share a channel but not a retry policy", async () => {
    const { WebSocketError } = await import("openai/resources/responses/internal-base");
    const interrupted = { type: "error", error: new WebSocketError("socket timeout 503", null) };
    const refused = {
        type: "error",
        error: new WebSocketError("server error", {
            type: "error", message: "Rejected secret", code: "invalid", param: null, sequence_number: 1,
        }),
    };
    const unconfirmed = await transport([interrupted]);
    await assert.rejects(unconfirmed.fetch(url, post), /socket timeout 503/);
    assert.equal(unconfirmed.http.length, 0);
    const accepted = await transport([message("response.queued"), interrupted]);
    await assert.rejects((await accepted.fetch(url, post)).text(), /server accepted/i);
    assert.equal(accepted.http.length, 0);
    for (const frames of [[refused], [message("response.in_progress"), refused]]) {
        const f = await transport(frames);
        await assert.rejects((await f.fetch(url, post)).text(), /invalid: Rejected \[filtered\]/);
        assert.equal(f.http.length, 0);
    }
});

test("WS: normal terminal responses are forwarded once and release a reusable lease", async () => {
    for (const kind of ["response.completed", "response.incomplete", "response.failed"]) {
        const f = await transport([message("response.created"), message(kind)]);
        const body = await (await f.fetch(url, post)).text();
        assert.deepEqual(body.trim().split("\n\n").map(line => JSON.parse(line.slice(6)).type), ["response.created", kind]);
        assert.deepEqual(f.released, [true]);
        assert.equal(f.http.length, 0);
    }
});

test("WS: real Pi 1.11 adapter and turn retry policy do not replay an accepted transport failure", async () => {
    const { retryAssistantCall, isRetryableAssistantError, normalizeContext } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const model = {
        api: "openai-responses", provider: "fixture", id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1",
        input: ["text"], reasoning: false, contextWindow: 32000, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } satisfies Model<"openai-responses">;
    for (const failure of [close, stall, new Error("WebSocket error: 503 timeout")]) {
        const f = await transport([message("response.created"), failure], undefined, 15);
        let turns = 0;
        let attempts = 0;
        const response = await retryAssistantCall(async () => {
            turns++;
            return streamSimple(model, normalizeContext({ messages: [] }), {
                apiKey: "offline", maxRetries: 2,
                fetch: (...args) => { attempts++; return f.fetch(...args); },
            }).result();
        }, { enabled: true, maxRetries: 2, baseDelayMs: 1 }, undefined);
        assert.equal(response.stopReason, "error");
        assert.match(response.errorMessage ?? "", /server accepted/i);
        assert.equal(isRetryableAssistantError(response), false);
        assert.deepEqual([turns, attempts, f.sent.length, f.http.length], [1, 1, 1, 0]);
    }
});
