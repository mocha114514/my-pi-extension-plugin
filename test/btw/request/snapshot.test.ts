import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { AssistantMessage, Message, Model, ToolCall } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { isolate } from "./offline.ts";

let dir: string;
let offline: ReturnType<typeof isolate>["state"];
let runtime: ModelRuntime;
let registry: ModelRegistry;
before(async t => {
    assert.ok("mock" in t);
    ({ dir, state: offline } = isolate(t));
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    registry = new sdk.ModelRegistry(runtime);
});
after(() => {
    runtime.dispose();
    assert.equal(offline.network, 0);
});

const model = {
    id: "fake", name: "Offline", provider: "openai", api: "openai-responses", baseUrl: "https://fixture.invalid/v1",
    reasoning: true, input: ["text", "image"], maxTokens: 2048, contextWindow: 32000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    headers: { authorization: "Bearer HEADER_MARKER" },
} satisfies Model<"openai-responses">;
const system = (): Extract<Message, { role: "system" }> => ({
    role: "system", content: "Synthetic only", timestamp: 1,
    sections: { topic: "Fixture" },
    toolsAdded: [{ name: "lookup", description: "Offline", parameters: { type: "object", properties: {} } }],
});
const user = (content: string): Message => ({ role: "user", content, timestamp: 2 });
const call = { type: "toolCall" as const, name: "lookup", id: "call_a|fc_a", arguments: { id: "example" } };
const result = (): Extract<Message, { role: "toolResult" }> => ({
    role: "toolResult", toolName: call.name, toolCallId: call.id, timestamp: 3, isError: false,
    content: [{ type: "text", text: "only public output" }], details: { private: "DETAILS_MARKER" },
});
type Snapshot = import("../../../mpep/btw/request/snapshot.ts", { with: { "resolution-mode": "import" } }).Snapshot;
const approved = {
    authorize: (candidate: Snapshot) => candidate.model.id === model.id && candidate.model.provider === model.provider &&
        candidate.messages.some(m => m.role === "system" && m.content === "Synthetic only"),
};
const unavailable = { ok: false, reason: "unavailable" };
const load = () => import("../../../mpep/btw/request/snapshot.ts");

/** Use the installed Pi encoder and nested SDK, capturing the serialized body, not onPayload. */
async function encode(messages: Message[]) {
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const context = normalizeContext({ messages });
    let body = "";
    const reply = await streamSimple(model, context, {
        apiKey: "offline", sessionId: "MAIN_ONLY", maxRetries: 0,
        async fetch(...args) {
            body = await new Request(...args).text();
            return new Response('data: {"type":"response.completed","response":{"id":"resp_live","status":"completed","output":[]}}\n\n', {
                headers: { "Content-Type": "text/event-stream" },
            });
        },
    }).result();
    assert.equal(reply.stopReason, "stop");
    return { context, body, model, responseId: reply.responseId! };
}

async function fixture(seed?: (manager: SessionManager, assistant: AssistantMessage) => void) {
    const { ResponsesSnapshots } = await load();
    const { SessionManager, convertToLlm } = await import("@earendil-works/pi-coding-agent");
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const manager = SessionManager.inMemory(dir, { id: "same" });
    const source = new ResponsesSnapshots();
    const { Type } = await import("typebox");
    const scope = {
        manager, model, signal: new AbortController().signal, registry,
        api: {
            getActiveTools: () => ["lookup"],
            getAllTools: () => [{
                name: "lookup", description: "Offline", parameters: Type.Object({}), exposure: "direct" as const,
                sourceInfo: { path: "<fixture>", source: "inline", scope: "temporary" as const, origin: "top-level" as const },
            }],
        },
    };
    const assistant = {
        ...fauxAssistantMessage([structuredClone(call)], { stopReason: "toolUse", responseId: "resp_old" }),
        api: model.api, provider: model.provider, model: model.id,
    };
    const root = manager.appendMessage(system());
    const question = manager.appendMessage(user("first"));
    if (seed) seed(manager, assistant);
    else {
        manager.appendMessage(assistant);
        manager.appendMessage(result());
    }
    const latest = manager.appendMessage(user("latest"));
    const raw = manager.buildSessionProjection().messages;
    const ticket = source.begin(scope, raw);
    assert.ok(ticket);
    const sent = {
        ...await encode(convertToLlm(raw)), signal: scope.signal, fetch: globalThis.fetch,
        method: "POST", url: model.baseUrl + "/responses", decorated: false,
    };
    const confirm = (attempt = ticket) => source.observePost(attempt, sent) && source.providerEvent(attempt, model, {
        type: "response.created", response: { id: sent.responseId },
    });
    const open = () => source.open(ticket, scope, approved);
    return { manager, scope, source, raw, sent, ticket, confirm, open, root, question, latest, assistant };
}

