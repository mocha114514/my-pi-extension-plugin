import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import type { Frame } from "../request/offline.ts";
import { answer, fixture } from "./fixture.ts";

const capture = (read: BtwCapture) => read(new AbortController().signal);

async function open(t: TestContext, read: BtwCapture) {
    const lease = await capture(read);
    assert.ok(lease, "the actual Pi request was not available");
    t.after(() => lease.release());
    return lease;
}

async function ask(lease: BtwSnapshot, expected: "done" | "failed" = "done") {
    const result = await lease.respond({ question: "Side question", history: [], signal: new AbortController().signal, onDelta() {} });
    assert.deepEqual(result, expected === "done" ? { kind: "done", text: "Side final" } : { kind: "failed" });
}

function published(session: AgentSession, text: string) {
    const event = Promise.withResolvers<string>();
    const off = session.subscribe(update => {
        if (update.type !== "message_update" || update.message.role !== "assistant" ||
            update.assistantMessageEvent.type !== "text_delta" || update.assistantMessageEvent.delta !== text) return;
        off();
        event.resolve(update.message.stopReason);
    });
    return event.promise;
}

for (const ws of [false, true]) {
    for (const phase of [undefined, "commentary", "final_answer"] as const) {
        const via = ws ? "ws" : "http";
        test(`BTW binding: ${via} ${phase ?? "no phase"} freezes only the text published at each capture`, async t => {
            const f = await fixture(t, ws);
            const { session, panel, manager } = await f.open();
            const first = "Visible prefix";
            const more = " and more";
            const final = first + more + " at completion";
            const { start } = answer("stream", first, false, phase);
            let write: (frames: Frame[]) => void;
            let finish: (frames: Frame[]) => void;
            f.server.reply = () => ({
                frames: start,
                hold(close, push) { finish = close; write = push; },
            });

            const visible = published(session, first);
            const main = session.prompt("Main only");
            try {
                const reason = phase === "final_answer" ? "stop" : "pending";
                assert.equal(await Promise.race([main, visible]), reason);
                const original = await open(t, panel.capture);
                const next = published(session, more);
                write!([{ ...start[2], delta: more }]);
                assert.equal(await Promise.race([main, next]), reason);
                const refreshed = await open(t, panel.capture);
                assert.equal(f.wire.length, 1);

                // Send after the partial has advanced. Neither lease may consult it again.
                const prefix = f.wire[0].body.input;
                async function checkTail(lease: BtwSnapshot, text: string) {
                    await ask(lease);
                    const { body } = f.wire.at(-1)!;
                    assert.deepEqual(body.input.slice(0, prefix.length), prefix);
                    assert.equal(body.input.length, prefix.length + 2);
                    assert.deepEqual((body.input.at(-2) as { content: unknown }).content,
                        [{ type: "output_text", text, annotations: [] }]);
                    assert.doesNotMatch(JSON.stringify(body), /Side final|msg_stream/);
                }
                await checkTail(original, first);
                assert.ok(session.isStreaming);
                finish!(answer("stream", final, false, phase).end);
                await main;
                await checkTail(refreshed, first + more);
                await checkTail(await open(t, panel.capture), final);
                assert.equal(f.wire.length, 4);
                assert.ok(f.wire.every(row => row.via === via));
                assert.doesNotMatch(JSON.stringify(manager.getBranch()), /Side question|Side final/);
            } finally {
                if (session.isStreaming) await session.abort();
                await main;
            }
        });
    }

    test(`BTW binding: full Pi ${ws ? "WS" : "HTTP"} tool, published text, rebind and committed final`, async t => {
        const f = await fixture(t, ws);
        const { panel, session, manager, bind } = await f.open();
        assert.equal(await capture(panel.capture), undefined);
        const tool = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        panel.tool = () => { tool.resolve(); return resume.promise; };
        let finish: (rest: Frame[]) => void;
        const reply = answer("live", "Visible fragment and finish");
        const visible = published(session, "Visible fragment");
        f.server.reply = () => {
            if (!panel.tools) return { frames: answer("issuer", "Checking now", true).all };
            const partial = answer("live", "Visible fragment");
            return { frames: partial.start, hold: done => { finish = done; } };
        };
        const main = session.prompt("Main request");
        await Promise.race([main, tool.promise]);
        assert.equal(panel.tools, 1);
        const duringTool = await open(t, panel.capture);
        assert.equal(f.wire.length, 1);
        await ask(duringTool);
        const issuer = JSON.stringify(f.wire.at(-1)!.body.input);
        assert.equal(issuer.split("Checking now").length, 2);
        assert.doesNotMatch(issuer, /call_fixture|Tool receipt|PRIVATE_DETAIL/);
        resume.resolve();
        await Promise.race([main, visible]);
        assert.equal(f.wire.length, 3);
        const original = panel.capture;
        const half = await open(t, original);
        await bind(session);
        assert.equal(panel.binds, 2);
        assert.equal(panel.capture, original);
        assert.equal(panel.resets, 0);
        const rebound = await open(t, panel.capture);
        assert.equal(f.wire.length, 3);
        await ask(rebound);
        const live = f.wire.at(-1)!;
        const prefix = f.wire[2].body;
        assert.deepEqual(live.body.input.slice(0, prefix.input.length), prefix.input);
        assert.deepEqual(live.body.tools, prefix.tools?.filter(tool => tool.type === "function"));
        assert.ok(prefix.tools?.some(tool => tool.type === "web_search"));
        assert.match(JSON.stringify(live.body.input), /Synthetic tip only/);
        assert.match(JSON.stringify(live.body.input), /Tool receipt/);
        assert.match(JSON.stringify(live.body.input.at(-2)), /Visible fragment/);
        assert.doesNotMatch(JSON.stringify(live.body), /and finish|PRIVATE_DETAIL|previous_response_id/);
        finish!(reply.end);
        await main;
        const idle = await open(t, panel.capture);
        const branch = JSON.stringify(manager.getBranch());
        await ask(idle);
        const final = JSON.stringify(f.wire.at(-1)!.body.input);
        assert.equal(final.split("Visible fragment").length, 2);
        assert.match(final, /Visible fragment and finish/);
        await ask(half);
        assert.deepEqual(f.wire.at(-1)!.body.input, live.body.input);
        assert.equal(JSON.stringify(manager.getBranch()), branch);
        assert.equal(f.wire.length, 6);
        assert.ok(f.wire.every(row => row.via === (ws ? "ws" : "http")));
        assert.ok(f.wire.every(row => ws ? row.body.type === "response.create" : row.body.stream === true));
        t.diagnostic(`${f.count} configured plugins, ${prefix.input.length} input items, ${live.body.tools?.length} functions`);
    });
}

