import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate } from "../request/offline.ts";

const endpoint = "https://fixture.invalid/v1";
const original = "gpt-5.4";
const target = "grok-4.3";

interface Post {
    model: string;
    input: unknown[];
    tool_choice?: string;
    include?: string[];
}

for (const native of [true, false]) {
    const scenario = native ? "native xAI reasoning" : "synthetic non-reasoning xAI control";
    test(`BTW refresh: ${scenario}`, async t => {
        const { root, dir, state } = isolate(t);
        const sdk = await import("@earendil-works/pi-coding-agent");
        const ai = await import("@earendil-works/pi-ai");
        const { BtwSession } = await import("../../../mpep/btw/core/session.ts");
        const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
        const { ResponsesSnapshots } = await import("../../../mpep/btw/request/snapshot.ts");
        const { createResponsesCapture } = await import("../../../mpep/btw/transport/capture.ts");
        const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
            "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
        const wire: Post[] = [];
        t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            const request = new Request(url, init);
            assert.equal(request.url, `${endpoint}/responses`);
            const post = await request.json() as Post;
            wire.push(post);
            const text = post.tool_choice === "none" ? "Side answer" : `Main ${wire.length}`;
            const frames = answer(`response_${wire.length}`, text).all;
            return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
                headers: { "Content-Type": "text/event-stream" },
            });
        });

        // Pi 1.11.0 has no non-reasoning xAI Responses catalog entry. Keep
        // the provider and ID identical and vary only that capability here.
        const modelOverrides = native ? undefined : { [target]: { reasoning: false } };
        state.models = JSON.stringify({ providers: {
            openai: { baseUrl: endpoint }, xai: { baseUrl: endpoint, modelOverrides },
        } });
        const runtime = await sdk.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
        });
        t.after(() => runtime.dispose());
        for (const provider of ["openai", "xai"]) await runtime.setRuntimeApiKey(provider, "sk-synthetic");
        const first = runtime.getModel("openai", original);
        const next = runtime.getModel("xai", target);
        assert.ok(first?.reasoning && first.api === "openai-responses" && first.baseUrl === endpoint);
        assert.ok(next && next.provider === "xai" && next.api === "openai-responses" && next.baseUrl === endpoint);
        assert.equal(next.reasoning, native);

        const manager = sdk.SessionManager.inMemory(dir);
        const settingsManager = sdk.SettingsManager.inMemory({
            compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        const loaded = loader.getExtensions();
        let capture: BtwCapture = () => undefined;
        let registry: ModelRegistry | undefined;
        const observer = (api: ExtensionAPI) => {
            bindBtwCapture(api, {
                bind(ctx, read) { registry = ctx.modelRegistry; capture = read; },
                reset() {}, dispose() {},
            });
        };
        loaded.extensions.push(await loadExtensionFromFactory(observer, dir, sdk.createEventBus(), loaded.runtime));
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, sessionManager: manager, settingsManager, resourceLoader: loader,
            modelRuntime: runtime, model: first, tools: [], thinkingLevel: "off",
        });
        const errors: string[] = [];
        t.after(() => {
            session.dispose();
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
        });
        await session.bindExtensions({ mode: "print", onError: error => errors.push(error.event) });
        assert.ok(registry);
        let settled = Promise.withResolvers<void>();
        const chat = new BtwSession(() => {
            if (chat.state.turns.length && !chat.state.generating) settled.resolve();
        });
        t.after(() => chat.dispose());
        const send = async () => {
            const count = wire.length;
            settled = Promise.withResolvers<void>();
            assert.ok(chat.send());
            await settled.promise;
            assert.equal(chat.state.turns.at(-1)?.outcome, "done");
            assert.equal(wire.length, count + 1);
            assert.equal(wire[count].tool_choice, "none");
            assert.equal(wire[count].include, undefined);
            return wire[count];
        };
        await session.prompt("Old main question");
        await chat.toggle(capture);
        assert.equal(chat.state.background, "ready");
        chat.setDraft("Old side question");
        assert.equal((await send()).model, original);
        chat.setDraft("Unsent draft");
        const saved = chat.state;

        // A switch alone leaves a mixed-model history. Use Pi's actual manual
        // compaction and another completed turn to obtain a verifiable sample.
        await session.setModel(next);
        await session.prompt("New model question");
        await session.compact();
        await session.prompt("After compaction");
        const projection = manager.buildSessionProjection();
        assert.ok(projection.entries.some(row => row.sourceEntry.type === "compaction"));
        assert.ok(projection.messages.every(message => message.role !== "assistant" || message.model === target));
        const reply = projection.messages.at(-1);
        assert.ok(reply?.role === "assistant" && reply.stopReason === "stop");
        assert.equal(wire.at(-1)?.model, target);
        assert.deepEqual(wire.at(-1)?.include, native ? ["reasoning.encrypted_content"] : undefined);

        // Observe, never fabricate, the snapshot delivered to the capture gate.
        const opens = t.mock.method(ResponsesSnapshots.prototype, "open");
        const auth = t.mock.method(registry, "getApiKeyAndHeaders");
        const count = wire.length;
        const confirm = t.mock.fn(() => true);
        const outcome = await chat.refresh(capture, confirm);
        const result = opens.mock.calls.at(-1)?.result;
        assert.ok(result?.ok && result.snapshot.hasPublicTail);
        assert.equal(result.snapshot.model.provider, "xai");
        assert.equal(result.snapshot.model.id, target);
        const fresh = new BtwSession();
        t.after(() => fresh.dispose());
        await fresh.toggle(createResponsesCapture({
            registry, revoked: new AbortController().signal, isProjectTrusted: () => true, open: () => result,
        }));
        assert.equal(wire.length, count);
        assert.equal(auth.mock.callCount(), 0);
        assert.deepEqual({ outcome, confirmations: confirm.mock.callCount(), fresh: fresh.state.background }, native
            ? { outcome: "unavailable", confirmations: 0, fresh: "unavailable" }
            : { outcome: "updated", confirmations: 1, fresh: "ready" });

        if (native) {
            assert.equal(chat.state, saved);
            assert.equal(chat.state.draft, "Unsent draft");
            assert.deepEqual(chat.state.turns, [{ question: "Old side question", answer: "Side answer", outcome: "done" }]);
            const post = await send();
            assert.equal(post.model, original);
            assert.match(JSON.stringify(post.input), /Old main question.*Old side question.*Side answer.*Unsent draft/);
            assert.doesNotMatch(JSON.stringify(post.input), /After compaction|New model question/);
        } else {
            assert.equal(chat.state.draft, "");
            assert.equal(chat.state.turns.length, 0);
            chat.setDraft("New side question");
            const post = await send();
            assert.equal(post.model, target);
            assert.match(JSON.stringify(post.input), /After compaction.*New side question/);
        }
    });
}