test("BTW: re-encoding the frozen Pi transcript preserves the entire input and ordinary declarations", async () => {
    const f = await fixture();
    assert.deepEqual(f.open(), unavailable);
    const branch = structuredClone(f.manager.getBranch());
    assert.ok(f.confirm());
    const opened = f.open();
    assert.ok(opened.ok);
    const { snapshot } = opened;
    assert.deepEqual(snapshot.messages.map(m => m.role), ["system", "user", "assistant", "toolResult", "user"]);
    assert.doesNotMatch(JSON.stringify(snapshot), /MAIN_ONLY|HEADER_MARKER|DETAILS_MARKER|resp_old|resp_live|fixture.invalid/);
    const { matchesSnapshotModel } = await load();
    assert.ok(matchesSnapshotModel(snapshot.model, model));
    assert.ok(!matchesSnapshotModel(snapshot.model, { ...model, baseUrl: "https://other.invalid/v1" }));
    const before = JSON.parse(f.sent.body);
    const after = JSON.parse((await encode(structuredClone([...snapshot.messages]))).body);
    assert.deepEqual(after.input, before.input);
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(f.manager.getBranch(), branch);
    const head = snapshot.messages[0];
    assert.ok(head.role === "system" && head.toolsAdded);
    assert.ok(Object.isFrozen(head.toolsAdded[0].parameters));
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.messages));
    assert.equal(Reflect.set(head.toolsAdded[0], "name", "changed"), false);
    const frozen = JSON.stringify(snapshot);
    f.manager.appendCompaction("next", null, 200);
    assert.deepEqual(f.open(), unavailable);
    assert.equal(JSON.stringify(snapshot), frozen);
});

test("BTW: preserve prose only in the effective prompt, including completed tool output", async () => {
    const example = "authorization: fixture";
    const url = "https://fake:pass@fixture.invalid";
    const f = await fixture((manager, assistant) => {
        manager.appendMessage(user(example));
        manager.appendMessage({ role: "user", content: [{ type: "text", text: url }], timestamp: 3 });
        manager.appendMessage({
            ...assistant, content: [{ type: "text", text: "Here is the basic usage of the library." }, call],
        });
        manager.appendMessage({ ...result(), content: [{ type: "text", text: "## Basic usage" }] });
        manager.appendCustomMessageEntry("note", "Basic example", false, { draft: "PRIVATE_DRAFT" });
    });
    assert.ok(f.confirm());
    const opened = f.open();
    assert.ok(opened.ok);
    const replay = await encode([...opened.snapshot.messages]);
    assert.deepEqual(JSON.parse(replay.body).input, JSON.parse(f.sent.body).input);
    assert.doesNotMatch(JSON.stringify(opened.snapshot), /PRIVATE_DRAFT|DETAILS_MARKER|HEADER_MARKER/);

    const ticket = f.source.begin(f.scope, f.raw);
    assert.ok(ticket);
    const body = f.sent.body.replace(example, "authorization: changed");
    assert.notEqual(body, f.sent.body);
    assert.equal(f.source.observePost(ticket, { ...f.sent, body }), false);
});

for (const stopReason of ["aborted", "error"] as const) {
    test(`BTW: a later user request matches Pi's omission of an entire ${stopReason} reply`, async () => {
        const f = await fixture((manager, assistant) => {
            manager.appendMessage({
                ...assistant, stopReason, errorMessage: "PRIVATE_FAILURE",
                content: [
                    { type: "thinking", thinking: "PRIVATE_THOUGHT", thinkingSignature: "not replayable" },
                    { type: "text", text: "PRIVATE_PARTIAL" },
                    { ...call, arguments: { token: "PRIVATE_DRAFT" } },
                ],
            });
        });
        const wire = JSON.parse(f.sent.body);
        assert.doesNotMatch(f.sent.body, /PRIVATE_|call_a|No result provided/);
        assert.deepEqual(f.open(), unavailable);
        assert.ok(f.confirm());
        const opened = f.open();
        assert.ok(opened.ok);
        assert.deepEqual(opened.snapshot.messages.map(m => m.role), ["system", "user", "user"]);
        assert.doesNotMatch(JSON.stringify(opened.snapshot), /PRIVATE_|resp_old|call_a|not replayable/);
        const replay = await encode(structuredClone([...opened.snapshot.messages]));
        assert.deepEqual(JSON.parse(replay.body).input, wire.input);
        assert.match(JSON.stringify(f.manager.getBranch()), /PRIVATE_PARTIAL/);

        // The branch, hook and physical context must agree even on the omitted slot.
        const shortened = f.raw.filter(message => message.role !== "assistant");
        assert.equal(f.source.begin(f.scope, shortened), undefined);
        const ticket = f.source.begin(f.scope, f.raw)!;
        const context = structuredClone(f.sent.context);
        context.messages = context.messages.filter(message => message.role !== "assistant");
        assert.equal(f.source.observePost(ticket, { ...f.sent, context }), false);

        // Neither an extra output nor a missing user is Pi's omission.
        for (const input of [
            [...wire.input, { role: "assistant", content: "PRIVATE_PARTIAL" }], wire.input.slice(0, -1),
        ]) {
            const attempt = f.source.begin(f.scope, f.raw)!;
            const body = JSON.stringify({ ...wire, input });
            assert.equal(f.source.observePost(attempt, { ...f.sent, body }), false);
        }
    });
}

