import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type {
    AssistantMessage, AssistantMessageEventStream, Message, Model, SimpleStreamOptions, TranscriptContext,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwRequest } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { isolate } from "../request/offline.ts";

type Auth = Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
    return {
        role: "assistant", provider: "local-openai", api: "openai-responses", model: "pinned",
        content: [{ type: "text", text }], stopReason, timestamp: 2,
        usage: {
            input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    };
}

interface Call {
    model: Model<string>;
    context: TranscriptContext;
    options: SimpleStreamOptions;
    stream: AssistantMessageEventStream;
}

/** Use Pi's real memory manager and event queue. Only the catalog, credentials
 * and physical sender are synthetic; the main branch and agent are inaccessible. */
async function fixture(t: TestContext) {
    const { dir, state } = isolate(t);
    const ai = await import("@earendil-works/pi-ai");
    const { createSideSession } = await import("../../../mpep/btw/transport/side-session.ts");
    const model: Model<"openai-responses"> = {
        provider: "local-openai", api: "openai-responses", baseUrl: "https://fixture.invalid/v1",
        id: "pinned", name: "Fixture", reasoning: true, input: ["text"], contextWindow: 4096, maxTokens: 128,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        samplingParams: { tools: [{ type: "web_search" }], tool_choice: "required", model: "wrong" },
        samplingParamsByThinkingLevel: { off: { input: "wrong", previous_response_id: "main" } },
    };
    const calls: Call[] = [];
    const provider = {
        id: model.provider,
        streamSimple(model: Model<string>, context: TranscriptContext, options: SimpleStreamOptions) {
            const stream = ai.createAssistantMessageEventStream();
            calls.push({ model, context, options, stream });
            return stream;
        },
    };
    const revoked = new AbortController();
    const host = {
        current: true, authorized: true, oauth: false, extension: false,
        catalog: structuredClone(model), selected: model,
        auth: async (): Promise<Auth> => ({ ok: true, apiKey: "synthetic", headers: { "api-key": "test" } }),
    };
    const authCalls: Model<string>[] = [];
    const registry = {
        getProvider: (id: string) => id === provider.id ? provider : undefined,
        getRegisteredNativeProvider: () => host.extension ? provider : undefined,
        getRegisteredProviderConfig: () => undefined,
        find: (provider: string, id: string) =>
            provider === host.catalog.provider && id === host.catalog.id ? host.catalog : undefined,
        isUsingOAuth: () => host.oauth,
        hasConfiguredAuth: () => host.authorized,
        getApiKeyAndHeaders(current: Model<string>) {
            authCalls.push(current);
            return host.auth();
        },
        streamSimple: () => assert.fail("The main request pipeline may add hosted tools"),
    };
    const ctx = {
        cwd: dir, modelRegistry: registry,
        get model() { return host.selected; },
        get sessionManager() { return assert.fail("Must not read or write the main branch"); },
        getSystemPrompt: () => assert.fail("Must not reconstruct the main prompt"),
    } as unknown as ExtensionContext;
    const background: Message[] = [
        { role: "user", content: "Background", timestamp: 1 },
        assistant("Original reply"),
    ];
    const open = () => createSideSession(ctx, background, () => host.current, revoked.signal);
    const cleanup = async () => {
        revoked.abort();
        for (const call of calls) call.stream.end();
        await tick();
        assert.equal(state.network, 0);
    };
    return { open, calls, authCalls, host, background, revoked, cleanup };
}

function request(overrides: Partial<BtwRequest> = {}): BtwRequest {
    return { question: "Now?", history: [], signal: new AbortController().signal, onDelta() {}, ...overrides };
}

