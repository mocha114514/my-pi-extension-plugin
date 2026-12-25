import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { ModelsSimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import type { AgentSession, SessionBeforeCompactEvent, SessionBeforeTreeEvent } from "@earendil-works/pi-coding-agent";

test("Responses owners: shared SDK runtime, retries, summaries, warming and namesake disposal", async t => {
    const previous = process.env;
    const dir = join(process.cwd(), "vb-test", "responses-owner", randomUUID());
    await mkdir(dir, { recursive: true });
    process.env = {
        PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir, HOME: dir, USERPROFILE: dir,
        GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
    const sessions = new Set<AgentSession>();
    t.after(async () => {
        for (const session of sessions) session.dispose();
        process.env = previous;
        await rm(dir, { recursive: true, force: true });
        assert.equal(network.mock.callCount(), 0);
    });

    const sdk = await import("@earendil-works/pi-coding-agent");
    assert.equal(sdk.getAgentDir(), dir);
    const ai = await import("@earendil-works/pi-ai");
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const { loadExtensionFromFactory } = await import(new URL(
        "./core/extensions/loader.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
    ).href);
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    const original = Reflect.get(runtime, "prepareRequest");
    const model = runtime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(model);
    await runtime.setRuntimeApiKey(model.provider, "offline-openai");
    const provider = runtime.getProvider(model.provider);
    assert.ok(provider);

    // Use the real SDK, AgentSession, runner and request preparation. Stop at
    // the composed provider: never invoke a physical socket or a fetch adapter.
    const inbound = t.mock.method(runtime, "streamSimple");
    const sent: StreamOptions[] = [];
    let failNext = false;
    const respond: typeof provider.streamSimple = (physical, _context, options) => {
        sent.push(options ?? {});
        const stream = ai.createAssistantMessageEventStream();
        const message = {
            ...ai.fauxAssistantMessage("done"), api: physical.api, provider: physical.provider, model: physical.id,
        };
        if (failNext) {
            failNext = false;
            stream.push({ type: "error", reason: "error", error: {
                ...message, stopReason: "error", errorMessage: "503 Offline retry",
            } });
        } else {
            stream.push({ type: "done", reason: "stop", message });
        }
        stream.end();
        return stream;
    };
    t.mock.method(provider, "streamSimple", respond);

    const errors: string[] = [];
    const create = async (id: string, transport: boolean, tools: object) => {
        const models = [{ id: model.id, ws: transport, "openai-hosted-tools": tools }];
        await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { openai: { models } } }));
        const settingsManager = sdk.SettingsManager.inMemory({
            compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        });
        // Populate only the two inline factories. Do not run resource discovery.
        const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        const loaded = loader.getExtensions();
        const bus = sdk.createEventBus();
        for (const factory of [ws, hosted]) {
            loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime));
        }
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, modelRuntime: runtime, model, noTools: "all",
            sessionManager: sdk.SessionManager.inMemory(dir, { id }), settingsManager, resourceLoader: loader,
        });
        sessions.add(session);
        return { session, ready: session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) }) };
    };

    const send = async (options: ModelsSimpleStreamOptions) => {
        const result = await runtime.streamSimple(model, { messages: [] }, options).result();
        assert.equal(result.stopReason, "stop", result.errorMessage ?? "Offline stream failed");
        return sent.at(-1)!;
    };
    const policy = async (options: StreamOptions) => {
        const body = await options.onPayload?.({}, model) as { tools?: { type: string }[] } | undefined;
        return [!!options.fetch, ...(body?.tools ?? []).map(tool => tool.type)];
    };
    const anonymous = { onPayload: () => undefined };
    const a = await create("same", true, { web_search: true });
    await a.ready;
    await a.session.prompt("first");
    assert.deepEqual(await policy(await send(anonymous)), [true, "web_search"]);
    const first = inbound.mock.calls[0].arguments[2];
    assert.ok(first?.transformHeaders);

    // The second owner is visible even while its first rule file is loading.
    const b = await create("same", false, { web_search: true, image_generation: true });
    assert.deepEqual(await policy(await send(anonymous)), [false]);
    await b.ready;
    await b.session.prompt("second");
    const fromB = sent.at(-1)!;
    assert.deepEqual(await policy(fromB), [false, "web_search", "image_generation"]);
    failNext = true;
    const start = sent.length;
    await a.session.prompt("retry");
    assert.equal(sent.length, start + 2);
    const [failed, retried] = sent.slice(start);
    assert.notEqual(failed.signal, retried.signal);
    assert.deepEqual(await policy(failed), [true, "web_search"]);
    assert.deepEqual(await policy(retried), [true, "web_search"]);

    const warm = ai.getCacheWarmingRequestOptions(first, new AbortController().signal);
    assert.deepEqual(await policy(await send(warm)), [true]);
    assert.deepEqual(await policy(await send({ ...warm, transformHeaders: headers => headers })), [false]);
    assert.deepEqual(await policy(await send({ ...anonymous, sessionId: "same" })), [false]);

    const compact = new AbortController().signal;
    const tree = new AbortController().signal;
    await a.session.extensionRunner.emit({
        type: "session_before_compact", signal: compact, reason: "manual", branchEntries: [], willRetry: false,
        preparation: { messagesToSummarize: [], turnPrefixMessages: [] },
    } as unknown as SessionBeforeCompactEvent);
    await a.session.extensionRunner.emit({
        type: "session_before_tree", signal: tree,
        preparation: { entriesToSummarize: [], userWantsSummary: true },
    } as unknown as SessionBeforeTreeEvent);
    assert.deepEqual(await policy(await send({ sessionId: randomUUID(), signal: compact })), [true]);
    assert.deepEqual(await policy(await send({ sessionId: randomUUID(), signal: tree })), [true]);

    // A third runner with neither rule must not borrow either live route.
    const c = await create("off", false, {});
    await c.ready;
    await c.session.prompt("disabled");
    assert.deepEqual(await policy(sent.at(-1)!), [false]);
    // Even identical response/item IDs belong to separate SDK callbacks.
    // Disposing A must neither publish A's citation in B nor clear B's record.
    const cite = async (request: StreamOptions, url: string) => {
        assert.ok(request.onProviderStreamEvent);
        await request.onProviderStreamEvent({
            type: "response.output_item.done", response_id: "resp_shared",
            item: {
                type: "message", id: "msg_shared",
                content: [{
                    type: "output_text", text: "docs",
                    annotations: [{ type: "url_citation", url, text: "docs", start_index: 0, end_index: 4 }],
                }],
            },
        }, model);
    };
    await cite(fromB, "https://b.invalid/docs");
    await cite(retried, "https://a.invalid/docs");
    a.session.dispose();
    sessions.delete(a.session);
    const message = {
        ...ai.fauxAssistantMessage([{
            type: "text", text: "docs", textSignature: JSON.stringify({ v: 1, id: "msg_shared" }),
        }], { responseId: "resp_shared" }),
        api: model.api, provider: model.provider, model: model.id,
    };
    const answer = await b.session.extensionRunner.emitMessageEnd({ type: "message_end", message });
    assert.ok(answer?.role === "assistant" && answer.content[0]?.type === "text");
    assert.equal(answer.content[0].text, "[docs](https://b.invalid/docs)");
    assert.deepEqual(await policy(await send(warm)), [false]);
    assert.deepEqual(await policy(await send({ signal: compact })), [false]);
    await b.session.prompt("survivor");
    assert.deepEqual(await policy(sent.at(-1)!), [false, "web_search", "image_generation"]);
    b.session.dispose();
    sessions.delete(b.session);
    assert.equal(Reflect.get(runtime, "prepareRequest"), original);
    assert.deepEqual(errors, []);
});