test("BTW: a failed slot needs a real later user and cannot bridge a tool call and its result", async () => {
    const { assistant } = await fixture();
    const failed = { ...assistant, stopReason: "aborted" as const };
    const plugin = await fixture(() => {});
    plugin.manager.appendMessage(failed);
    plugin.manager.appendCustomMessageEntry("hint", "Converted to a user, but not a new request", false);
    assert.equal(plugin.source.begin(plugin.scope, plugin.manager.buildSessionProjection().messages), undefined);

    const next = user("new request");
    const tails: Message[][] = [
        [failed], [failed, user("")], [failed, result(), next], [assistant, failed, result(), next],
        [failed, next, assistant], [{ ...failed, model: "another" }, next],
        [{ ...failed, stopReason: "pending" }, next], [{ ...failed, stopReason: "length" }, next],
    ];
    for (const tail of tails) {
        const f = await fixture(() => {});
        for (const message of tail) f.manager.appendMessage(message);
        assert.equal(f.source.begin(f.scope, f.manager.buildSessionProjection().messages), undefined);
    }
});

test("BTW: an unconfirmed failure or tool issuer at the leaf is never a completed reply", async () => {
    for (const stopReason of ["aborted", "error", "toolUse"] as const) {
        const f = await fixture();
        assert.ok(f.confirm());
        f.manager.appendMessage({ ...f.assistant, stopReason, responseId: f.sent.responseId });
        assert.deepEqual(f.open(), unavailable);
    }
});

test("BTW: native compaction and context edits are authoritative; no raw entry resurrection", async () => {
    const f = await fixture(manager => {
        const kept = manager.appendMessage(user("before replacement"));
        const omitted = manager.appendMessage(user("omitted"));
        manager.appendCompaction("Basic summary", kept, 1000);
        manager.appendContextEdit(kept, { content: "after replacement" });
        manager.appendContextEdit(omitted, null);
    });
    assert.ok(f.confirm());
    const opened = f.open();
    assert.ok(opened.ok);
    const json = JSON.stringify(opened.snapshot.messages);
    assert.match(json, /Basic summary/);
    assert.match(json, /after replacement/);
    assert.doesNotMatch(json, /first|omitted|before replacement/);
    f.manager.appendContextEdit(f.latest, null);
    assert.deepEqual(f.open(), unavailable);
    f.manager.appendContextEdit(f.latest, { content: "latest" });
    assert.deepEqual(f.open(), unavailable);
});

test("BTW: the rendered fragment must match this response; pending arguments and thinking are never appended", async () => {
    const f = await fixture();
    assert.ok(f.confirm());
    const partial = {
        ...f.assistant, responseId: f.sent.responseId, stopReason: "pending" as const,
        content: [
            { type: "thinking" as const, thinking: "HIDDEN" },
            { type: "text" as const, text: "Bearer synthetic-key" },
            { ...call, id: "live", arguments: { draft: "UNFINISHED" } },
        ],
    };
    const published = { message: partial, text: "Bearer synthetic-key" };
    const open = () => f.source.open(f.ticket, f.scope, { ...approved, published });
    const first = open();
    assert.ok(first.ok && first.snapshot.hasPublicTail);
    assert.deepEqual(first.snapshot.messages.at(-1)?.content, [{ type: "text", text: published.text }]);
    assert.doesNotMatch(JSON.stringify(first), /HIDDEN|UNFINISHED|resp_live/);
    assert.ok(f.source.providerEvent(f.ticket, model, {
        type: "response.completed", response: { id: f.sent.responseId, status: "completed", output: [
            { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: published.text }] },
            { type: "function_call", call_id: "live", name: call.name },
        ] },
    }));
    f.manager.appendMessage({ ...partial, stopReason: "toolUse" });
    assert.ok(open().ok, "A sole pending issuer may follow the verified prefix");
    f.manager.appendMessage({ ...result(), toolCallId: "live", content: [{ type: "text", text: "new result" }] });
    assert.deepEqual(open(), unavailable);
});

