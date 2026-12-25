import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BtwRequest, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { Socket, type Frame } from "../request/offline.ts";
import { endpoint, host, modelId } from "./host.ts";

interface Body {
    type?: string;
    model: string;
    input: unknown[];
    tools: { type: string; name?: string }[];
    tool_choice?: string;
    prompt_cache_key?: string;
    store: boolean;
    stream?: boolean;
}

function start(id: string, delta: string): Frame[] {
    return [
        { type: "response.created", response: { id } },
        {
            type: "response.output_item.added", output_index: 0,
            item: { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] },
        },
        { type: "response.output_text.delta", item_id: `msg_${id}`, output_index: 0, content_index: 0, delta },
    ];
}

function finish(id: string, text: string): Frame[] {
    const item = {
        type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
    };
    return [
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item] } },
    ];
}

function emit(socket: Socket, ...events: Frame[]) {
    for (const event of events) socket.emit("message", JSON.stringify(event), false);
}

async function until(ready: () => boolean) {
    const end = Date.now() + 3000;
    while (!ready()) {
        assert.ok(Date.now() < end, "expected a fixture event");
        await setImmediate();
    }
}

function ask(lease: BtwSnapshot, overrides: Partial<BtwRequest> = {}) {
    return lease.respond({
        question: "Another question", history: [], signal: new AbortController().signal, onDelta() {}, ...overrides,
    });
}

/** Hold the first real Pi request mid-stream. The only transport substitute is
 * the SDK's physical socket; no callbacks feed wire data to the product. */
async function live(t: TestContext) {
    const channels: {
        socket: Socket;
        session: string | null;
        request: string | null;
        names: string[];
        rotated: boolean;
        frames: Body[];
    }[] = [];
    const calls = { http: 0, connects: 0, failHandshake: false, beforeOpen: () => {} };
    const h = await host(t, async () => {
        calls.http++;
        throw new Error("Unexpected HTTP");
    }, {
        holdMain: true,
        connect(url, headers, retries, followRedirects) {
            const main = calls.connects++ === 0;
            assert.equal(url.href, "wss://fixture.invalid/v1/responses");
            assert.equal(followRedirects, false);
            assert.equal(retries, main ? 5 : 0);
            const rotated = headers.get("authorization") === "Bearer sk-rotated";
            assert.ok(rotated || headers.get("authorization") === "Bearer sk-synthetic");
            if (calls.failHandshake) throw new Error("Synthetic handshake failure");
            const frames: Body[] = [];
            const socket = new Socket(body => {
                frames.push(JSON.parse(body));
                return main ? start("main", "Main live") : [];
            });
            channels.push({
                socket, frames, rotated, names: [...headers.keys()].sort(),
                session: headers.get("session-id"), request: headers.get("x-client-request-id"),
            });
            calls.beforeOpen();
            return socket;
        },
    });
    assert.deepEqual(h.deltas, ["Main live"]);
    const sample = h.open();
    assert.ok(sample.ok && sample.snapshot.transport === "websocket");
    const main = channels[0];
    assert.equal(main.frames.length, 1);
    assert.equal(main.frames[0].type, "response.create");
    const { BtwSession } = await import("../../../mpep/btw/core/session.ts");
    const auth = t.mock.method(h.registry, "getApiKeyAndHeaders");
    const side = new BtwSession();
    t.after(() => side.dispose());
    await side.toggle(h.capture);
    assert.equal(side.state.background, "ready");
    assert.equal(await side.refresh(h.capture, () => true), "updated");
    assert.equal(auth.mock.callCount(), 0);
    assert.equal(calls.connects, 1);
    const send = async (question: string) => {
        const next = channels.length;
        side.setDraft(question);
        assert.ok(side.send());
        assert.equal(side.send(), false);
        await until(() => !!channels[next]?.frames.length || !side.state.generating);
        const row = channels[next];
        assert.ok(row && row.frames.length === 1, "missing or repeated side create");
        assert.notEqual(row.socket, main.socket);
        return row;
    };
    const settled = async () => {
        await until(() => !side.state.generating);
        return side.state.turns.at(-1);
    };
    const completeMain = async () => {
        emit(main.socket, ...finish("main", "Main live!"));
        await h.main;
        const message = h.session.messages.at(-1);
        assert.ok(message?.role === "assistant" && message.stopReason === "stop");
        assert.deepEqual(h.deltas, ["Main live"]);
        assert.equal(main.frames.length, 1);
        assert.equal(calls.http, 0);
    };
    return { h, channels, calls, main, side, send, settled, completeMain };
}