test("BTW binding: an early stop cannot authorize a delta for a different output item", async t => {
    const f = await fixture(t);
    const { panel, session } = await f.open();
    const [created, added, delta] = answer("mismatch", "Unverified", false, "final_answer").start;
    // Pi routes by output_index alone; the item ID must still match the witnessed slot.
    f.server.reply = () => ({
        frames: [created, added, { ...delta, item_id: "msg_other" }],
        hold() {},
    });
    const visible = published(session, "Unverified");
    const main = session.prompt("Wrong item");
    try {
        assert.equal(await Promise.race([main, visible]), "stop");
        assert.equal(await capture(panel.capture), undefined);
        assert.equal(f.wire.length, 1);
    } finally {
        await session.abort();
        await main;
    }
});

test("BTW binding: only published text survives a burst with reasoning and an unfinished tool", async t => {
    const f = await fixture(t, true);
    const { panel, session } = await f.open();
    const pending = Promise.withResolvers<void>();
    const off = session.subscribe(event => {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") pending.resolve();
    });
    t.after(off);
    const [created, added, delta] = answer("burst", "Public ", false, "final_answer").start;
    const hidden = {
        type: "reasoning", id: "rs_hidden", summary: [{ type: "summary_text", text: "PRIVATE_SUMMARY" }],
        encrypted_content: "PRIVATE_ENCRYPTED",
    };
    const call = { type: "function_call", name: "fixture_tool", call_id: "unfinished", id: "fc_partial", arguments: "" };
    f.server.reply = () => ({ frames: [
        created,
        { type: "response.output_item.added", item: hidden, output_index: 0 },
        { type: "response.output_item.done", item: hidden, output_index: 0 },
        { ...added, output_index: 1 },
        { ...delta, output_index: 1, delta: " " },
        { ...delta, output_index: 1 },
        { ...delta, output_index: 1, delta: "only" },
        { type: "response.output_item.added", item: call, output_index: 2 },
        { type: "response.function_call_arguments.delta", item_id: call.id, output_index: 2, delta: '{"draft":"PRIVATE_ARGUMENT' },
    ] });
    const main = session.prompt("Burst");
    await Promise.race([main, pending.promise]);
    const lease = await open(t, panel.capture);
    await ask(lease);
    const input = JSON.stringify(f.wire.at(-1)!.body.input);
    assert.equal(input.split("Public only").length, 2);
    assert.doesNotMatch(input, /PRIVATE_|fc_partial|unfinished/);
    assert.equal(panel.tools, 0);
    await session.abort();
    await main;
    assert.equal(await capture(panel.capture), undefined);
});

