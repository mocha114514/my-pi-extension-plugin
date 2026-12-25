import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { Socket } from "../request/offline.ts";
import { host } from "./host.ts";

interface Post {
    via: "ws" | "http";
    session: string | null;
    body: {
        prompt_cache_key?: string;
        prompt_cache_options?: unknown;
        prompt_cache_retention?: unknown;
        tool_choice?: string;
        input: unknown[];
    };
}

async function run(t: TestContext, ws: boolean, cache?: Parameters<typeof host>[3]) {
    const wire: Post[] = [];
    const respond = (post: Post) => {
        wire.push(post);
        const id = `reply_${wire.length}`;
        const item = {
            type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "Public answer", annotations: [] }],
        };
        return [
            { type: "response.created", response: { id } },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { id, status: "completed", output: [item] } },
        ];
    };
    const h = await host(t, async (input, init) => {
        const request = new Request(input, init);
        const events = respond({ via: "http", session: request.headers.get("session-id"), body: await request.json() as Post["body"] });
        return new Response(events.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    }, ws ? {
        holdMain: false,
        connect(_url, headers) {
            const session = headers.get("session-id");
            return new Socket(body => respond({ via: "ws", session, body: JSON.parse(body) }));
        },
    } : undefined, cache);
    const before = h.baseline();
    const sample = h.open();
    assert.ok(sample.ok);
    assert.ok(!JSON.stringify(sample.snapshot).includes(before.session));
    assert.equal(wire.length, 1);
    const ask = async (capture: BtwCapture = h.capture) => {
        const lease = await capture(new AbortController().signal);
        assert.ok(lease);
        t.after(() => lease.release());
        const prior = wire.length;
        const result = await lease.respond({
            signal: new AbortController().signal, question: "Side only", history: [], onDelta() {},
        });
        assert.equal(result.kind, "done");
        assert.equal(wire.length, prior + 1);
        const side = wire.at(-1)!;
        assert.equal(side.via, ws ? "ws" : "http");
        assert.ok(side.session && side.session !== before.session);
        assert.equal(side.body.tool_choice, "none");
        assert.deepEqual(side.body.input.slice(0, wire[0].body.input.length), wire[0].body.input);
        assert.deepEqual(h.baseline(), before);
        return side;
    };
    return { h, ask, main: wire[0], sample, id: before.session };
}

for (const ws of [false, true]) {
    const via = ws ? "WS" : "HTTP";
    test(`BTW cache ${via}: do not import a foreign key or proprietary options from the final create`, async t => {
        // Match Pi's UUID shape without matching the actual owning session.
        const uuid = randomUUID();
        const foreign = uuid.slice(0, 14) + "7" + uuid.slice(15);
        const { main, ask } = await run(t, ws, {
            changeAfterHook(body) {
                body.prompt_cache_key = foreign;
                body.prompt_cache_options = { extra: "PRIVATE_ROUTING" };
            },
        });
        assert.equal(main.body.prompt_cache_key, foreign);
        const side = await ask();
        assert.equal(side.body.prompt_cache_key, side.session);
        assert.equal(side.body.prompt_cache_options, undefined);
        assert.ok(!JSON.stringify(side).includes(foreign));
        assert.doesNotMatch(JSON.stringify(side), /PRIVATE_ROUTING/);
    });

    test(`BTW cache ${via}: Pi cacheRetention none remains off`, async t => {
        const { main, ask } = await run(t, ws, {
            retention: "none", compat: { supportsExplicitPromptCacheMode: true },
        });
        const side = await ask();
        for (const row of [main, side]) {
            assert.equal(row.body.prompt_cache_key, undefined);
            assert.equal(row.body.prompt_cache_retention, undefined);
            assert.deepEqual(row.body.prompt_cache_options, { mode: "explicit" });
        }
    });
}

test("BTW cache: native key omission without an explicit mode is not permission to enable caching", async t => {
    const { main, ask } = await run(t, false, { retention: "none" });
    assert.equal(main.body.prompt_cache_key, undefined);
    assert.equal(main.body.prompt_cache_options, undefined);
    assert.equal((await ask()).body.prompt_cache_key, undefined);
});

test("BTW cache: a caller-supplied sensitive session name does not become a transferable route", async t => {
    const { main, ask, sample } = await run(t, false, { sessionId: "sk-synthetic-custom-identity" });
    assert.equal(main.body.prompt_cache_key, "sk-synthetic-custom-identity");
    const side = await ask();
    assert.equal(side.body.prompt_cache_key, side.session);
    assert.doesNotMatch(JSON.stringify([side, sample]), /sk-synthetic-custom-identity/);
});

test("BTW cache: only the authorized snapshot object can redeem an attested key", async t => {
    const { h, main, ask, sample, id } = await run(t, false, { retention: "long" });
    assert.equal(main.body.prompt_cache_key, id);
    assert.equal(main.body.prompt_cache_retention, "24h");
    const actual = await ask();
    assert.equal(actual.body.prompt_cache_key, id);
    assert.equal(actual.body.prompt_cache_retention, undefined);
    const { createResponsesCapture } = await import("../../../mpep/btw/transport/capture.ts");
    const copy = Object.freeze({ ...sample.snapshot, prompt_cache_key: id });
    const cloned = await ask(createResponsesCapture({
        registry: h.registry, isProjectTrusted: () => h.settings.isProjectTrusted(), revoked: h.revoked.signal,
        open: () => ({ ok: true, snapshot: copy }),
    }));
    assert.equal(cloned.body.prompt_cache_key, cloned.session);

    // Even a second registry facade on the same authorized model runtime
    // does not own this request's cache evidence.
    const { ModelRegistry } = await import("@earendil-works/pi-coding-agent");
    const foreign = await ask(createResponsesCapture({
        registry: new ModelRegistry(h.runtime), isProjectTrusted: () => h.settings.isProjectTrusted(),
        revoked: h.revoked.signal, open: () => sample,
    }));
    assert.equal(foreign.body.prompt_cache_key, foreign.session);
});
