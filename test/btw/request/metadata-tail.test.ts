import assert from "node:assert/strict";
import test from "node:test";
import { answer, fixture } from "../binding/fixture.ts";
import type { Frame } from "./offline.ts";

const question = "Original main question";
const title = "Synthetic session title";

for (const change of ["unchanged", "name", "level", "mixed tail"] as const) {
    test(`BTW metadata: capture the committed answer after ${change}`, async t => {
        const f = await fixture(t, false, false);
        const { session, manager, panel } = await f.open();
        await session.prompt(question);
        const original = manager.getLeafEntry();
        assert.ok(original?.type === "message" && original.message.role === "assistant");
        const before = structuredClone(manager.buildSessionProjection().messages);

        // setSessionName is the same operation as Pi's /name handler. No new
        // main turn or prior capture should be needed to open this background.
        if (change === "name" || change === "mixed tail") session.setSessionName(title);
        if (change === "level" || change === "mixed tail") session.setThinkingLevel("high");
        if (change === "mixed tail") {
            session.setSessionName(`${title} again`);
            session.setThinkingLevel("medium");
        }
        const projection = manager.buildSessionProjection();
        assert.deepEqual(projection.messages, before);
        const tail = projection.entries.slice(projection.entries.findIndex(row => row.sourceEntry === original) + 1);
        const expected = {
            unchanged: [], name: ["session_info"], level: ["thinking_level_change"],
            "mixed tail": ["session_info", "thinking_level_change", "session_info", "thinking_level_change"],
        };
        assert.deepEqual(tail.map(row => row.sourceEntry.type), expected[change]);
        assert.ok(tail.every(row => row.messages.length === 0));
        const branch = structuredClone(manager.getBranch());
        const signal = new AbortController().signal;
        const lease = await panel.capture(signal);
        assert.ok(lease, change);
        t.after(() => lease.release());
        assert.equal(f.wire.length, 1);
        const result = await lease.respond({ question: "Independent question", history: [], signal, onDelta() {} });
        assert.deepEqual(result, { kind: "done", text: "Side final" });
        assert.equal(f.wire.length, 2);
        const [main, side] = f.wire.map(row => row.body);
        assert.deepEqual(side.input.slice(0, -2), main.input);
        assert.deepEqual(side.tools, main.tools);
        assert.match(JSON.stringify(side.input.at(-2)), /Main final/);
        assert.match(JSON.stringify(side.input.at(-1)), /Independent question/);
        assert.doesNotMatch(JSON.stringify(side), /Synthetic session title|previous_response_id|configuration_update/);
        assert.equal(side.tool_choice, "none");
        assert.deepEqual(manager.getBranch(), branch);
        assert.equal(panel.tools, 0);
    });
}

for (const change of [
    "tree navigation", "sibling reply", "model round trip", "route", "user message", "compaction",
    "same-text context edit", "hidden custom entry", "changed reply", "broken link", "projected metadata",
] as const) {
    test(`BTW metadata: a rename cannot hide ${change}`, async t => {
        const f = await fixture(t, false, false);
        const { session, manager, panel } = await f.open();
        await session.prompt(question);
        const reply = manager.getLeafEntry();
        assert.ok(reply?.type === "message" && reply.message.role === "assistant" && reply.parentId);
        const signal = new AbortController().signal;
        const initial = await panel.capture(signal);
        assert.ok(initial);
        initial.release();
        session.setSessionName(title);

        switch (change) {
            case "tree navigation":
                // Even navigating back to the identical answer retires the old binding.
                assert.equal((await session.navigateTree(reply.id)).cancelled, false);
                assert.equal(panel.resets, 1);
                break;
            case "sibling reply":
                manager.branch(reply.parentId);
                assert.notEqual(manager.appendMessage(structuredClone(reply.message)), reply.id);
                break;
            case "model round trip": {
                const original = session.model;
                const other = f.runtime.getModel("openai", "gpt-4.1");
                assert.ok(original && other && original.id !== other.id);
                await session.setModel(other);
                await session.setModel(original);
                break;
            }
            case "route":
                session.agent.state.model = { ...session.model!, baseUrl: "https://changed.invalid/v1" };
                break;
            case "user message":
                manager.appendMessage({ role: "user", content: "Another message", timestamp: 1 });
                break;
            case "compaction":
                manager.appendCompaction("Synthetic checkpoint", reply.id, 1);
                break;
            case "same-text context edit":
                manager.appendContextEdit(reply.id, { content: "Main final" });
                break;
            case "hidden custom entry":
                manager.appendCustomEntry("synthetic", {});
                break;
            case "changed reply":
                reply.message.content = [{ type: "text", text: "Replaced answer" }];
                break;
            case "broken link":
            case "projected metadata": {
                const project = manager.buildSessionProjection.bind(manager);
                t.mock.method(manager, "buildSessionProjection", () => {
                    const result = project();
                    const entry = result.entries.at(-2)!;
                    if (change === "broken link") {
                        entry.sourceEntry = { ...entry.sourceEntry, parentId: reply.parentId };
                    } else {
                        // Leave the flattened messages alone: an inconsistent
                        // per-entry contribution cannot be skipped either.
                        entry.messages = [reply.message];
                    }
                    return result;
                });
                break;
            }
        }
        session.setSessionName(`${title} again`);
        assert.equal(await panel.capture(signal), undefined);
        assert.equal(f.wire.length, 1);
        assert.equal(panel.tools, 0);
    });
}

test("BTW metadata: a displayed partial is not a committed answer", async t => {
    const f = await fixture(t, false, false);
    const { session, panel } = await f.open();
    const visible = Promise.withResolvers<void>();
    const off = session.subscribe(event => {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") visible.resolve();
    });
    const reply = answer("partial", "Visible");
    let finish: (frames: Frame[]) => void;
    f.server.reply = () => ({ frames: reply.start, hold(close) { finish = close; } });
    const pending = session.prompt(question);
    try {
        await Promise.race([visible.promise, pending]);
        const signal = new AbortController().signal;
        const initial = await panel.capture(signal);
        assert.ok(initial);
        initial.release();
        session.setSessionName(title);
        assert.equal(await panel.capture(signal), undefined);
        assert.equal(f.wire.length, 1);
    } finally {
        off();
        finish!(reply.end);
        await pending;
    }
});