for (const fault of ["wrong response", "draft", "wrong model", "blank", "media"] as const) {
    test(`BTW: reject an unverified fragment (${fault})`, async () => {
        const f = await fixture();
        assert.ok(f.confirm());
        const text = fault === "media" ? "data:image/png;base64,AA==" : fault === "blank" ? "  " : "Bearer synthetic-key";
        const message = {
            ...f.assistant, responseId: fault === "wrong response" ? "other" : f.sent.responseId,
            model: fault === "wrong model" ? "other" : model.id, stopReason: "pending" as const,
            content: [{ type: "text" as const, text }],
        };
        const published = { message, text: fault === "draft" ? "unsent" : text };
        assert.deepEqual(f.source.open(f.ticket, f.scope, { ...approved, published }), unavailable);
    });
}

test("BTW: compare the hook, physical transcript and serialized create independently", async () => {
    const f = await fixture();
    const body = JSON.parse(f.sent.body);
    for (const patch of [
        { model: "different" }, { input: body.input.slice(1) }, { tools: [] },
        { tools: [...body.tools, { type: "web_search" }] }, { previous_response_id: "resp_old" },
        { instructions: "late prompt" }, { conversation: "main" }, { store: true },
        ...["input_audio", "input_image", "video_read_call", "reasoning"].map(type => ({ input: [...body.input, { type }] })),
    ]) {
        const ticket = f.source.begin(f.scope, f.raw)!;
        assert.equal(f.source.observePost(ticket, { ...f.sent, body: JSON.stringify({ ...body, ...patch }) }), false);
        assert.deepEqual(f.source.open(ticket, f.scope, approved), unavailable);
    }
    const ticket = f.source.begin(f.scope, f.raw)!;
    const context = structuredClone(f.sent.context);
    context.messages.pop();
    assert.equal(f.source.observePost(ticket, { ...f.sent, context }), false);
    const replaced = f.source.begin(f.scope, f.raw)!;
    assert.equal(f.source.observePost(replaced, { ...f.sent, model: { ...model, provider: "other" } }), false);
});

test("BTW: refuse unsupported, hidden, executable or unpaired transcript data without invoking it", async () => {
    const f = await fixture();
    const { project } = await import("../../../mpep/btw/request/transcript.ts");
    let invoked = 0;
    const execute = () => { invoked++; };
    const trap = Object.defineProperty({ type: "text" }, "text", { enumerable: true, get: execute });
    for (const item of [
        user("data:audio/wav;base64,AA=="),
        { ...user("x"), content: [{ type: "text", text: "See data:video/mp4;base64,AA==" }] },
        { ...f.assistant, stopReason: "stop", content: [{ type: "text", text: "data:image/png;base64,AA==" }] },
        { ...user("x"), content: [{ type: "image", data: "fake", mimeType: "image/png" }] },
        { ...user("x"), content: [trap] }, { ...user("x"), content: [{ type: "text", text: "ok", toJSON: execute }] },
        { ...system(), toolsAdded: [{ name: "fixture", parameters: {}, description: "test", execute }] },
        { ...f.assistant, content: [{ type: "thinking", thinking: "hidden", thinkingSignature: "opaque" }] },
        { ...f.assistant, stopReason: "pending" }, { ...f.assistant, content: [{ ...call, argumentsError: "bad" }] },
        { ...f.assistant, content: [{ ...call, arguments: { token: "fake" } }] },
        f.assistant, result(),
    ]) {
        // A mismatched branch alone would also fail begin(). Exercise the data guard directly.
        const messages = [user("base"), item] as Message[];
        assert.throws(() => project(messages, model));
        assert.equal(f.source.begin(f.scope, messages), undefined);
    }
    assert.equal(invoked, 0);
});