test("BTW WS: simultaneous Pi and side streams, stable side identity and a fresh socket per question", async t => {
    const { h, main, channels, calls, side, send, settled, completeMain } = await live(t);
    const before = h.baseline();
    const first = await send("Side one?");
    emit(first.socket, ...start("side_one", "First"));
    await until(() => !!side.state.generating?.answer);
    assert.equal(side.state.generating?.answer, "First");
    assert.deepEqual(h.deltas, ["Main live"]);
    assert.equal(main.socket.readyState, 1);
    side.collapse();
    assert.equal(first.socket.readyState, 1);
    await side.toggle(h.capture);
    assert.equal(await side.refresh(h.capture, () => false), "declined");
    assert.equal(calls.connects, 2);
    emit(first.socket, ...finish("side_one", "First reply!"));
    assert.deepEqual(await settled(), { question: "Side one?", answer: "First reply!", outcome: "done" });
    assert.equal(first.socket.readyState, 3);

    await h.runtime.setRuntimeApiKey("openai", "sk-rotated");
    const second = await send("Side two?");
    assert.notEqual(first.socket, second.socket);
    assert.equal(first.rotated, false);
    assert.equal(second.rotated, true);
    emit(first.socket, ...start("late", "WRONG_STREAM"));
    emit(second.socket, ...start("side_two", "Second"), ...finish("side_two", "Second reply!"));
    assert.deepEqual(await settled(), { question: "Side two?", answer: "Second reply!", outcome: "done" });
    const original = main.frames[0];
    const ordinary = original.tools.filter(tool => tool.type === "function");
    assert.ok(ordinary.length && original.tools.some(tool => tool.type === "web_search"));
    assert.ok(original.tools.some(tool => tool.type === "image_generation"));
    assert.equal(original.prompt_cache_key, before.session);
    assert.equal(first.session, second.session);
    assert.notEqual(first.request, second.request);
    for (const row of [first, second]) {
        assert.equal(row.frames.length, 1);
        assert.equal(row.socket.readyState, 3);
        assert.ok(row.session && row.session !== before.session && row.session !== main.session);
        assert.ok(row.request && row.request !== main.request);
        assert.deepEqual(row.names, ["accept", "authorization", "session-id", "x-client-request-id"]);
        const body = row.frames[0];
        assert.equal(body.type, "response.create");
        assert.equal(body.model, modelId);
        assert.equal(body.store, false);
        assert.equal(body.tool_choice, "none");
        assert.deepEqual(body.tools, ordinary);
        assert.equal(body.prompt_cache_key, row.rotated ? row.session : original.prompt_cache_key);
        assert.notEqual(row.request, before.session);
        const { prompt_cache_key, ...other } = body;
        assert.ok(!JSON.stringify(other).includes(before.session));
        assert.ok(!("stream" in body) && !("background" in body) && !("previous_response_id" in body));
        assert.deepEqual(body.input.slice(0, original.input.length), original.input);
        assert.match(JSON.stringify(body.input), /Synthetic tip only/);
        assert.doesNotMatch(JSON.stringify(body), /Main live|WRONG_STREAM|sk-synthetic|sk-rotated/);
    }
    const prefix = first.frames[0].input;
    const follow = second.frames[0].input;
    assert.equal(prefix.length, original.input.length + 1);
    assert.deepEqual(follow.slice(0, prefix.length), prefix);
    assert.equal(follow.length, prefix.length + 2);
    assert.match(JSON.stringify(follow.at(-2)), /First reply!/);
    assert.match(JSON.stringify(follow.at(-1)), /Side two/);
    assert.equal(channels.length, 3);
    assert.deepEqual(h.baseline(), before);
    t.diagnostic(`${h.count} plugins, ${ordinary.length} ordered functions, ${original.input.length} main prefix items, ${prefix.length} reused on follow-up`);
    await completeMain();
    assert.doesNotMatch(h.baseline().branch, /Side one|First reply|Side two|Second reply/);
});