test("BTW: isolated Pi history, one fresh authentication and one question-only notice per explicit send", async t => {
    const f = await fixture(t);
    try {
        const tool = { name: "old", description: "private declaration", parameters: {} };
        f.background.unshift({ role: "system", content: "Original prompt", toolsAdded: [tool], timestamp: 0 });
        f.background.splice(2, 0, {
            role: "system", content: "Update", sections: { guidance: "Keep" }, timestamp: 1,
            toolsRemoved: [{ name: "old" }], toolsAdded: [tool],
        });
        const lease = f.open();
        const refreshed = f.open();
        assert.ok(lease && refreshed);
        assert.equal(f.calls.length, 0);
        assert.equal(f.authCalls.length, 0);
        refreshed.release();
        f.host.selected = { ...f.host.selected, id: "different", baseUrl: "https://elsewhere.invalid" };
        f.background[1].content = "Changed after capture";
        const question = " /compact\n!literal  ";
        const deltas: string[] = [];
        const first = lease.respond(request({ question, onDelta: text => deltas.push(text) }));
        await tick();
        assert.equal(f.authCalls.length, 1);
        const { model, options, context, stream } = f.calls[0];
        assert.equal(model.id, "pinned");
        assert.equal(model.baseUrl, "https://fixture.invalid/v1");
        assert.equal(model.samplingParams, undefined);
        assert.equal(model.samplingParamsByThinkingLevel, undefined);
        assert.ok(f.host.catalog.samplingParams);
        assert.equal(options.toolChoice, "none");
        assert.equal(options.disableContinuation, true);
        assert.equal(options.transport, "sse");
        assert.equal(options.maxRetries, 0);
        assert.equal(options.apiKey, "synthetic");
        assert.equal(options.headers?.["api-key"], "test");
        assert.ok(options.sessionId);
        assert.equal(context.messages[0].content, "Original prompt");
        assert.equal(context.messages[1].content, "Background");
        assert.equal(context.messages[2].content, "Update");
        assert.doesNotMatch(JSON.stringify(context), /toolsAdded|toolsRemoved|private declaration|synthetic/);
        const tail = context.messages.at(-1);
        assert.ok(tail?.role === "user" && Array.isArray(tail.content));
        assert.equal(tail.content.length, 2);
        const [notice, original] = tail.content;
        assert.ok(notice.type === "text");
        assert.match(notice.text, /temporary quick Q&A.*background only.*only the current question.*Never.*tools.*main task/s);
        assert.deepEqual(original, { type: "text", text: question });

        const partial = assistant("partial", "pending");
        stream.push({ type: "start", partial });
        stream.push({ type: "thinking_delta", partial, contentIndex: 0, delta: "hidden" });
        stream.push({ type: "text_delta", partial, contentIndex: 1, delta: "Visible" });
        await tick();
        assert.deepEqual(deltas, ["Visible"]);
        const final = assistant("Visible!");
        final.content.unshift({ type: "thinking", thinking: "hidden" });
        stream.push({ type: "done", reason: "stop", message: final });
        assert.deepEqual(await first, { kind: "done", text: "Visible!" });

        // A provider is free to transform its own input. The next attempt must
        // still start from the original background and the controller's history.
        context.messages[1].content = "Mutated by sender";
        model.input.length = 0;
        f.host.auth = async () => ({ ok: true, apiKey: "rotated" });
        const second = lease.respond(request({ history: [{ question, answer: "Visible!" }] }));
        await tick();
        assert.equal(f.authCalls.length, 2);
        assert.equal(f.calls.length, 2);
        const next = f.calls[1];
        assert.equal(next.options.apiKey, "rotated");
        assert.equal(next.options.sessionId, options.sessionId);
        assert.deepEqual(next.model.input, ["text"]);
        assert.equal(next.context.messages[1].content, "Background");
        assert.equal(next.context.messages.at(-3)?.content, question);
        assert.deepEqual(next.context.messages.at(-2)?.content, [{ type: "text", text: "Visible!" }]);
        assert.deepEqual(next.context.messages.at(-1)?.content, [notice, { type: "text", text: "Now?" }]);
        assert.equal(JSON.stringify(next.context).split(notice.text).length, 2);
        next.stream.push({ type: "done", reason: "stop", message: assistant("Second") });
        assert.deepEqual(await second, { kind: "done", text: "Second" });
    } finally {
        await f.cleanup();
    }
});

