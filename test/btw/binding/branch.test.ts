import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type {
    Message, TextContent, ToolCall, ToolResultMessage, UserMessage,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };

// No agent, model runtime, extension discovery or persisted session. Point Pi
// at a synthetic home before importing it; this directory need not exist.
async function fixture(t: TestContext) {
    const cwd = resolve("vb-test", "btw-branch");
    const env = process.env;
    process.env = {
        HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: "1",
        JITI_FS_CACHE: "false", JITI_INTEROP_DEFAULT: "false",
    };
    t.after(() => { process.env = env; });
    t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected request"); });

    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const { fauxAssistantMessage: answer, contentText } = await import("@earendil-works/pi-ai");
    const { captureBranch } = await import("../../../mpep/btw/binding/branch.ts");
    const manager = SessionManager.inMemory(cwd);
    const capture = () => captureBranch(manager);
    const text = () => capture().map(message => contentText(message.content));
    return { manager, capture, text, answer };
}

function user(content: UserMessage["content"]): UserMessage {
    return { role: "user", content, timestamp: 1 };
}

function call(id: string, name = "lookup"): ToolCall {
    return { type: "toolCall", id, name, arguments: {} };
}

function result(tool: ToolCall, text: string): ToolResultMessage {
    return {
        role: "toolResult", toolCallId: tool.id, toolName: tool.name,
        content: [{ type: "text", text }], isError: false, timestamp: 3,
    };
}

test("BTW branch: capture follows the selected leaf and requires a completed turn", async t => {
    const { manager, capture, text, answer } = await fixture(t);
    assert.deepEqual(capture(), []);
    const root = manager.appendMessage(user("Question"));
    const left = manager.appendMessage(answer("Left"));
    manager.branch(root);
    const right = manager.appendMessage(answer("Right"));
    manager.appendMessage(user("Still generating"));
    assert.deepEqual(text(), ["Question", "Right"]);
    manager.branch(left);
    assert.deepEqual(text(), ["Question", "Left"]);
    manager.branch(root);
    manager.appendMessage(answer([call("a"), call("b")], { stopReason: "toolUse" }));
    manager.appendMessage(result(call("a"), "Partial"));
    assert.deepEqual(capture(), []);
    manager.branch(right);
    assert.deepEqual(text(), ["Question", "Right"]);
});

test("BTW branch: a complete parallel batch is a boundary even without a final answer", async t => {
    const { manager, capture, answer } = await fixture(t);
    const a = call("first");
    const b = call("second", "other");
    manager.appendMessage(user("Do both"));
    manager.appendMessage(answer([a, b], { stopReason: "toolUse" }));
    manager.appendMessage({ ...result(b, "B"), isError: true });
    manager.appendCustomEntry("state", { value: "Internal" });
    manager.appendMessage({ role: "system", content: "", toolsRemoved: [{ name: "other" }], timestamp: 2 });
    assert.deepEqual(capture(), []);
    manager.appendMessage(result(a, "A"));

    const snapshot = capture();
    assert.deepEqual(snapshot.map(m => m.role), ["user", "assistant", "toolResult", "toolResult"]);
    const [, assistant, second, first] = snapshot;
    assert.ok(assistant.role === "assistant" && first.role === "toolResult" && second.role === "toolResult");
    const [one, two] = assistant.content;
    assert.ok(one.type === "toolCall" && two.type === "toolCall");
    assert.notEqual(one.id, two.id);
    assert.equal(first.toolCallId, one.id);
    assert.equal(second.toolCallId, two.id);
    assert.deepEqual(first.content, [{ type: "text", text: "A" }]);
    assert.deepEqual(second.content, [{ type: "text", text: "B" }]);
    assert.equal(first.isError, false);
    assert.equal(second.isError, true);

    manager.appendMessage({ role: "system", content: "Next instructions", timestamp: 4 });
    manager.appendMessage(user("New question"));
    manager.appendMessage(answer("Unfinished follow-up", { stopReason: "pending" }));
    assert.deepEqual(capture(), snapshot);
});