test("BTW WS: cancellation, refresh, release and failed replies leave the main stream untouched", async t => {
    const { h, main, calls, channels, side, send, settled, completeMain } = await live(t);
    const before = h.baseline();
    const cancelled = await send("Cancelled question");
    emit(cancelled.socket, ...start("cancel", "Partial"));
    await until(() => !!side.state.generating?.answer);
    side.escape();
    assert.equal((await settled())?.outcome, "cancelled");
    assert.equal(cancelled.socket.readyState, 3);
    const interrupted = await send("Lost question");
    emit(interrupted.socket, ...start("lost", "Accepted"));
    await until(() => !!side.state.generating?.answer);
    interrupted.socket.terminate();
    assert.deepEqual(await settled(), { question: "Lost question", answer: "Accepted", outcome: "failed" });
    assert.equal(calls.connects, 3);
    assert.equal(calls.http, 0);
    assert.equal(main.socket.readyState, 1);

    const forced = await send("Forced tool");
    const item = { type: "function_call", id: "fc_bad", call_id: "bad", name: "local_fixture", arguments: "{}" };
    emit(forced.socket, { type: "response.created", response: { id: "forced" } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id: "forced", status: "completed", output: [item] } });
    assert.equal((await settled())?.outcome, "failed");
    assert.equal(forced.socket.readyState, 3);
    assert.equal(h.baseline().executions, 0);

    const clean = await send("Clean question");
    assert.equal(clean.session, cancelled.session);
    assert.doesNotMatch(JSON.stringify(clean.frames), /Cancelled question|Lost question|Forced tool|Partial|Accepted|fc_bad/);
    emit(clean.socket, ...start("clean", "Clean"));
    await until(() => !!side.state.generating?.answer);
    assert.equal(await side.refresh(h.capture, () => true), "updated");
    assert.equal(clean.socket.readyState, 3);
    assert.equal(side.state.turns.length, 0);
    assert.equal(calls.connects, 5);
    const fresh = await send("Fresh generation");
    assert.notEqual(fresh.session, clean.session);
    emit(clean.socket, ...finish("clean", "Late stale result"));
    emit(fresh.socket, ...start("fresh", "Fresh"));
    await until(() => !!side.state.generating?.answer);
    assert.deepEqual(side.state.generating, { question: "Fresh generation", answer: "Fresh" });
    side.dispose();
    assert.equal(fresh.socket.readyState, 3);
    assert.equal(calls.connects, 6);
    assert.ok(channels.every(row => row.frames.length === 1));
    assert.deepEqual(h.baseline(), before);
    await completeMain();
});

test("BTW WS: aborting the live main turn cannot abort or replace an independent answer", async t => {
    const { h, main, calls, send, side, settled } = await live(t);
    const row = await send("Still mine?");
    emit(row.socket, ...start("independent", "Yes"));
    await until(() => !!side.state.generating?.answer);
    await h.session.abort();
    await h.main;
    assert.equal(main.socket.readyState, 3);
    assert.equal(row.socket.readyState, 1);
    emit(row.socket, ...finish("independent", "Yes, still here."));
    assert.deepEqual(await settled(), { question: "Still mine?", answer: "Yes, still here.", outcome: "done" });
    assert.equal(row.socket.readyState, 3);
    assert.equal(calls.connects, 2);
    assert.equal(calls.http, 0);
    assert.doesNotMatch(h.baseline().branch, /Still mine|Yes, still here/);
});