test("BTW binding: same-name runners share a runtime, never a request, live text or cancellation", async t => {
    const f = await fixture(t, true);
    const a = await f.open();
    const b = await f.open();
    assert.equal(a.manager.getSessionId(), b.manager.getSessionId());
    const liveA = published(a.session, "A public");
    const liveB = published(b.session, "B public");
    let finishB: (rest: Frame[]) => void;
    f.server.reply = body => {
        const first = JSON.stringify(body.input).includes("Question A");
        const partial = first ? answer("equal_id", "A public", false, "final_answer") : answer("equal_id", "B public");
        return { frames: partial.start, hold: done => { if (!first) finishB = done; } };
    };
    const runA = a.session.prompt("Question A");
    const runB = b.session.prompt("Question B");
    await Promise.all([Promise.race([runA, liveA]), Promise.race([runB, liveB])]);
    const sideA = await open(t, a.panel.capture);
    const sideB = await open(t, b.panel.capture);
    await a.session.abort();
    await runA;
    assert.equal(await capture(a.panel.capture), undefined);
    await ask(sideA);
    const inputA = JSON.stringify(f.wire.at(-1)!.body.input);
    assert.match(inputA, /Question A.*A public/);
    assert.doesNotMatch(inputA, /Question B|B public/);
    a.dispose();
    assert.equal(a.panel.disposed, 1);
    assert.equal(b.panel.disposed, 0);
    await ask(sideA, "failed");
    await ask(sideB);
    const inputB = JSON.stringify(f.wire.at(-1)!.body.input);
    assert.match(inputB, /Question B.*B public/);
    assert.doesNotMatch(inputB, /Question A|A public/);
    finishB!(answer("equal_id", "B public").end);
    await runB;
    await open(t, b.panel.capture);
    assert.equal(f.wire.length, 4);
});

test("BTW binding: main edits and compaction keep a lease; committed tree, reload and session change revoke it", async t => {
    const f = await fixture(t, false, false);
    const { session, panel, owner, manager } = await f.open();
    const anchor = manager.appendCustomEntry("anchor", {});
    await session.prompt("Initial prompt");
    const old = panel.capture;
    const lease = await open(t, old);
    await session.prompt("Later prompt");
    await session.compact();
    assert.ok(manager.getBranch().some(entry => entry.type === "compaction"));
    assert.equal(await capture(old), undefined);
    panel.cancelTree = true;
    assert.ok((await session.navigateTree(anchor)).cancelled);
    assert.equal(panel.resets, 0);
    await ask(lease);
    const input = JSON.stringify(f.wire.at(-1)!.body.input);
    assert.match(input, /Initial prompt/);
    assert.doesNotMatch(input, /Later prompt/);
    panel.cancelTree = false;
    assert.equal((await session.navigateTree(anchor)).cancelled, false);
    assert.equal(panel.resets, 1);
    await ask(lease, "failed");
    await session.prompt("New branch");
    assert.equal(await capture(old), undefined);
    const next = await open(t, panel.capture);
    await session.reload();
    assert.equal(panel.disposed, 1);
    await ask(next, "failed");
    assert.equal(await capture(panel.capture), undefined);
    await session.prompt("Reloaded");
    const reloaded = await open(t, panel.capture);
    assert.equal((await owner.newSession()).cancelled, false);
    assert.equal(panel.disposed, 2);
    await ask(reloaded, "failed");
    assert.equal(await capture(panel.capture), undefined);
    await owner.session.prompt("Replacement");
    await open(t, panel.capture);
});

test("BTW binding: disabled, failed observation, recovery, loss of trust and explicit disable", async t => {
    const f = await fixture(t, false, false);
    const disabled = await f.open(false);
    assert.equal(Reflect.get(f.runtime, "prepareRequest"), f.original);
    disabled.dispose();
    const { session, panel, settings } = await f.open();
    const { ResponsesSnapshots } = await import("../../../mpep/btw/request/snapshot.ts");
    const fault = t.mock.method(ResponsesSnapshots.prototype, "observePost", () => { throw new Error("Synthetic fault"); });
    await session.prompt("Do not interrupt me");
    assert.equal(fault.mock.callCount(), 1);
    fault.mock.restore();
    const message = session.messages.at(-1);
    assert.ok(message?.role === "assistant" && message.stopReason === "stop");
    assert.equal(f.wire.length, 1);
    assert.equal(await capture(panel.capture), undefined);
    await session.prompt("Recover");
    const lease = await open(t, panel.capture);
    settings.setProjectTrusted(false);
    await ask(lease, "failed");
    settings.setProjectTrusted(true);
    await ask(lease, "failed");
    assert.equal(f.wire.length, 2);
    await session.prompt("Trusted again");
    const renewed = await open(t, panel.capture);
    panel.disable();
    panel.disable();
    assert.equal(panel.disposed, 1);
    assert.equal(Reflect.get(f.runtime, "prepareRequest"), f.original);
    await ask(renewed, "failed");
    assert.equal(f.wire.length, 3);
});
