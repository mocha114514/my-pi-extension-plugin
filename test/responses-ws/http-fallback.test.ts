import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { WsLease } from "../../mpep/responses-ws/ws-client.ts" with { "resolution-mode": "import" };

const model = {
    api: "openai-responses", provider: "fixture", id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1",
    input: ["text"], reasoning: false, contextWindow: 32000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"openai-responses">;
const frame = (type: string, response: object = {}) =>
    `data: ${JSON.stringify({ type, response: { id: "resp_fixture", ...response } })}\n\n`;
const created = frame("response.created");
const completed = frame("response.completed", { status: "completed", output: [] });
const broken = new TypeError("terminated: socket hang up");

function sse(...chunks: (string | Error)[]): Response {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
            const next = chunks.shift();
            if (next === undefined) controller.close();
            else if (typeof next === "string") controller.enqueue(encoder.encode(next));
            else controller.error(next);
        },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream; charset=utf-8", "x-fixture": "intact" } });
}

/** Rebuild the fetch for every Pi turn, as the real provider dispatcher does. */
async function run(
    reply: (attempt: number) => Response,
    { ordinary = false, abort = false }: { ordinary?: boolean; abort?: boolean } = {},
) {
    const { isRetryableAssistantError, normalizeContext, retryAssistantCall } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const owner = new AbortController();
    const counts = { turns: 0, ws: 0, http: 0 };
    const events: string[] = [];
    const statuses: number[] = [];
    const http = async () => reply(++counts.http);
    const pool = {
        async acquire(): Promise<WsLease> {
            return {
                interrupted: new AbortController().signal,
                send: () => { counts.ws++; },
                // The socket closes without acknowledging this create.
                events: (async function* () {})(),
                release: reusable => assert.equal(reusable, false),
                redactErrorMessage: text => text,
            };
        },
    };
    const result = await retryAssistantCall(async () => {
        counts.turns++;
        const fetch = ordinary ? http : createWsFetch(pool, { provider: model.provider, signal: owner.signal }, http);
        return streamSimple(model, normalizeContext({ messages: [] }), {
            fetch, apiKey: "offline", maxRetries: 1, signal: owner.signal,
            onResponse: ({ headers, status }) => {
                if (status === 200) assert.equal(headers["x-fixture"], "intact");
                statuses.push(status);
            },
            onProviderStreamEvent: event => {
                const { type } = event as { type: string };
                events.push(type);
                if (abort && type === "response.created") owner.abort();
            },
        }).result();
    }, { enabled: true, maxRetries: 1, baseDelayMs: 1 }, owner.signal);
    return { counts, events, statuses, result, retryable: isRetryableAssistantError(result) };
}

for (const [name, reply] of [
    ["EOF", () => sse(created)],
    ["socket failure", () => sse(created, broken)],
    ["early DONE", () => sse(frame("response.queued"), "data: [DONE]\n\n")],
    ["a coalesced acknowledgement and DONE", () => sse(created + "data: [DONE]\n\n")],
    ["split CRLF and multiline data", () => sse(": heartbeat\r\nevent: response.in_progress\r\nda",
        'ta: {"type":\r\ndata: "response.in_progress"}\r\n\r', "\n", broken)],
] as const) {
    test(`WS fallback: Pi must not replay an accepted HTTP stream after ${name}`, async () => {
        const { counts, retryable, result, events } = await run(reply);
        assert.equal(result.stopReason, "error");
        assert.deepEqual({ ...counts, retryable }, { turns: 1, ws: 1, http: 1, retryable: false }, result.errorMessage ?? name);
        assert.match(result.errorMessage ?? "", /server accepted/i);
        assert.equal(events.length, 1);
    });
}

test("WS fallback: pre-ack interruptions and ordinary HTTP keep Pi's retry policy", async () => {
    for (const ordinary of [false, true]) {
        const first = ordinary ? created : ": response.created\n\ndata: {\"type\":\"ping\"}\n\n";
        for (const reply of [() => sse(first, broken), () => sse(first)]) {
            const { counts, retryable } = await run(reply, { ordinary });
            assert.deepEqual(counts, { turns: 2, ws: ordinary ? 0 : 2, http: 2 });
            assert.equal(retryable, true);
        }
    }
});

test("WS fallback: HTTP retries before acknowledgement stay on HTTP, then commit on acceptance", async () => {
    const { counts, statuses, retryable } = await run(attempt => attempt === 1
        ? new Response("busy", { status: 429, headers: { "retry-after-ms": "1" } })
        : sse(created));
    assert.deepEqual({ ...counts, retryable }, { turns: 1, ws: 1, http: 2, retryable: false });
    assert.deepEqual(statuses, [429, 200]);
});

test("WS fallback: repeated fetch after acceptance cannot send again; unsupported creates bypass the guard", async () => {
    const { createWsFetch } = await import("../../mpep/responses-ws/fetch-adapter.ts");
    const pool = { async acquire(): Promise<never> { throw broken; } };
    const url = model.baseUrl + "/responses";
    for (const stream of [true, false]) {
        let sends = 0;
        const fetch = createWsFetch(pool, { provider: model.provider }, async () => {
            sends++;
            return sse(created);
        });
        for (let i = 0; i < 2; i++) {
            const response = await fetch(url, { method: "POST", body: JSON.stringify({ stream, input: [] }) });
            if (stream) await assert.rejects(response.text(), /server accepted/i);
            else assert.equal(await response.text(), created);
        }
        assert.equal(sends, stream ? 1 : 2);
    }
});

test("WS fallback: preserve terminal events, explicit refusal and caller abort", async () => {
    for (const end of [completed, completed.trimEnd(), completed + "data: [DONE]\n\n"]) {
        const { counts, result, events } = await run(() => sse(created + end));
        assert.equal(result.stopReason, "stop");
        assert.deepEqual(events, ["response.created", "response.completed"]);
        assert.deepEqual(counts, { turns: 1, ws: 1, http: 1 });
    }
    const refusal = frame("response.failed", { status: "failed", error: { code: "invalid", message: "fixture denial" } });
    for (const end of [
        refusal,
        'data: {"type":"error","code":"invalid","message":"fixture denial"}\n\n',
        'event: error\ndata: {"message":"fixture denial"}',
    ]) {
        const { counts, result } = await run(() => sse(created, end));
        assert.match(result.errorMessage ?? "", /fixture denial/);
        assert.deepEqual(counts, { turns: 1, ws: 1, http: 1 });
    }
    const cancelled = await run(() => sse(created, broken), { abort: true });
    assert.equal(cancelled.result.stopReason, "aborted");
    assert.doesNotMatch(cancelled.result.errorMessage ?? "", /server accepted/i);
    assert.deepEqual(cancelled.counts, { turns: 1, ws: 1, http: 1 });
});
