import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";
import type { Message, Model } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const dir = join(process.cwd(), "vb-test", `btw-snapshot-${randomUUID()}`);
const previous = process.env;
const originalFetch = globalThis.fetch;
let unexpected = 0;
before(() => {
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    globalThis.fetch = async () => { unexpected++; throw new Error("Unexpected network"); };
});
after(() => {
    process.env = previous;
    globalThis.fetch = originalFetch;
    assert.equal(unexpected, 0);
});

const model = {
    id: "fake", name: "Offline", provider: "openai", api: "openai-responses", baseUrl: "https://fixture.invalid/v1",
    reasoning: true, input: ["text", "image"], maxTokens: 2048, contextWindow: 32000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    headers: { authorization: "Bearer HEADER_MARKER" },
} satisfies Model<"openai-responses">;
const system = (): Message => ({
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
const approved = { authorize: () => true }; // All fixture text is synthetic and owner-approved.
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

async function fixture(seed?: (manager: SessionManager) => void) {
    const { ResponsesSnapshots } = await load();
    const { SessionManager, convertToLlm } = await import("@earendil-works/pi-coding-agent");
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
    const manager = SessionManager.inMemory(dir, { id: "same" });
    const source = new ResponsesSnapshots();
    const scope = { manager, model };
    const assistant = {
        ...fauxAssistantMessage([structuredClone(call)], { stopReason: "toolUse", responseId: "resp_old" }),
        api: model.api, provider: model.provider, model: model.id,
    };
    const root = manager.appendMessage(system());
    const question = manager.appendMessage(user("first"));
    if (seed) seed(manager);
    else {
        manager.appendMessage(assistant);
        manager.appendMessage(result());
    }
    const latest = manager.appendMessage(user("latest"));
    const raw = manager.buildSessionProjection().messages;
    const ticket = source.begin(scope, raw);
    assert.ok(ticket);
    const sent = await encode(convertToLlm(raw));
    const confirm = () => source.confirm(ticket, sent);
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

test("BTW: native compaction and context edits are authoritative; no raw entry resurrection", async () => {
    const f = await fixture(manager => {
        const kept = manager.appendMessage(user("before replacement"));
        const omitted = manager.appendMessage(user("omitted"));
        manager.appendCompaction("visible summary", kept, 1000);
        manager.appendContextEdit(kept, { content: "after replacement" });
        manager.appendContextEdit(omitted, null);
    });
    assert.ok(f.confirm());
    const opened = f.open();
    assert.ok(opened.ok);
    const json = JSON.stringify(opened.snapshot.messages);
    assert.match(json, /visible summary/);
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
            { type: "text" as const, text: "visible fragment" },
            { ...call, id: "live", arguments: { draft: "UNFINISHED" } },
        ],
    };
    const published = { message: partial, text: "visible fragment" };
    const open = () => f.source.open(f.ticket, f.scope, { ...approved, published });
    const first = open();
    assert.ok(first.ok && first.snapshot.hasPublicTail);
    assert.deepEqual(first.snapshot.messages.at(-1)?.content, [{ type: "text", text: published.text }]);
    assert.doesNotMatch(JSON.stringify(first), /HIDDEN|UNFINISHED|resp_live/);
    f.manager.appendMessage({ ...partial, stopReason: "toolUse" });
    assert.ok(open().ok, "A sole pending issuer may follow the verified prefix");
    f.manager.appendMessage({ ...result(), toolCallId: "live", content: [{ type: "text", text: "new result" }] });
    assert.deepEqual(open(), unavailable);
});

for (const fault of ["wrong response", "draft", "wrong model", "secret"] as const) {
    test(`BTW: reject an unverified fragment (${fault})`, async () => {
        const f = await fixture();
        assert.ok(f.confirm());
        const text = fault === "secret" ? "Bearer synthetic-key" : "visible";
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
        assert.equal(f.source.confirm(ticket, { ...f.sent, body: JSON.stringify({ ...body, ...patch }) }), false);
        assert.deepEqual(f.source.open(ticket, f.scope, approved), unavailable);
    }
    const ticket = f.source.begin(f.scope, f.raw)!;
    const context = structuredClone(f.sent.context);
    context.messages.pop();
    assert.equal(f.source.confirm(ticket, { ...f.sent, context }), false);
    const replaced = f.source.begin(f.scope, f.raw)!;
    assert.equal(f.source.confirm(replaced, { ...f.sent, model: { ...model, provider: "other" } }), false);
});

test("BTW: refuse unsupported, hidden, executable or unpaired transcript data without invoking it", async () => {
    const f = await fixture();
    let invoked = 0;
    const execute = () => { invoked++; };
    const trap = Object.defineProperty({ type: "text" }, "text", { enumerable: true, get: execute });
    for (const item of [
        user("authorization: fixture"), user("https://fake:pass@fixture.invalid"), user("data:audio/wav;base64,AA=="),
        { ...user("x"), content: [{ type: "image", data: "fake", mimeType: "image/png" }] },
        { ...user("x"), content: [trap] }, { ...user("x"), content: [{ type: "text", text: "ok", toJSON: execute }] },
        { ...system(), toolsAdded: [{ name: "fixture", parameters: {}, description: "test", execute }] },
        { ...f.assistant, content: [{ type: "thinking", thinking: "hidden", thinkingSignature: "opaque" }] },
        { ...f.assistant, stopReason: "pending" }, { ...f.assistant, content: [{ ...call, argumentsError: "bad" }] },
        { ...f.assistant, content: [{ ...call, arguments: { token: "fake" } }] },
        f.assistant, result(),
    ]) {
        assert.equal(f.source.begin(f.scope, [user("base"), item] as Message[]), undefined);
    }
    assert.equal(invoked, 0);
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
    assert.ok(f.source.confirm(next, f.sent));
    assert.deepEqual(f.source.open(next, f.scope, { authorize: () => { f.source.invalidate(); return true; } }), unavailable);
    f.source.dispose();
    assert.equal(f.source.begin(f.scope, f.raw), undefined);
    assert.equal(f.source.confirm(next, f.sent), false);
});

test("BTW: preserve a long prefix without trimming or summarizing, even on a full stateless WS create", async () => {
    const long = "synthetic context ".repeat(12000);
    const f = await fixture(manager => { manager.appendMessage(user(long)); });
    const create = JSON.parse(f.sent.body);
    delete create.stream;
    create.type = "response.create";
    assert.ok(f.source.confirm(f.ticket, { ...f.sent, body: JSON.stringify(create) }));
    const opened = f.open();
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
    assert.ok(f.source.confirm(next, f.sent));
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

test("BTW: live Pi context, real tool boundary, serialized Responses request and click agree", async t => {
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { Type } = await import("typebox");
    const { resolve } = await import("import-meta-resolve");
    const { ResponsesSnapshots } = await load();
    assert.equal(sdk.getAgentDir(), dir);
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    t.after(() => runtime.dispose());
    await runtime.setRuntimeApiKey(model.provider, "offline-runtime");
    const manager = sdk.SessionManager.inMemory(dir);
    const scope = { manager, model };
    const source = new ResponsesSnapshots();
    const settingsManager = sdk.SettingsManager.inMemory({
        compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
    loader.getSystemPrompt = () => "Only synthetic text";
    const loaded = loader.getExtensions();
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
    const counts = { context: 0, payload: 0, requests: 0, executions: 0 };
    let ticket: symbol | undefined;
    let sent: Omit<Parameters<typeof source.confirm>[1], "responseId"> | undefined;
    let clicked: ReturnType<typeof source.open> | undefined;
    const setup = (api: ExtensionAPI) => {
        api.on("context_with_system", event => {
            counts.context++;
            ticket = source.begin(scope, event.messages);
        });
        api.on("before_provider_request", () => { counts.payload++; });
        api.on("provider_stream_event", event => {
            const data = event.data as { type: string; response: { id: string } };
            if (data.type !== "response.created" || !ticket || !sent) return;
            assert.ok(source.confirm(ticket, { ...sent, responseId: data.response.id }));
            if (counts.requests === 2) clicked = source.open(ticket, scope, approved);
        });
    };
    loaded.extensions.push(await loadExtensionFromFactory(setup, dir, sdk.createEventBus(), loaded.runtime));
    const provider = runtime.getProvider(model.provider);
    assert.ok(provider);
    const original = provider.streamSimple.bind(provider);
    const capture: typeof provider.streamSimple = (physical, context, options) => original(physical, context, {
        ...options,
        async fetch(...args) {
            const body = await new Request(...args).text();
            sent = { model: physical, context, body };
            const id = `resp_${++counts.requests}`;
            const output = counts.requests === 1 ? [{
                type: "function_call", call_id: "c", id: "fc_c", name: "lookup", arguments: "{}", status: "completed",
            }] : [];
            const events = [
                { type: "response.created", response: { id } },
                ...output.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
                { type: "response.completed", response: { id, status: "completed", output } },
            ];
            return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
                headers: { "content-type": "text/event-stream" },
            });
        },
    });
    t.mock.method(provider, "streamSimple", capture);
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, sessionManager: manager, modelRuntime: runtime, model, thinkingLevel: "off",
        settingsManager, resourceLoader: loader, tools: ["lookup"],
        customTools: [{
            name: "lookup", label: "Lookup", description: "Offline", parameters: Type.Object({}),
            async execute() {
                counts.executions++;
                return { content: [{ type: "text", text: "fixture result" }], details: { secret: "NON_PROMPT" } };
            },
        }],
    });
    t.after(() => session.dispose());
    const errors: string[] = [];
    await session.bindExtensions({ mode: "print", onError: e => errors.push(e.event) });
    await session.prompt("synthetic");
    assert.deepEqual(errors, []);
    assert.deepEqual(counts, { context: 2, payload: 2, requests: 2, executions: 1 });
    assert.ok(clicked?.ok);
    const snapshot = clicked.snapshot;
    assert.deepEqual(snapshot.messages.map(m => m.role), ["system", "user", "assistant", "toolResult"]);
    assert.doesNotMatch(JSON.stringify(snapshot), /NON_PROMPT|HEADER_MARKER/);
    assert.ok(ticket);
    assert.deepEqual(source.open(ticket, scope, approved), unavailable, "The main answer has already advanced the leaf");
    assert.ok(Object.isFrozen(snapshot.messages));
});