test("BTW WS: failed handshake, revoked authority and altered creates cannot send or fall back", async t => {
    const { h, main, calls, channels, completeMain } = await live(t);
    const before = h.baseline();
    const lease = await h.capture(new AbortController().signal);
    assert.ok(lease);
    t.after(() => lease.release());
    calls.failHandshake = true;
    assert.deepEqual(await ask(lease), { kind: "failed" });
    assert.equal(calls.connects, 2);
    assert.equal(channels.length, 1);
    assert.equal(calls.http, 0);
    calls.failHandshake = false;

    const noWrite = async () => {
        const count = channels.length;
        const attempts = calls.connects;
        assert.deepEqual(await ask(lease, { signal: AbortSignal.timeout(3000) }), { kind: "failed" });
        assert.equal(calls.connects, attempts + 1);
        assert.equal(channels.length, count + 1);
        assert.equal(channels[count].socket.readyState, 3);
        assert.equal(channels[count].frames.length, 0, "a rejected create reached the physical socket");
        assert.equal(calls.http, 0);
    };
    calls.beforeOpen = () => h.settings.setProjectTrusted(false);
    await noWrite();
    h.settings.setProjectTrusted(true);
    calls.beforeOpen = () => {};

    // Change only the adapter's decode of a previously approved Pi POST.
    // A post-send observer would fail every zero-frame assertion here.
    const parse = Request.prototype.json;
    for (const change of [
        (body: Body) => { body.tool_choice = "auto"; },
        (body: Body) => { body.prompt_cache_key = "unverified"; },
        (body: Body) => { body.tools.reverse(); },
        (body: Body) => { body.tools.push({ type: "web_search" }); },
        (body: Body) => { body.input = main.frames[0].input; },
        (body: Body) => { Object.assign(body, { previous_response_id: "main" }); },
    ]) {
        let changed = 0;
        const mock = t.mock.method(Request.prototype, "json", async function (this: Request) {
            const body = await parse.call(this) as Body;
            change(body);
            changed++;
            return body;
        });
        await noWrite();
        mock.mock.restore();
        assert.equal(changed, 1);
    }

    // A modification between the gate and SDK serialization must not mutate
    // the previously approved nested tool definition.
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const send = ResponsesWS.prototype.send;
    let frozen = false;
    const mutation = t.mock.method(ResponsesWS.prototype, "send", function (
        this: InstanceType<typeof ResponsesWS>, event: Parameters<typeof send>[0],
    ) {
        const body = event as unknown as Body;
        frozen = Object.isFrozen(body) && Object.isFrozen(body.tools) && Object.isFrozen(body.tools[0]);
        Object.assign(body.tools[0], { type: "image_generation" });
        return send.call(this, event);
    });
    await noWrite();
    mutation.mock.restore();
    assert.ok(frozen);

    // Simulate a successful SDK return with a complete but unsolicited reply.
    const skipped = t.mock.method(ResponsesWS.prototype, "send", () => {
        emit(channels.at(-1)!.socket, ...start("unwritten", "Bad"), ...finish("unwritten", "Bad"));
    });
    await noWrite();
    skipped.mock.restore();
    assert.deepEqual(h.baseline(), before);
    await completeMain();
});

test("BTW WS: no unconfirmed reply, foreign item, second response or mismatched completion", async t => {
    const { h, main, calls, channels, side, send, settled, completeMain } = await live(t);
    const before = h.baseline();
    const [created, added, delta] = start("owned", "FOREIGN");
    const [done, completed] = finish("owned", "FOREIGN");
    const [foreignDone, foreignCompleted] = finish("other", "FOREIGN");
    for (const events of [
        [added, delta],
        [created, { ...created, response: { id: "other" } }, added, delta],
        [created, added, { ...delta, item_id: "msg_other" }],
        [created, added, { ...delta, response_id: "other" }],
        [created, added, foreignDone],
        [created, done, foreignCompleted],
        [created, foreignDone, completed],
    ]) {
        const row = await send("Rejected question");
        emit(row.socket, ...events);
        assert.deepEqual(await settled(), { question: "Rejected question", answer: "", outcome: "failed" });
        assert.equal(row.socket.readyState, 3);
        assert.equal(row.frames.length, 1);
    }
    const dropped = await send("Unconfirmed question");
    dropped.socket.terminate();
    assert.equal((await settled())?.outcome, "failed");
    assert.equal(calls.connects, 1 + side.state.turns.length);
    assert.equal(calls.http, 0);
    const last = await send("Revoke here");
    assert.doesNotMatch(JSON.stringify(last.frames), /Rejected question|Unconfirmed question|FOREIGN/);
    emit(last.socket, ...start("revoked", "Public"));
    await until(() => !!side.state.generating?.answer);
    h.revoked.abort();
    assert.equal((await settled())?.outcome, "failed");
    assert.equal(last.socket.readyState, 3);
    assert.equal(main.socket.readyState, 1);
    assert.ok(channels.every(row => row.frames.length === 1));
    assert.deepEqual(h.baseline(), before);
    await completeMain();
});

