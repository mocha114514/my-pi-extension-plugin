import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { BtwCapture, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { fixture } from "./fixture.ts";

const capture = (read: BtwCapture) => read(new AbortController().signal);

async function open(t: TestContext, read: BtwCapture) {
    const lease = await capture(read);
    assert.ok(lease, "an authorized branch should open locally");
    t.after(() => lease.release());
    return lease;
}

async function ask(lease: BtwSnapshot) {
    const result = await lease.respond({
        question: "Side question", history: [], signal: new AbortController().signal, onDelta() {},
    });
    return result.kind;
}

test("BTW binding: same-ID runners read their own restored branches and retire independently", async t => {
    const f = await fixture(t);
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const a = await f.open();
    const b = await f.open();
    assert.equal(a.manager.getSessionId(), b.manager.getSessionId());
    assert.equal(await capture(a.panel.capture), undefined);

    // Neither runner has made a request. Pi's branch alone supplies the background.
    for (const [index, { manager }] of [a, b].entries()) {
        manager.appendMessage({ role: "user", content: `Question ${index}`, timestamp: 1 });
        manager.appendMessage({
            ...fauxAssistantMessage(`Answer ${index}`, { timestamp: 2 }),
            api: f.model.api, provider: f.model.provider, model: f.model.id,
        });
    }
    const first = await open(t, a.panel.capture);
    const second = await open(t, b.panel.capture);
    assert.equal(f.calls.length, 0);
    assert.equal(await ask(first), "done");
    assert.match(f.calls[0].text, /Question 0.*Answer 0/s);
    assert.doesNotMatch(f.calls[0].text, /Question 1|Answer 1/);

    a.dispose();
    assert.equal(a.panel.disposed, 1);
    assert.equal(b.panel.disposed, 0);
    assert.notEqual(await ask(first), "done");
    assert.equal(await ask(second), "done");
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1].text, /Question 1.*Answer 1/s);
    assert.doesNotMatch(f.calls[1].text, /Question 0|Answer 0/);
});

test("BTW binding: rebind, compaction and veto preserve a lease; committed navigation revokes it", async t => {
    const f = await fixture(t);
    const { session, panel, manager, bind } = await f.open();
    const anchor = manager.appendCustomEntry("anchor", {});
    await session.prompt("Initial prompt");
    const original = panel.capture;
    const lease = await open(t, original);
    await bind(session);
    assert.equal(panel.binds, 2);
    assert.equal(panel.resets, 0);

    await session.prompt("Later prompt");
    await session.compact();
    assert.ok(manager.getBranch().some(entry => entry.type === "compaction"));
    await session.prompt("After compaction");
    const compacted = await open(t, panel.capture);
    assert.equal(await ask(compacted), "done");
    assert.match(f.calls.at(-1)!.text, /After compaction/);
    assert.doesNotMatch(f.calls.at(-1)!.text, /Initial prompt/);

    panel.cancelTree = true;
    assert.ok((await session.navigateTree(anchor)).cancelled);
    assert.equal(panel.resets, 0);
    assert.equal(await ask(lease), "done");
    assert.match(f.calls.at(-1)!.text, /Initial prompt/);
    assert.doesNotMatch(f.calls.at(-1)!.text, /Later prompt/);

    panel.cancelTree = false;
    assert.equal((await session.navigateTree(anchor)).cancelled, false);
    assert.equal(panel.resets, 1);
    await session.prompt("New branch");
    const before = f.calls.length;
    assert.equal(await capture(original), undefined);
    assert.notEqual(await ask(lease), "done");
    assert.notEqual(await ask(compacted), "done");
    assert.equal(f.calls.length, before);
    const next = await open(t, panel.capture);
    assert.equal(await ask(next), "done");
    assert.match(f.calls.at(-1)!.text, /New branch/);
    assert.doesNotMatch(f.calls.at(-1)!.text, /Initial prompt|Later prompt|After compaction/);
});

test("BTW binding: reload can reopen existing history, but a replacement starts empty", async t => {
    const f = await fixture(t);
    const { session, owner, panel } = await f.open();
    await session.prompt("Before reload");
    const old = await open(t, panel.capture);
    await session.reload();
    assert.equal(panel.disposed, 1);
    assert.notEqual(await ask(old), "done");
    const restored = await open(t, panel.capture);
    assert.equal(await ask(restored), "done");
    assert.match(f.calls.at(-1)!.text, /Before reload/);

    assert.equal((await owner.newSession()).cancelled, false);
    assert.equal(panel.disposed, 2);
    assert.notEqual(await ask(restored), "done");
    assert.equal(await capture(panel.capture), undefined);
    assert.equal(f.calls.length, 2);
    await owner.session.prompt("Replacement");
    const replacement = await open(t, panel.capture);
    assert.equal(await ask(replacement), "done");
    assert.match(f.calls.at(-1)!.text, /Replacement/);
    assert.doesNotMatch(f.calls.at(-1)!.text, /Before reload/);
});

test("BTW binding: restoring trust needs a fresh lease, not another main turn", async t => {
    const f = await fixture(t);
    const { session, panel, settings, bind } = await f.open();
    await session.prompt("Trusted conversation");
    const original = panel.capture;
    assert.equal(await original(AbortSignal.abort()), undefined);
    const lease = await open(t, original);

    settings.setProjectTrusted(false);
    assert.notEqual(await ask(lease), "done");
    assert.equal(await capture(panel.capture), undefined);
    settings.setProjectTrusted(true);
    assert.equal(await capture(original), undefined);
    assert.notEqual(await ask(lease), "done");
    const renewed = await open(t, panel.capture);
    assert.equal(f.calls.length, 1);
    assert.equal(await ask(renewed), "done");

    panel.disable();
    panel.disable();
    await bind(session);
    assert.equal(panel.disposed, 1);
    assert.equal(await capture(panel.capture), undefined);
    assert.notEqual(await ask(renewed), "done");
    assert.equal(f.calls.length, 2);
    await session.prompt("Main still works");
    assert.equal(session.messages.at(-1)?.role, "assistant");
});
