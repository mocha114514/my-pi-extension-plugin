import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../binding/fixture.ts";

test("BTW session: reopening keeps the conversation and model; refresh samples the current main chat", async t => {
    const f = await fixture(t);
    const { session, panel, manager } = await f.open();
    const { BtwSession } = await import("../../../mpep/btw/core/session.ts");
    let settled = Promise.withResolvers<void>();
    const chat = new BtwSession(() => {
        if (!chat.state.generating && chat.state.turns.length) settled.resolve();
    });
    t.after(() => chat.dispose());
    const send = async (question: string) => {
        chat.setDraft(question);
        settled = Promise.withResolvers<void>();
        assert.ok(chat.send());
        await settled.promise;
        assert.deepEqual(chat.state.turns.at(-1), { question, answer: "Fixture reply", outcome: "done" });
        return f.calls.at(-1)!;
    };

    await session.prompt("First main question");
    await chat.toggle(panel.capture);
    assert.equal(chat.state.background, "ready");
    assert.equal(f.calls.length, 1);
    await send("First side question");
    chat.setDraft("Unsent draft");
    chat.collapse();

    const next = f.alternative;
    assert.ok(next);
    await session.setModel(next);
    await session.prompt("Later main question");
    assert.doesNotMatch(f.calls.at(-1)!.text, /First side question|Unsent draft/);
    const main = () => structuredClone({
        entries: manager.getEntries(), leaf: manager.getLeafId(), messages: session.messages,
        pending: session.pendingMessageCount, queued: session.agent.hasQueuedMessages(),
    });
    const before = main();

    await chat.toggle(panel.capture);
    assert.equal(chat.state.draft, "Unsent draft");
    assert.equal(f.calls.length, 3);
    const pinned = await send("Follow-up");
    assert.equal(pinned.model, f.model.id);
    assert.match(pinned.text, /First main question.*First side question.*Follow-up/s);
    assert.doesNotMatch(pinned.text, /Later main question|Unsent draft/);

    const confirm = t.mock.fn(() => true);
    assert.equal(await chat.refresh(panel.capture, confirm), "updated");
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(chat.state.turns.length, 0);
    assert.equal(f.calls.length, 4);
    const refreshed = await send("Fresh question");
    assert.equal(refreshed.model, next.id);
    assert.match(refreshed.text, /Later main question.*Fresh question/s);
    assert.doesNotMatch(refreshed.text, /First side question|Follow-up/);
    assert.deepEqual(main(), before);
});

test("BTW session: cancelling after a side delta leaves a concurrent main stream running", async t => {
    const f = await fixture(t);
    const { session, panel, manager } = await f.open();
    await session.prompt("Completed main turn");

    const started = Promise.withResolvers<void>();
    const unsubscribe = session.subscribe(event => {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") started.resolve();
    });
    t.after(unsubscribe);
    f.holdNext("Main answer");
    const main = session.prompt("Concurrent main question");
    await Promise.race([started.promise, main]);
    assert.ok(session.isStreaming);
    const mainCall = f.calls.at(-1)!;
    const before = structuredClone(manager.getEntries());

    // Open while Pi is mid-turn, after a complete exchange is already available.
    const lease = await panel.capture(new AbortController().signal);
    assert.ok(lease);
    t.after(() => lease.release());
    f.holdNext("Side preview");
    const preview = Promise.withResolvers<string>();
    const stop = new AbortController();
    const pending = lease.respond({
        question: "Cancel this question", history: [], signal: stop.signal, onDelta: preview.resolve,
    });
    assert.equal(await Promise.race([preview.promise, pending]), "Side preview");
    const sideCall = f.calls.at(-1)!;
    assert.match(sideCall.text, /Completed main turn/);
    assert.doesNotMatch(sideCall.text, /Main answer/);
    stop.abort();
    assert.equal((await pending).kind, "cancelled");
    assert.equal(sideCall.signal?.aborted, true);
    assert.equal(mainCall.signal?.aborted, false);
    assert.ok(session.isStreaming);
    assert.deepEqual(manager.getEntries(), before);

    mainCall.finish();
    await main;
    const reply = session.messages.at(-1);
    assert.ok(reply?.role === "assistant" && reply.stopReason === "stop");
    assert.deepEqual(reply.content, [{ type: "text", text: "Main answer" }]);
});
