import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BtwRequest, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { endpoint, host, modelId } from "./host.ts";

type Output = { type: string; [key: string]: unknown };
interface Wire {
    body: {
        model: string;
        input: Output[];
        tools: { type: string; name?: string }[];
        tool_choice?: string;
        prompt_cache_key?: string;
        store: boolean;
    };
    session: string | null;
    request: string | null;
    rotated: boolean;
    redirect: Request["redirect"];
}

function stream(id: string, text: string, tool = false) {
    const item = {
        type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
    };
    const call = {
        type: "function_call", id: "fc_test", call_id: "call_test", name: "local_fixture", arguments: "{}", status: "completed",
    };
    const hidden = {
        type: "reasoning", id: `rs_${id}`, summary: [{ type: "summary_text", text: "PRIVATE_REASON" }],
        encrypted_content: "PRIVATE_ENCRYPTED",
    };
    const output = tool ? [call] : [hidden, item];
    const events: Output[] = [{ type: "response.created", response: { id } }];
    for (const [output_index, part] of output.entries()) {
        if (part === item) {
            events.push({ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] }, output_index });
            for (const delta of [text.slice(0, 2), text.slice(2, -1)]) {
                events.push({ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta });
            }
        }
        events.push({ type: "response.output_item.done", item: part, output_index });
    }
    events.push({ type: "response.completed", response: { id, status: "completed", output } });
    return sse(events);
}

function sse(events: Output[]) {
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    });
}

// Synthetic protocol contradictions, not reports about any live provider.
function httpCases(): Array<[string, Output[], string | undefined]> {
    const message = (id: string | undefined, ...texts: string[]) => ({
        type: "message", role: "assistant", id, status: "completed",
        content: texts.map(text => ({ type: "output_text", text, annotations: [] })),
    });
    const complete = (...output: Output[]) => ({
        type: "response.completed", response: { id: "owned", status: "completed", output },
    });
    const created = { type: "response.created", response: { id: "owned" } };
    const added = { type: "response.output_item.added", output_index: 0, item: { ...message("a"), status: "in_progress" } };
    const delta = { type: "response.output_text.delta", output_index: 0, item_id: "a", content_index: 0, delta: "Seen" };
    const done = { type: "response.output_item.done", output_index: 0, item: message("a", "Seen!") };
    const end = complete(done.item);
    const second = { ...added, output_index: 1, item: { ...added.item, id: "b" } };
    const refusal = { type: "response.refusal.delta", output_index: 1, item_id: "b", content_index: 0, delta: "No" };
    const refused = { ...message("b"), content: [{ type: "refusal", refusal: "No." }] };
    return [
        ["foreign completion", [created, added, delta, done, { ...end, response: { ...end.response, id: "other" } }], undefined],
        ["foreign response on delta", [created, added, { ...delta, response_id: "other" }, end], undefined],
        ["foreign delta item", [added, { ...delta, item_id: "b" }, end], undefined],
        ["foreign done item", [added, delta, { ...done, item: message("b", "Seen!") }, end], undefined],
        ["foreign terminal item", [added, delta, done, complete(message("b", "Seen!"))], undefined],
        ["item reused across slots", [added, { ...added, output_index: 1 }, end], undefined],
        ["replaced visible text", [created, added, delta, done, complete(message("a", "Other"))], undefined],
        ["moved to a different part", [added, delta, complete(message("a", "Other", "Seen!"))], undefined],
        ["partial IDs and suffix", [added, { ...delta, item_id: undefined }, complete(message(undefined, "Seen!"))], "Seen!"],
        ["completion only", [{ ...end, response: { status: "completed", output: [message(undefined, "Last")] } }], "Last"],
        ["undisplayed delta without added", [delta, complete(message("a", "Final only"))], "Final only"],
        ["interleaved slots and parts", [
            created, added, second, { ...delta, delta: "Se" }, refusal,
            { ...delta, delta: "en" }, { ...delta, content_index: 1, delta: "More" },
            complete(message("a", "Seen!", "More."), refused),
        ], "Seen!More.No."],
    ];
}