test("BTW branch: reject an entire bad batch, then resume at the next complete turn", async t => {
    const { manager, capture, text, answer } = await fixture(t);
    manager.appendMessage(user("Earlier"));
    const boundary = manager.appendMessage(answer("Done"));
    const before = capture();
    const a = call("a");
    const b = call("b");
    const ra = result(a, "Partial result");
    const rb = result(b, "Other result");
    const batch = answer([{ type: "text", text: "Partial reply" }, a, b], { stopReason: "toolUse" });
    const cases: Record<string, Message[]> = {
        missing: [batch, ra],
        duplicate: [batch, ra, ra],
        extra: [batch, ra, rb, ra],
        wrongId: [batch, ra, { ...rb, toolCallId: "different" }],
        wrongName: [batch, ra, { ...rb, toolName: "different" }],
        duplicateCall: [answer([a, a], { stopReason: "toolUse" }), ra],
        interrupted: [batch, ra, user("Interrupt"), rb],
        missingCall: [answer("Partial reply", { stopReason: "toolUse" })],
    };
    for (const stopReason of ["pending", "deferred", "error", "aborted", "length"] as const) {
        cases[stopReason] = [answer("Partial reply", { stopReason })];
    }
    for (const [label, messages] of Object.entries(cases)) {
        manager.branch(boundary);
        manager.appendMessage(user("Unfinished request"));
        for (const message of messages) manager.appendMessage(message);
        assert.deepEqual(capture(), before, label);
        manager.appendMessage(user("Next"));
        manager.appendMessage(answer("Recovered"));
        assert.deepEqual(text(), ["Earlier", "Done", "Next", "Recovered"], label);
    }
});

test("BTW branch: apply compaction, branch summaries and late edits before clipping", async t => {
    const { manager, capture, text, answer } = await fixture(t);
    manager.appendMessage(user("PRIVATE_OLD"));
    manager.appendMessage(answer("PRIVATE_OLD_REPLY"));
    const kept = manager.appendMessage(user("PRIVATE_REPLACED"));
    const omitted = manager.appendMessage(user("PRIVATE_DELETED"));
    manager.appendMessage(answer("Kept reply"));
    const checkpoint = manager.appendCompaction("Earlier summary", kept, 50);
    manager.appendMessage(answer("PRIVATE_SIBLING"));
    manager.branchWithSummary(checkpoint, "Returned branch", { data: "PRIVATE_DETAILS" });
    const lookup = call("id");
    manager.appendMessage(answer(lookup, { stopReason: "toolUse" }));
    const receipt = manager.appendMessage(result(lookup, "PRIVATE_ORIGINAL"));
    manager.appendMessage(user("PRIVATE_PENDING"));
    manager.appendContextEdit(kept, { content: "PRIVATE_SUPERSEDED" });
    manager.appendContextEdit(kept, { content: "Revised" });
    manager.appendContextEdit(omitted, null);
    manager.appendContextEdit(receipt, { content: "Revised result" });

    const snapshot = capture();
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_/);
    assert.match(text().join(" "), /Earlier summary[\s\S]*Revised Kept reply[\s\S]*Returned branch[\s\S]*Revised result/);
    manager.appendContextEdit(receipt, null);
    assert.deepEqual(capture(), snapshot.slice(0, -2));
    assert.doesNotMatch(JSON.stringify(capture()), /PRIVATE_|lookup|Revised result|No result provided/);
});

