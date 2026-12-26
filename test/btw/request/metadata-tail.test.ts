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

// Shift+L in Pi's tree calls appendLabelChange, including undefined for
// removal. The target can be outside the active branch; it is not the parent.
for (const target of ["answer", "sibling"] as const) {
    test(`BTW metadata: add, rename and clear a bookmark on the ${target}`, async t => {
        const f = await fixture(t, false, false);
        const { session, manager, panel } = await f.open();
        const root = manager.getLeafId();
        const sibling = manager.appendMessage({ role: "user", content: "Other branch", timestamp: 1 });
        if (root) manager.branch(root);
        else manager.resetLeaf();

        await session.prompt(question);
        const reply = manager.getLeafEntry();
        assert.ok(reply?.type === "message" && reply.message.role === "assistant");
        const targetId = target === "answer" ? reply.id : sibling;
        const before = structuredClone(manager.buildSessionProjection().messages);
        const signal = new AbortController().signal;
        for (const label of ["Marker one", "Marker two", undefined]) {
            if (label === "Marker two") session.setSessionName(title);
            if (label === undefined) session.setThinkingLevel("high");
            const parentId = manager.getLeafId();
            const id = manager.appendLabelChange(targetId, label);
            const entry = manager.getLeafEntry();
            assert.ok(entry?.type === "label");
            assert.deepEqual(entry, { type: "label", id, parentId, timestamp: entry.timestamp, targetId, label });
            assert.equal(manager.getLabel(targetId), label);
            const projection = manager.buildSessionProjection();
            assert.equal(projection.entries.at(-1)?.sourceEntry, entry);
            assert.deepEqual(projection.entries.at(-1)?.messages, []);
            assert.deepEqual(projection.messages, before);
            assert.equal(projection.messages.at(-1), reply.message);

            const lease = await panel.capture(signal);
            assert.ok(lease, label ?? "removed");
            try {
                const result = await lease.respond({ question: "Side question", history: [], signal, onDelta() {} });
                assert.deepEqual(result, { kind: "done", text: "Side final" });
            } finally {
                lease.release();
            }
            const side = f.wire.at(-1)!.body;
            assert.deepEqual(side.input.slice(0, -2), f.wire[0].body.input);
            assert.deepEqual(side.tools, f.wire[0].body.tools);
            assert.equal(side.tool_choice, "none");
            assert.match(JSON.stringify(side.input.at(-2)), /Main final/);
            assert.doesNotMatch(JSON.stringify(side), /Marker|Other branch|Synthetic session title/);
            assert.equal(manager.getLeafEntry(), entry);
        }
        assert.equal(f.wire.length, 4);
        assert.equal(panel.tools, 0);
    });
}

for (const fault of [
    "sibling reply", "replacement reply", "context edit", "custom", "reminder", "missing target",
    "extra payload", "invalid label", "broken parent", "projected label", "substituted label", "substituted parent",
] as const) {
    test(`BTW metadata: bookmarks cannot conceal ${fault}`, async t => {
        const f = await fixture(t, false, false);
        const { session, manager, panel } = await f.open();
        await session.prompt(question);
        const reply = manager.getLeafEntry();
        assert.ok(reply?.type === "message" && reply.message.role === "assistant" && reply.parentId);
        const id = manager.appendLabelChange(reply.id, "Marker");
        const bookmark = manager.getLeafEntry();
        assert.ok(bookmark?.type === "label");
        switch (fault) {
            case "sibling reply":
                manager.branch(reply.parentId);
                manager.appendMessage(structuredClone(reply.message));
                break;
            case "replacement reply": reply.message = structuredClone(reply.message); break;
            case "context edit": manager.appendContextEdit(reply.id, { content: "Main final" }); break;
            case "custom": manager.appendCustomEntry("label", { targetId: id }); break;
            case "reminder": manager.appendCustomMessageEntry("tips-reminder", "Synthetic reminder", false); break;
            case "missing target": bookmark.targetId = "nonexistent"; break;
            case "extra payload": Object.assign(bookmark, { content: "Unexpected" }); break;
            case "invalid label": Object.assign(bookmark, { label: { text: "Marker" } }); break;
            case "broken parent": bookmark.parentId = reply.parentId; break;
            case "projected label":
            case "substituted label":
            case "substituted parent": {
                const project = manager.buildSessionProjection.bind(manager);
                t.mock.method(manager, "buildSessionProjection", () => {
                    const result = project();
                    const source = fault === "substituted parent" ? reply : bookmark;
                    const row = result.entries.find(item => item.sourceEntry === source)!;
                    if (fault === "projected label") row.messages = [reply.message];
                    else row.sourceEntry = { ...source };
                    return result;
                });
                break;
            }
        }
        manager.appendLabelChange(reply.id, undefined);
        assert.equal(await panel.capture(new AbortController().signal), undefined);
        assert.equal(f.wire.length, 1);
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