test("BTW WS: a proven main HTTP fallback selects direct side HTTP despite enabled WS", async t => {
    let handshakes = 0;
    const frames: Body[] = [];
    const posts: { body: Body; session: string | null; request: string | null }[] = [];
    const h = await host(t, async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.url, endpoint + "/responses");
        assert.equal(request.method, "POST");
        const body = await request.json() as Body;
        posts.push({
            body, session: request.headers.get("session-id"), request: request.headers.get("x-client-request-id"),
        });
        const id = posts.length === 1 ? "main_http" : "side_http";
        const events = [...start(id, id), ...finish(id, id)];
        return new Response(events.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    }, {
        holdMain: false,
        connect() {
            if (++handshakes === 1) throw new Error("Synthetic handshake failure before the main create");
            return new Socket(body => {
                frames.push(JSON.parse(body));
                const id = frames.length === 1 ? "main_ws" : "side_ws";
                return [...start(id, id), ...finish(id, id)];
            });
        },
    });
    assert.equal(handshakes, 1);
    assert.equal(posts.length, 1);
    const sample = h.open();
    assert.ok(sample.ok && sample.snapshot.transport === "http" && sample.snapshot.hasPublicTail);
    const before = h.baseline();
    const { BtwSession } = await import("../../../mpep/btw/core/session.ts");
    const chat = new BtwSession();
    t.after(() => chat.dispose());
    await chat.toggle(h.capture);
    const question = async (text: string, answer: string) => {
        chat.setDraft(text);
        assert.ok(chat.send());
        await until(() => !chat.state.generating);
        assert.deepEqual(chat.state.turns.at(-1), { question: text, answer, outcome: "done" });
    };
    await question("HTTP first", "side_http");
    assert.equal(handshakes, 1, "the side request must not try WS first");
    assert.equal(posts.length, 2);
    const [main, side] = posts;
    assert.ok(side.session && side.session !== before.session && side.session !== main.session);
    assert.ok(side.request && side.request !== main.request);
    assert.equal(side.body.stream, true);
    assert.equal(side.body.type, undefined);
    assert.equal(side.body.tool_choice, "none");
    assert.deepEqual(side.body.tools, main.body.tools.filter(tool => tool.type === "function"));
    assert.match(JSON.stringify(side.body.input.at(-2)), /main_http/);
    assert.deepEqual(h.baseline(), before);

    // A later successful primary WS request cannot silently move an open
    // conversation. Only an accepted refresh changes its transport and ID.
    await h.session.prompt("Switch primary transport");
    const next = h.open();
    assert.ok(next.ok && next.snapshot.transport === "websocket");
    assert.equal(await chat.refresh(h.capture, () => false), "declined");
    await question("HTTP remains", "side_http");
    assert.equal(posts.length, 3);
    assert.equal(posts[2].session, side.session);
    assert.equal(await chat.refresh(h.capture, () => true), "updated");
    assert.equal(handshakes, 2);
    assert.equal(frames.length, 1);
    await question("WS after refresh", "side_ws");
    assert.equal(handshakes, 3);
    assert.equal(frames.length, 2);
    assert.equal(posts.length, 3);
    assert.equal(side.body.prompt_cache_key, before.session);
    assert.equal(frames[0].prompt_cache_key, before.session);
    assert.equal(frames[1].prompt_cache_key, frames[0].prompt_cache_key);
    assert.match(JSON.stringify(frames[1].input.at(-2)), /main_ws/);
    assert.doesNotMatch(JSON.stringify(frames[1].input), /HTTP first|HTTP remains|side_http/);
});