test("BTW branch: replay only effective system prose, never tool loadouts or a standalone prompt", async t => {
    const { manager, capture, answer } = await fixture(t);
    const tool = { name: "PRIVATE_TOOL", description: "PRIVATE_DESCRIPTION", parameters: {} };
    manager.appendMessage({
        role: "system", content: "Base", timestamp: 1, toolsAdded: [tool],
        sections: { rules: "PRIVATE_OLD", tools: "PRIVATE_LIST", obsolete: "PRIVATE_DELETED" },
    });
    assert.deepEqual(capture(), []);
    const kept = manager.appendMessage(user("Question"));
    manager.appendCompaction("Summary", kept, 10);
    manager.appendMessage({
        role: "system", content: [{ type: "text", text: "Append", textSignature: "PRIVATE_SIGNATURE" }],
        sections: { rules: "Updated", obsolete: null, extra: "More" }, timestamp: 2,
        toolsRemoved: [{ name: tool.name }], toolsAdded: [{ ...tool, name: "PRIVATE_NEW" }],
    });
    manager.appendMessage(answer("Answer"));
    const snapshot = capture();
    assert.deepEqual(snapshot.map(m => m.role), ["system", "user", "user", "assistant"]);
    assert.deepEqual(snapshot[0], {
        role: "system", content: "Base\n\nAppend\n\nUpdated\n\nMore", timestamp: snapshot[0].timestamp,
    });
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|toolsAdded|toolsRemoved/);

    manager.appendMessage({ role: "system", content: "Next", sections: { rules: "New" }, timestamp: 4 });
    manager.appendMessage(user("Pending"));
    manager.appendMessage(answer([call("a"), call("b")], { stopReason: "toolUse" }));
    manager.appendMessage(result(call("a"), "Partial"));
    assert.deepEqual(capture(), snapshot);
    manager.appendContextEdit(kept, { content: "Corrected" });
    assert.deepEqual(capture(), [snapshot[0], snapshot[1], user("Corrected"), snapshot[3]]);
});

test("BTW branch: copy only visible text and inert call relationships, detached in both directions", async t => {
    const { manager, capture, answer } = await fixture(t);
    const image = { type: "image" as const, data: "PRIVATE_MEDIA", mimeType: "image/png" };
    const question: TextContent = { type: "text", text: "Question", textSignature: "PRIVATE_USER_SIG" };
    const hidden = { type: "text" as const, text: "PRIVATE_HIDDEN", hidden: true };
    manager.appendMessage(user([question, image, hidden]));
    manager.appendCustomMessageEntry("notice", "PRIVATE_CUSTOM", false);
    manager.appendCustomEntry("state", { text: "PRIVATE_INTERNAL" });
    manager.appendMessage({
        role: "bashExecution", command: "PRIVATE_COMMAND", output: "PRIVATE_OUTPUT", exitCode: 0,
        cancelled: false, truncated: false, excludeFromContext: true, timestamp: 1,
    });
    const tool = call("PRIVATE_PROVIDER_ID");
    tool.arguments = { nested: { token: "PRIVATE_ARGUMENT" } };
    tool.thoughtSignature = "PRIVATE_TOOL_SIG";
    const assistant = answer([
        { type: "thinking", thinking: "PRIVATE_THOUGHT", thinkingSignature: "PRIVATE_REASONING" },
        { type: "text", text: "Looking", textSignature: "PRIVATE_REPLY_SIG" }, tool,
    ], { stopReason: "toolUse", responseId: "PRIVATE_RESPONSE_ID" });
    manager.appendMessage(assistant);
    const receipt = result(tool, "Result");
    receipt.content.push(image, hidden, { type: "text", text: "Bearer PRIVATE_TOKEN" },
        { type: "text", text: "data:video/mp4;base64,PRIVATE_DATA" });
    receipt.details = { token: "PRIVATE_DETAILS" };
    receipt.nestedCalls = { calls: [{ id: "PRIVATE_NESTED", name: "child", status: "ok" }], complete: true };
    manager.appendMessage(receipt);

    const snapshot = capture();
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|Signature|nestedCalls/);
    const [prompt, reply, output] = snapshot;
    assert.ok(prompt.role === "user" && reply.role === "assistant" && output.role === "toolResult");
    assert.deepEqual(prompt.content, [{ type: "text", text: "Question" }]);
    assert.deepEqual(reply.content[0], { type: "text", text: "Looking" });
    assert.deepEqual(output.content, [{ type: "text", text: "Result" }]);
    const copied = reply.content[1];
    assert.ok(copied.type === "toolCall");
    assert.deepEqual(copied.arguments, {});
    question.text = "Changed in main";
    receipt.content.length = 0;
    assert.deepEqual(prompt.content, [{ type: "text", text: "Question" }]);
    assert.deepEqual(output.content, [{ type: "text", text: "Result" }]);
    copied.arguments.changed = true;
    reply.usage.cost.total = 123;
    assert.deepEqual(tool.arguments, { nested: { token: "PRIVATE_ARGUMENT" } });
    assert.notEqual(assistant.usage.cost.total, 123);
});