test("BTW: matching text-shaped objects in tool definitions and paired arguments stay strict", async () => {
    const { project } = await import("../../../mpep/btw/request/transcript.ts");
    const { assistant } = await fixture();
    const prose = { type: "text", text: "Bearer synthetic-key" };
    const inputs: ToolCall["arguments"][] = [{ token: "fake" }, { note: prose.text }, { content: [prose] }];
    for (const args of inputs) {
        const issuer = { ...assistant, content: [{ ...call, arguments: args }] };
        assert.throws(() => project([user("base"), issuer, result()], model));
    }
    const prompt = { ...system(), content: "Basic usage", sections: { topic: prose.text } };
    assert.deepEqual(project([prompt, user("base")], model).messages[0], prompt);
    const declaration = { name: "lookup", description: prose.text, parameters: {} };
    assert.throws(() => project([{ ...system(), toolsAdded: [declaration] }, user("base")], model));
    assert.throws(() => project([{ ...system(), sections: { authorization: "fake" } }, user("base")], model));
});

test("BTW: fail closed on stale ownership, changed branch, same-ID reset, or a new physical model", async () => {
    for (const fault of ["owner", "branch", "reset", "model", "mutation", "extra draft"]) {
        const f = await fixture();
        assert.ok(f.confirm());
        const scope = { ...f.scope };
        if (fault === "owner") scope.manager = (await fixture()).manager;
        if (fault === "branch") f.manager.branch(f.question);
        if (fault === "reset") f.manager.newSession({ id: "same" });
        if (fault === "model") scope.model = { ...model, id: "changed" };
        if (fault === "mutation") {
            const entry = f.manager.getEntry(f.question);
            assert.ok(entry?.type === "message" && entry.message.role === "user");
            entry.message.content = "different";
        }
        if (fault === "extra draft") f.manager.appendMessage(user("later"));
        assert.deepEqual(f.source.open(f.ticket, scope, approved), unavailable, fault);
    }
});

test("BTW: no stale fallback, default authorization, or interception after disposal", async () => {
    const f = await fixture();
    assert.ok(f.confirm());
    const denied = f.source.open(f.ticket, f.scope, { authorize: () => false });
    assert.deepEqual(denied, { ok: false, reason: "denied" });
    const next = f.source.begin(f.scope, f.raw)!;
    assert.deepEqual(f.open(), unavailable);
    assert.equal(f.confirm(), false);
    assert.ok(f.confirm(next));
    assert.deepEqual(f.source.open(next, f.scope, { authorize: () => { f.source.invalidate(); return true; } }), unavailable);
    f.source.dispose();
    assert.equal(f.source.begin(f.scope, f.raw), undefined);
    assert.equal(f.confirm(next), false);
});

test("BTW: reject unproven WS and preserve the full prefix on direct HTTP", async () => {
    const long = "synthetic context ".repeat(12000);
    const f = await fixture(manager => { manager.appendMessage(user(long)); });
    const create = JSON.parse(f.sent.body);
    delete create.stream;
    create.type = "response.create";
    assert.equal(f.source.observePost(f.ticket, { ...f.sent, body: JSON.stringify(create) }), false);
    const next = f.source.begin(f.scope, f.raw)!;
    assert.ok(f.confirm(next));
    const opened = f.source.open(next, f.scope, approved);
    assert.ok(opened.ok);
    assert.equal(opened.snapshot.messages[2].content, long);
    assert.equal(opened.snapshot.messages.length, 4);
});

test("BTW: unknown permission, changed authorization and a replacement attempt cannot reuse earlier evidence", async () => {
    const f = await fixture();
    assert.ok(f.confirm());
    assert.deepEqual(f.source.open(f.ticket, f.scope, {} as typeof approved), { ok: false, reason: "denied" });
    assert.deepEqual(f.open(), unavailable);
    const next = f.source.begin(f.scope, f.raw)!;
    assert.ok(f.confirm(next));
    const changed = f.source.open(next, f.scope, {
        authorize() {
            f.manager.appendContextEdit(f.latest, null);
            return true;
        },
    });
    assert.deepEqual(changed, unavailable);
    assert.equal(f.source.begin({ ...f.scope, model: { ...model, api: "openai-completions" } }, f.raw), undefined);
    assert.equal(f.source.begin({ ...f.scope, model: { ...model, baseUrl: "https://user:pass@fixture.invalid" } }, f.raw), undefined);
});

test("BTW: a stale render cannot stand in for the tool issuer's final public text", async () => {
    const f = await fixture();
    assert.ok(f.confirm());
    const issuer = {
        ...f.assistant, responseId: f.sent.responseId,
        content: [{ type: "text" as const, text: "final" }, { ...call, id: "live" }],
    };
    f.manager.appendMessage(issuer);
    const published = {
        message: { ...issuer, stopReason: "pending" as const, content: [{ type: "text" as const, text: "stale" }] },
        text: "stale",
    };
    assert.deepEqual(f.source.open(f.ticket, f.scope, { ...approved, published }), unavailable);
});