test("BTW: a tool event or terminal call stops the request; errors and overflow never retry", async t => {
    const f = await fixture(t);
    try {
        const lease = f.open();
        assert.ok(lease);
        const deltas: string[] = [];
        async function answer(push: (call: Call) => void, kind: "failed" | "too-long" | "cancelled") {
            const before = f.calls.length;
            const result = lease!.respond(request({ onDelta: text => deltas.push(text) }));
            await tick();
            const call = f.calls[before];
            assert.deepEqual(call.context.messages.map(message => message.role), ["user", "assistant", "user"]);
            push(call);
            assert.deepEqual(await result, { kind });
            assert.equal(f.calls.length, before + 1);
            assert.equal(f.authCalls.length, before + 1);
            assert.ok(call.options.signal?.aborted);
        }
        await answer(({ stream }) => {
            const partial = assistant("", "pending");
            stream.push({ type: "toolcall_start", contentIndex: 0, partial });
            stream.push({ type: "text_delta", contentIndex: 1, partial, delta: "late" });
        }, "failed");
        await answer(({ stream }) => {
            const message = assistant("Not a valid answer");
            message.content.push({ type: "toolCall", id: "call", name: "run", arguments: {} });
            stream.push({ type: "done", reason: "stop", message });
        }, "failed");
        await answer(({ stream }) => {
            stream.push({ type: "done", reason: "toolUse", message: assistant("", "toolUse") });
        }, "failed");
        await answer(({ stream }) => {
            const error = { ...assistant("", "error"), errorMessage: "secret from provider" };
            stream.push({ type: "error", reason: "error", error });
        }, "failed");
        await answer(({ stream }) => {
            const error = { ...assistant("", "error"), errorMessage: "input exceeds the context window" };
            stream.push({ type: "error", reason: "error", error });
        }, "too-long");
        await answer(({ stream, options, model }) => {
            options.onResponse?.({ status: 413, headers: {} }, model);
            stream.push({ type: "error", reason: "error", error: assistant("", "error") });
        }, "too-long");
        await answer(({ stream }) => {
            stream.push({ type: "error", reason: "aborted", error: assistant("", "aborted") });
        }, "cancelled");
        assert.deepEqual(deltas, []);
    } finally {
        await f.cleanup();
    }
});

test("BTW: trust, provider, route and authentication must still match at dispatch", async t => {
    const f = await fixture(t);
    try {
        const { host } = f;
        const lease = f.open();
        assert.ok(lease);
        for (const change of [{ current: false }, { authorized: false }, { extension: true }, { oauth: true }]) {
            const previous = { ...host };
            Object.assign(host, change);
            assert.deepEqual(await lease.respond(request()), { kind: "failed" });
            Object.assign(host, previous);
        }
        host.catalog.baseUrl = "https://elsewhere.invalid";
        assert.deepEqual(await lease.respond(request()), { kind: "failed" });
        assert.equal(f.authCalls.length, 0);
        host.catalog.baseUrl = host.selected.baseUrl;
        for (const auth of [
            { ok: false, error: "do not display" },
            { ok: true },
            { ok: true, apiKey: "synthetic", baseUrl: "https://elsewhere.invalid" },
            { ok: true, apiKey: "synthetic", headers: { "Session-Id": "main" } },
        ] satisfies Auth[]) {
            host.auth = async () => auth;
            assert.deepEqual(await lease.respond(request()), { kind: "failed" });
        }
        host.auth = async () => {
            host.catalog.id = "replaced";
            return { ok: true, apiKey: "synthetic" };
        };
        assert.deepEqual(await lease.respond(request()), { kind: "failed" });
        assert.equal(f.calls.length, 0);
        assert.equal(f.open(), undefined);
    } finally {
        await f.cleanup();
    }
});

test("BTW: abort frees the slot immediately; late auth and stream events cannot leak into a new turn", async t => {
    const f = await fixture(t);
    try {
        const lease = f.open();
        assert.ok(lease);
        const delayed = Promise.withResolvers<Auth>();
        const controller = new AbortController();
        f.host.auth = () => delayed.promise;
        const first = lease.respond(request({ signal: controller.signal }));
        assert.deepEqual(await lease.respond(request()), { kind: "failed" });
        controller.abort();
        f.host.auth = async () => ({ ok: true, apiKey: "fresh" });
        const deltas: string[] = [];
        const second = lease.respond(request({ onDelta: text => deltas.push(text) }));
        delayed.resolve({ ok: true, apiKey: "late" });
        assert.deepEqual(await first, { kind: "cancelled" });
        await tick();
        assert.equal(f.calls.length, 1);
        const { stream, options } = f.calls[0];
        assert.equal(options.apiKey, "fresh");
        f.revoked.abort();
        assert.deepEqual(await second, { kind: "cancelled" });
        assert.ok(options.signal?.aborted);
        stream.push({ type: "text_delta", contentIndex: 0, delta: "late", partial: assistant("") });
        stream.push({ type: "done", reason: "stop", message: assistant("late") });
        await tick();
        assert.deepEqual(deltas, []);
        lease.release();
        lease.release();
        assert.deepEqual(await lease.respond(request()), { kind: "cancelled" });
        assert.equal(f.open(), undefined);
        assert.equal(f.authCalls.length, 2);
    } finally {
        await f.cleanup();
    }
});
