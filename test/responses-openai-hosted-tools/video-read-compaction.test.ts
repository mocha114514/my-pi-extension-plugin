import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const threshold = 28_000;
const hot = 29_000;
type Step = "attach" | "metadata" | "lookup" | "finish";
interface Frame {
    type: string;
    tools?: object[];
    input: { type?: string; call_id?: string; content?: { type: string; video_id?: string }[] }[];
}

function videoId(frame: Frame) {
    return frame.input.flatMap(item => Array.isArray(item.content) ? item.content : [])
        .find(part => part.type === "input_video_reference")?.video_id;
}

function output(step: Step, frame: Frame, id: string) {
    if (step === "metadata") return {
        type: "video_metadata_call", execution: "client", id: "vm_1", call_id: "meta", video_id: videoId(frame),
    };
    if (step === "finish") return {
        type: "message", id: "msg_" + id, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Done", annotations: [] }],
    };
    return {
        type: "function_call", name: step === "attach" ? "attach_video" : "lookup",
        id: "fc_" + id, call_id: step, status: "completed",
        arguments: JSON.stringify(step === "attach" ? { path: "clip.mp4" } : {}),
    };
}

/** Pi owns the threshold decision, summary generation, tool loop and event order. */
async function fixture(t: TestContext, mode?: "terminate" | "revoke") {
    const dir = join(process.cwd(), "vb-test", "video-compaction-" + randomUUID());
    const previous = process.env;
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    const errors: string[] = [];
    const http = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP fallback"));
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
        assert.equal(http.mock.callCount(), 0);
        assert.deepEqual(errors, []);
    });

    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    assert.equal(sdk.getAgentDir(), dir);
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    t.after(() => modelRuntime.dispose());
    const base = modelRuntime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(base);
    const model = { ...base, baseUrl: "https://fixture.invalid/v1", contextWindow: 32_000, maxTokens: 2048 };
    await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");
    const settingsManager = sdk.SettingsManager.inMemory({
        cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
        compaction: { enabled: true, reserveTokens: model.contextWindow - threshold, keepRecentTokens: 4096 },
    });
    const probes: string[] = [];
    const media = await import("../../mpep/shared/media/index.ts");
    t.mock.method(media, "createMediaReader", () => ({
        async probe(file: string) {
            probes.push(file);
            return { durationSeconds: 3, width: 640, height: 360, sourceFps: 24, hasAudio: false };
        },
    }));
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { Type } = await import("typebox");
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);

    const frames: Frame[] = [];
    const steps: { step: Step; tokens: number }[] = [];
    let sequence = 0;
    let summaries = 0;
    class Socket extends EventEmitter {
        readonly platformSocket = this;
        readyState = 0;
        send(bytes: string) {
            const frame: Frame = JSON.parse(bytes);
            assert.equal(frame.type, "response.create");
            // The summarizer has no tools and must not spend a scripted agent response.
            const summary = !frame.tools?.length && !frame.input.some(item => item.type === "additional_tools");
            if (summary) summaries++;
            else frames.push(frame);
            const { step, tokens } = (!summary && steps.shift()) || { step: "finish", tokens: 180 };
            const id = "resp_" + ++sequence;
            const item = output(step, frame, id);
            const usage = { input_tokens: tokens - 20, output_tokens: 20, total_tokens: tokens };
            const emit = (event: object) => this.emit("message", JSON.stringify(event), false);
            emit({ type: "response.created", response: { id, status: "in_progress" } });
            emit({ type: "response.output_item.added", output_index: 0, item });
            emit({ type: "response.output_item.done", output_index: 0, item });
            emit({ type: "response.completed", response: { id, status: "completed", output: [item], usage } });
        }
        close(code = 1000) {
            if (this.readyState === 3) return;
            this.readyState = 3;
            this.emit("close", code, "");
        }
        terminate() { this.close(1006); }
    }
    t.mock.method(ResponsesWS.prototype as unknown as { _createSocket(): Socket }, "_createSocket", () => {
        const socket = new Socket();
        queueMicrotask(() => {
            socket.readyState = 1;
            socket.emit("open");
        });
        return socket;
    });

    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        if (args[0] === join(dir, "mpep-cache", "plugins.json")) {
            return JSON.stringify({ version: 1, enabled: { "responses-ws": true, "responses-openai-hosted-tools": true } });
        }
        return read(...args);
    });
    t.mock.method(fs.promises, "readFile", async (file: string) => {
        assert.equal(file, join(dir, "models.json"));
        const models = [{ id: model.id, ws: true, "openai-hosted-tools": { video_read: true } }];
        return JSON.stringify({ providers: { openai: { models } } });
    });
    syncBuiltinESMExports();

    const sessionManager = sdk.SessionManager.inMemory(dir);
    const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
    const loaded = resourceLoader.getExtensions();
    const bus = sdk.createEventBus();
    const hooks: { afterAttach?: (event: TurnEndEvent) => Promise<void> } = {};
    const observe = (pi: ExtensionAPI) => {
        pi.registerTool({
            name: "lookup", label: "Lookup", description: "Synthetic ordinary tool", parameters: Type.Object({}),
            async execute() {
                return { content: [{ type: "text", text: "found" }], details: {}, terminate: mode === "terminate" };
            },
        });
        pi.on("turn_end", async event => {
            if (event.toolResults[0]?.toolName === "attach_video") await hooks.afterAttach?.(event);
        });
    };
    for (const factory of [ws, hosted, observe]) {
        loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime));
    }
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, model, modelRuntime, sessionManager, resourceLoader, settingsManager,
        tools: ["attach_video", "lookup"],
    });
    t.after(() => session.dispose());
    await session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });

    const compact: string[] = [];
    const settled: boolean[] = [];
    session.subscribe(event => {
        if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
            errors.push(event.message.errorMessage ?? "Unexpected assistant error");
        }
        if (event.type === "compaction_end") {
            if (event.errorMessage) errors.push(event.errorMessage);
            const result = event.aborted ? "cancelled" : event.result ? "committed" : "failed";
            compact.push(event.reason + ":" + result);
        }
        if (event.type === "agent_settled") settled.push(event.aborted);
    });
    // Leave a summarizable prefix before the kept tail. A context edit invalidates
    // usage, so the revocation case must also exceed the threshold by text alone.
    await session.prompt(mode === "revoke" ? "old ".repeat(23_500) : "old");
    await session.prompt("tail ".repeat(4100));
    assert.equal(frames.length, 2);
    assert.deepEqual(compact, []);
    assert.deepEqual(settled, [false, false]);

    async function ask(...plan: (Step | [Step, number])[]) {
        const start = frames.length;
        for (const item of plan) {
            const [step, tokens] = typeof item === "string" ? [item, 180] as const : item;
            steps.push({ step, tokens });
        }
        await session.prompt("Inspect");
        assert.deepEqual(errors, []);
        return frames.slice(start);
    }
    return { session, ask, hooks, probes, compact, settled, summaries: () => summaries };
}