function ask(lease: BtwSnapshot, overrides: Partial<BtwRequest> = {}) {
    return lease.respond({
        question: "Side question", history: [], signal: new AbortController().signal, onDelta() {}, ...overrides,
    });
}

test("BTW HTTP: authorized Pi background, independent one-shot requests and cancellation", async t => {
    const wire: Wire[] = [];
    let reply: () => Response | Promise<Response> = () => stream(`main_${wire.length}`, "Main answer", wire.length === 1);
    const h = await host(t, async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.method, "POST");
        assert.equal(request.url, `${endpoint}/responses`);
        const authorization = request.headers.get("authorization");
        const rotated = authorization === "Bearer sk-rotated";
        assert.ok(rotated || authorization === "Bearer sk-synthetic");
        wire.push({
            body: await request.json() as Wire["body"], session: request.headers.get("session-id"),
            request: request.headers.get("x-client-request-id"), rotated, redirect: request.redirect,
        });
        return reply();
    });
    assert.equal(wire.length, 2);
    const main = wire[1];
    assert.equal(h.baseline().executions, 1);
    assert.ok(main.body.tools.some(tool => tool.type === "web_search"));
    assert.ok(main.body.tools.some(tool => tool.type === "image_generation"));
    const { BtwSession } = await import("../../../mpep/btw/core/session.ts");
    const auth = t.mock.method(h.registry, "getApiKeyAndHeaders");
    let settle = Promise.withResolvers<void>();
    const side = new BtwSession(() => {
        if (side.state.turns.length && !side.state.generating) settle.resolve();
    });
    t.after(() => side.dispose());
    await side.toggle(h.capture);
    assert.equal(side.state.background, "ready");
    assert.equal(await side.refresh(h.capture, () => true), "updated");
    const capture = async () => {
        const lease = await h.capture(new AbortController().signal);
        assert.ok(lease);
        t.after(() => lease.release());
        return lease;
    };
    const lease = await capture();
    const disposable = await capture();
    assert.equal(wire.length, 2);
    assert.equal(auth.mock.callCount(), 0, "open/refresh must not resolve secrets");
    t.diagnostic(`Full plugin chain: ${h.count}, two main requests, one tool execution`);

    // The old lease must survive actual changes to the main branch and model.
    await h.session.prompt("Later main question");
    const other = h.runtime.getModels("openai").find(model => model.id !== modelId && model.api === "openai-responses");
    assert.ok(other);
    await h.session.setModel(other);
    assert.equal(h.session.model?.id, other.id);
    const before = h.baseline();
    const send = async (question: string, text: string) => {
        const prior = wire.length;
        reply = () => stream(`side_${prior}`, text);
        side.setDraft(question);
        settle = Promise.withResolvers<void>();
        assert.ok(side.send());
        await settle.promise;
        assert.deepEqual(side.state.turns.at(-1), { question, answer: text, outcome: "done" });
        assert.equal(wire.length, prior + 1);
        return wire.at(-1)!;
    };
    const first = await send("Side one?", "First reply!");
    const second = await send("Side two?", "Second reply!");
    assert.ok(main.body.prompt_cache_key && main.body.prompt_cache_key === before.session);
    await h.runtime.setRuntimeApiKey("openai", "sk-rotated");
    const rotated = await send("After rotation?", "Fresh auth!");
    assert.equal(first.rotated, false);
    assert.equal(rotated.rotated, true);
    assert.equal(rotated.session, first.session);
    assert.equal(rotated.body.prompt_cache_key, rotated.session);
    assert.notEqual(rotated.body.prompt_cache_key, main.body.prompt_cache_key);
    const prefix = main.body.input;
    assert.deepEqual(first.body.input.slice(0, prefix.length), prefix);
    assert.deepEqual(second.body.input.slice(0, first.body.input.length), first.body.input);
    assert.equal(first.body.input.length, prefix.length + 2);
    assert.equal(second.body.input.length, first.body.input.length + 2);
    assert.match(JSON.stringify(first.body.input.at(-2)), /Main answer/);
    assert.match(JSON.stringify(first.body.input.at(-1)), /Do not continue the main task.*Side one/);
    assert.match(JSON.stringify(second.body.input.at(-2)), /First reply!/);
    assert.match(JSON.stringify(second.body.input.at(-1)), /Side two/);
    for (const row of [first, second]) {
        assert.equal(row.body.model, modelId);
        assert.equal(row.body.store, false);
        assert.equal(row.body.tool_choice, "none");
        assert.deepEqual(row.body.tools, main.body.tools.filter(tool => tool.type === "function"));
        assert.ok(row.session && row.session !== main.session && row.request && row.request !== main.request);
        assert.equal(row.body.prompt_cache_key, main.body.prompt_cache_key);
        assert.notEqual(row.session, before.session);
        assert.notEqual(row.request, before.session);
        const { prompt_cache_key, ...other } = row.body;
        assert.ok(!JSON.stringify(other).includes(before.session));
        assert.equal(row.redirect, "error");
        const json = JSON.stringify(row.body);
        assert.match(json, /Synthetic tip only/);
        assert.match(json, /Main tool result/);
        assert.doesNotMatch(json, /Later main question|PRIVATE_|previous_response_id|sk-synthetic|sk-rotated|response\.create/);
    }
    assert.equal(first.session, second.session);
    assert.notEqual(first.request, second.request);
    assert.equal(first.body.prompt_cache_key, second.body.prompt_cache_key);
    assert.deepEqual(h.baseline(), before);
    t.diagnostic(`Matched input items: main ${prefix.length}, first ${first.body.input.length}; ordinary tools ${first.body.tools.length}`);

    await t.test("only public deltas, full final text and no forced tool execution", async () => {
        const deltas: string[] = [];
        const onDelta = (delta: string) => { deltas.push(delta); };
        reply = () => stream("side_ok", "Public!");
        assert.deepEqual(await ask(lease, { onDelta }), { kind: "done", text: "Public!" });
        assert.deepEqual(deltas, ["Pu", "blic"]);
        const prior = wire.length;
        reply = () => stream("forced", "", true);
        assert.deepEqual(await ask(lease, { onDelta }), { kind: "failed" });
        assert.deepEqual(deltas, ["Pu", "blic"]);
        assert.equal(wire.length, prior + 1);
        assert.deepEqual(h.baseline(), before);
    });

    for (const [name, frames, expected] of httpCases()) {
        await t.test(`HTTP history: ${name}`, async () => {
            const prior = wire.length;
            const question = `Probe ${name}`;
            reply = () => sse(frames);
            side.setDraft(question);
            settle = Promise.withResolvers<void>();
            assert.ok(side.send());
            await settle.promise;
            const turn = side.state.turns.at(-1)!;
            assert.equal(wire.length, prior + 1);

            // Read the next real POST, not just the rendered transcript. A
            // failed pair must disappear as a unit, without an automatic retry.
            const next = await send(`After ${name}`, "Next answer");
            const input = next.body.input;
            const previous = wire[prior].body.input;
            assert.equal(wire.length, prior + 2);
            if (expected === undefined) {
                assert.equal(turn.outcome, "failed");
                if (name === "replaced visible text") assert.equal(turn.answer, "Seen");
                assert.deepEqual(input.slice(0, -1), previous.slice(0, -1));
            } else {
                assert.deepEqual(turn, { question, outcome: "done", answer: expected });
                assert.deepEqual(input.slice(0, -2), previous);
                assert.equal(input.at(-2)?.role, "assistant");
                assert.deepEqual(input.at(-2)?.content, [{ type: "output_text", text: expected, annotations: [] }]);
            }
            assert.deepEqual(h.baseline(), before);
        });
    }

    await t.test("no truncation, retry, raw diagnostics or automatic tool continuation", async () => {
        const question = "full input ".repeat(12000);
        for (const [status, message, kind] of [
            [400, "Your input exceeds the context window of this model", "too-long"],
            [413, "Too large", "too-long"], [429, "rate limit", "failed"], [503, "unavailable", "failed"],
        ] as const) {
            const prior = wire.length;
            reply = () => new Response(JSON.stringify({ error: { message: `${message}: PRIVATE_DIAGNOSTIC` } }), {
                status, headers: { "content-type": "application/json", "x-should-retry": "true" },
            });
            const deltas: string[] = [];
            assert.deepEqual(await ask(lease, { question, onDelta: s => deltas.push(s) }), { kind });
            assert.equal(wire.length, prior + 1);
            assert.ok(JSON.stringify(wire.at(-1)?.body.input.at(-1)).includes(question));
            assert.deepEqual(deltas, []);
        }
        const prior = wire.length;
        reply = () => { throw new Error("PRIVATE_DIAGNOSTIC"); };
        assert.deepEqual(await ask(lease), { kind: "failed" });
        assert.equal(wire.length, prior + 1);
    });

    await t.test("pre-abort, cancellation, release and late callbacks", async () => {
        const prior = wire.length;
        assert.deepEqual(await ask(lease, { signal: AbortSignal.abort() }), { kind: "cancelled" });
        assert.equal(wire.length, prior);
        for (const target of [lease, disposable]) {
            const pending = Promise.withResolvers<Response>();
            const started = Promise.withResolvers<void>();
            const abort = new AbortController();
            const deltas: string[] = [];
            reply = () => { started.resolve(); return pending.promise; };
            const result = ask(target, { signal: abort.signal, onDelta: s => deltas.push(s) });
            await started.promise;
            assert.deepEqual(await ask(target), { kind: "failed" });
            if (target === lease) abort.abort();
            else target.release();
            assert.deepEqual(await result, { kind: "cancelled" });
            pending.resolve(stream("late", "Late answer"));
            await setImmediate();
            assert.deepEqual(deltas, []);
        }
        disposable.release();
        assert.deepEqual(await ask(disposable), { kind: "cancelled" });
        assert.equal(wire.length, prior + 2);
        assert.deepEqual(h.baseline(), before);
    });

    await t.test("route change, auth drift and loss of authority prevent even a single send", async sub => {
        const prior = wire.length;
        const model = h.registry.find("openai", modelId);
        assert.ok(model);
        const changed = sub.mock.method(h.registry, "find", () => ({ ...model, baseUrl: "https://other.invalid/v1" }));
        assert.deepEqual(await ask(lease), { kind: "failed" });
        changed.mock.restore();
        const redirect = sub.mock.method(h.registry, "getApiKeyAndHeaders", async () => ({
            ok: true, apiKey: "sk-synthetic", baseUrl: "https://other.invalid/v1",
        }));
        assert.deepEqual(await ask(lease), { kind: "failed" });
        redirect.mock.restore();
        h.settings.setProjectTrusted(false);
        assert.deepEqual(await ask(lease), { kind: "failed" });
        h.settings.setProjectTrusted(true);
        await h.runtime.removeRuntimeApiKey("openai");
        assert.deepEqual(await ask(lease), { kind: "failed" });
        assert.equal(wire.length, prior);
        assert.deepEqual(h.baseline(), before);
    });

    await t.test("revocation during credential resolution fences the late result", async sub => {
        await h.runtime.setRuntimeApiKey("openai", "sk-rotated");
        const prior = wire.length;
        const started = Promise.withResolvers<void>();
        const delayed = Promise.withResolvers<Awaited<ReturnType<typeof h.registry.getApiKeyAndHeaders>>>();
        sub.mock.method(h.registry, "getApiKeyAndHeaders", () => {
            started.resolve();
            return delayed.promise;
        });
        const result = ask(lease);
        await started.promise;
        h.revoked.abort();
        assert.deepEqual(await result, { kind: "failed" });
        delayed.resolve({ ok: true, apiKey: "sk-rotated" });
        await setImmediate();
        assert.deepEqual(await ask(lease), { kind: "failed" });
        assert.equal(await h.capture(new AbortController().signal), undefined);
        assert.equal(wire.length, prior);
        assert.deepEqual(h.baseline(), before);
    });
});