for (const boundary of ["attach", "metadata", "lookup"] as const) {
    test("video compaction: defer the threshold after " + boundary + " only until replay finishes", async t => {
        const f = await fixture(t);
        const steps: Step[] = ["attach", "metadata", "lookup"];
        const frames = await f.ask(...steps.map((step): [Step, number] => [step, step === boundary ? hot : 180]));
        assert.deepEqual(f.compact, ["threshold:cancelled"]);
        assert.equal(f.summaries(), 0);
        assert.equal(f.settled.at(-1), false);
        assert.equal(frames.length, 4);
        const id = videoId(frames[1]);
        assert.ok(id?.startsWith("vid_"));
        assert.equal(videoId(frames[3]), id);
        assert.deepEqual(frames[3].input.filter(item => item.type?.endsWith("_output")).map(item => item.call_id),
            ["attach", "meta", "lookup"]);
        assert.equal(f.probes.length, 2, "one attachment and one native probe");
        assert.equal(f.session.messages.at(-1)?.role, "assistant");
    });
}

for (const history of [false, true]) {
    test("video compaction: ordinary batch with " + (history ? "an idle grant" : "no video"), async t => {
        const f = await fixture(t);
        if (history) await f.ask("attach");
        const frames = await f.ask(["lookup", hot]);
        assert.equal(!!videoId(frames[0]), history);
        assert.deepEqual(f.compact, ["threshold:committed"]);
        assert.equal(f.summaries(), 1);
        assert.equal(frames.length, 2);
        assert.equal(f.settled.at(-1), false);
    });
}

test("video compaction: a revoked receipt cannot protect or continue a rewritten prefix", async t => {
    const f = await fixture(t, "revoke");
    f.hooks.afterAttach = async event => {
        f.session.sessionManager.appendContextEdit(event.toolResultEntryIds[0], { content: "edited" });
    };
    const frames = await f.ask(["attach", hot]);
    assert.deepEqual(f.compact, ["threshold:committed"]);
    assert.equal(f.settled.at(-1), true);
    assert.equal(frames.length, 1);
    assert.equal(f.probes.length, 1);
});

test("video compaction: a terminating ordinary tool ends replay and permits threshold compaction", async t => {
    const f = await fixture(t, "terminate");
    const frames = await f.ask("attach", "metadata", ["lookup", hot]);
    assert.equal(frames.length, 3);
    assert.deepEqual(f.compact, ["threshold:committed"]);
    assert.equal(f.settled.at(-1), false);
});

for (const reason of ["threshold", "overflow"] as const) {
    test("video compaction: completed replay allows " + reason + " compaction", async t => {
        const f = await fixture(t);
        const frames = await f.ask("attach", "metadata", ["finish", reason === "threshold" ? hot : 33_000]);
        assert.equal(frames.length, 3);
        assert.deepEqual(f.compact, [reason + ":committed"]);
        assert.equal(f.summaries(), 1);
        assert.equal(f.settled.at(-1), false);
    });
}

test("video compaction: manual compaction still aborts the active turn before summarizing", async t => {
    const f = await fixture(t);
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.hooks.afterAttach = () => {
        ready.resolve();
        return resume.promise;
    };
    const task = f.ask("attach");
    await Promise.race([ready.promise, task]);
    assert.ok(f.session.isStreaming, "attachment did not pause");
    const manual = f.session.compact();
    resume.resolve();
    const [frames] = await Promise.all([task, manual]);
    assert.equal(frames.length, 1);
    assert.equal(f.settled.at(-1), true);
    assert.deepEqual(f.compact, ["manual:committed"]);
    assert.equal(f.summaries(), 1);
    const next = await f.ask("finish");
    assert.equal(videoId(next[0]), undefined);
    assert.equal(f.settled.at(-1), false);
});
