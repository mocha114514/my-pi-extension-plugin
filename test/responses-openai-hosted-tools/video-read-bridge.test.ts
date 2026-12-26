import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantMessage, Message, Model, StreamOptions } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { MediaReader, TrackReader } from "../../mpep/shared/media/types.ts" with { "resolution-mode": "import" };

// Deliberately loose at the wire boundary: installed Pi/SDK types have no native video items.
type Wire = Record<string, any>;
const model = {
    api: "openai-responses", provider: "fixture", id: "physical", input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as Model<string>;
const cwd = resolve("fictional-workspace");
const path = resolve(cwd, "clips", "private.mp4");
const active = "attach_video";
const attach = {
    type: "function_call", name: active, arguments: JSON.stringify({ path }),
    id: "fc_attach", call_id: "attach", status: "completed",
};
const ordinary = {
    type: "function_call", name: "lookup", arguments: "{}", id: "fc_lookup", call_id: "lookup", status: "completed",
};
const metadata = (video_id: string) => ({
    type: "video_metadata_call", id: "vm_1", call_id: "meta", execution: "client", video_id,
});
const read = (video_id: string) => ({
    type: "video_read_call", id: "vr_1", call_id: "read", execution: "client", video_id, status: "completed",
    start_seconds: 1, end_seconds: 2, modalities: ["frames"], frames: { fps: 1 }, compression: 0.05,
});
const search = { type: "web_search_call", status: "completed", id: "ws_1" };
const image = { type: "image_generation_call", status: "completed", id: "ig_1", result: "mock" };
const answer = {
    type: "message", role: "assistant", id: "msg_1", status: "completed",
    content: [{ type: "output_text", text: "Finished.", annotations: [] }],
};

/** Real Pi Responses parser and serializer; no provider, SDK client, media I/O or UI. */
async function fixture(injected?: MediaReader & Partial<TrackReader>) {
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const { AssistantMessageEventStream } = await import("@earendil-works/pi-ai/utils/event-stream");
    const { convertResponsesMessages, processResponsesStream } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
    const { createVideoReadBridge } = await import("../../mpep/responses-openai-hosted-tools/video-read/index.ts");
    const { installVideoTools } = await import("../../mpep/responses-openai-hosted-tools/video-tools.ts");
    const { injectHostedTools } = await import("../../mpep/responses-openai-hosted-tools/payload.ts");
    const { installDisplayProjection } = await import("../../mpep/responses-openai-hosted-tools/display-projection.ts");
    const handlers = new Map<string, ((event: Wire, ctx: Wire) => any)[]>();
    let tool: Wire;
    const selection = new Set([active, "lookup"]);
    const images = { blockImages: false };
    const pi = {
        getSettings: () => ({ images }),
        on(name: string, handler: (event: Wire, ctx: Wire) => any) {
            const list = handlers.get(name) ?? [];
            list.push(handler);
            handlers.set(name, list);
        },
        registerTool(value: Wire) { assert.equal(tool, undefined); tool = value; },
        getActiveTools: () => [...selection],
    } as unknown as ExtensionAPI;
    const flags = { video_read: true, web_search: true, image_generation: true };
    const enabled = (item?: { api: string; id: string }) => item?.api === model.api && flags.video_read;
    const videoTools = installVideoTools(pi, () => ({ forModel: m => ({ ...flags, video_read: enabled(m) }) }));
    const reads: string[] = [];
    const media: MediaReader & Partial<TrackReader> = injected ?? {
        async probe(file) {
            reads.push(`probe:${file}`);
            return { durationSeconds: 4, width: 640, height: 360, sourceFps: 30, hasAudio: false };
        },
        async readFrames(file) {
            reads.push(`frames:${file}`);
            return [{ timestampSeconds: 1, mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }];
        },
        async readAudio() { throw new Error("Unexpected audio"); },
    };
    installDisplayProjection(pi);
    const bridge = createVideoReadBridge(pi, { media, enabled, videoTools });
    const { SessionManager, convertToLlm } = await import("@earendil-works/pi-coding-agent");
    const manager = SessionManager.inMemory(cwd, { id: "one" });
    let owner = new AbortController();
    const ctx = {
        cwd, hasUI: false, model: { api: "pi-virtual", id: "virtual" },
        get signal() { return owner.signal; },
        sessionManager: manager,
        abort() { owner.abort(); },
    };
    async function emit(type: string, fields: Wire = {}): Promise<any> {
        let result;
        if (type === "session_before_compact") {
            fields = { preparation: { messagesToSummarize: [], turnPrefixMessages: [] }, ...fields };
        }
        for (const handler of handlers.get(type) ?? []) {
            const value = await handler({ type, ...fields }, ctx);
            if (value !== undefined) result = value;
            if (value?.messages) fields = { ...fields, messages: value.messages };
        }
        return result;
    }
    const initial = { role: "user" as const, content: "Analyze the clip.", timestamp: 1 };
    manager.appendMessage(initial);
    // Keep a separate request view: a hook can retain stale text after a session edit.
    const history: Wire[] = [initial];
    function refreshHistory() {
        history.splice(0, history.length, ...convertToLlm(manager.buildSessionProjection().messages));
    }
    const events: unknown[] = [];
    const tools = [{ type: "function", name: active }, { type: "function", name: "lookup" }];
    const original: StreamOptions = {
        get sessionId() { return manager.getSessionId(); },
        get signal() { return owner.signal; },
        async onPayload(payload) {
            await emit("before_provider_request", { payload });
            return injectHostedTools({ ...payload as object, originalHook: true }, flags);
        },
        onProviderStreamEvent(data) { events.push(data); },
        fetch: async () => assert.fail("Transport must never be called"),
    };
    let options: StreamOptions;
    let physical = model;
    async function request(route = model): Promise<Wire> {
        physical = route;
        const system = { role: "system", content: "Test", timestamp: 0, toolsAdded: tools };
        const messages = [system, ...history];
        const projected = (await emit("context_with_system", { messages }))?.messages ?? messages;
        assert.ok(projected.every((m: Wire) => m.role !== "custom"), "no scheduling markers reach Pi serialization");
        const context = normalizeContext({ messages: projected as Message[] });
        options = bridge.wrapOptions(route, original);
        const routed = videoTools.projectContext(route, context, options, options !== original);
        const input = convertResponsesMessages(route, routed, new Set([route.provider]));
        assert.equal(options.fetch, original.fetch);
        return await options.onPayload!({ model: route.id, stream: true, store: false, input, tools, include: ["web_search_call.action.sources"] }, route) as Wire;
    }
    let sequence = 0;
    async function reply(output: Wire[], terminal = "completed", snapshot = true) {
        const response = { id: `resp_${++sequence}`, status: terminal, output: snapshot ? output : undefined };
        async function* wire() {
            yield { type: "response.created", response: { id: response.id } };
            // Completion order is not call order. Pi must still get every event exactly once.
            for (const [output_index, item] of output.entries()) yield { type: "response.output_item.added", output_index, item };
            for (const [output_index, item] of [...output.entries()].reverse()) yield { type: "response.output_item.done", output_index, item };
            yield { type: `response.${terminal}`, response };
        }
        const message = {
            role: "assistant", api: physical.api, provider: physical.provider, model: physical.id, content: [], stopReason: "pending",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
        } as unknown as AssistantMessage;
        await processResponsesStream(wire() as never, message, new AssistantMessageEventStream(), physical, options);
        await emit("message_end", { message });
        history.push(message);
        return message;
    }
    async function finish(message: AssistantMessage, results: Wire[] = [], reorderIds = false) {
        const messageEntryId = manager.appendMessage(message);
        const toolResults = results.map(result => ({ isError: false, timestamp: sequence, ...result }));
        const toolResultEntryIds = toolResults.map(result => manager.appendMessage(result as Message));
        if (reorderIds) toolResultEntryIds.reverse();
        history.push(...toolResults);
        const result = await emit("turn_end", {
            message, messageEntryId, toolResults, toolResultEntryIds, entries: [], outcome: "completed",
            context: { canContinue: !!toolResults.length },
        });
        for (const entry of result?.entries ?? []) history.push({ ...entry, role: "custom" });
        return result;
    }
    async function fail(errorMessage = "503 Service Unavailable", omit = true) {
        const message = {
            role: "assistant", api: physical.api, provider: physical.provider, model: physical.id,
            stopReason: "error", errorMessage, content: [{ type: "text", text: "partial response" }],
        };
        await emit("message_end", { message });
        const id = manager.appendMessage(message as AssistantMessage);
        assert.equal(await emit("turn_end", {
            message, messageEntryId: id, toolResults: [], toolResultEntryIds: [], outcome: "error", entries: [],
        }), undefined);
        await emit("agent_end", { messages: [message] });
        // Pi retains the failed entry in the raw branch. Only its omission
        // is appended after agent_end; the next model projection excludes it.
        if (omit) manager.appendContextEdit(id, null);
    }
    async function invoke(id: string, file = path) {
        return tool.execute(id, { path: file }, owner.signal, undefined, ctx);
    }
    async function register() {
        await request();
        const message = await reply([attach]);
        const id = "attach|fc_attach";
        assert.equal(await emit("tool_call", { toolName: active, toolCallId: id, input: { path } }), undefined);
        const result = await invoke(id);
        assert.ok(!JSON.stringify(result).includes("private.mp4"));
        const { video_id } = JSON.parse(result.content[0].text);
        assert.match(video_id, /^vid_[a-f0-9-]+$/);
        const boundary = await finish(message, [{ role: "toolResult", toolCallId: id, toolName: active, ...result }]);
        assert.equal(boundary, undefined);
        return video_id as string;
    }
    async function start(id = manager.getSessionId()) {
        owner = new AbortController();
        if (id !== manager.getSessionId()) manager.newSession({ id });
        await emit("agent_start");
    }
    await emit("session_start");
    await start();
    return {
        images, request, reply, finish, fail, register, invoke, emit, start, bridge, original,
        flags, ctx, reads, events, history, manager, refreshHistory, selection, media,
    };
}

// Use the production reader, tool registration, session projection and guarded
// continuation. Only the binary lookup, filesystem and process outputs are synthetic.
async function versionedFixture(t: TestContext) {
    const { createReader } = await import("../../mpep/shared/media/reader.ts");
    const processes = await import("../../mpep/shared/media/ffmpeg/process.ts");
    const steps: string[] = [];
    const target = resolve(cwd, "original.mp4");
    const file = { target, dev: 1n, ino: 2n, size: 300n, mtimeNs: 4n, ctimeNs: 5n };
    const reader = createReader(async () => ({ ffprobe: "mock-probe", ffmpeg: "mock-decoder" }));
    const f = await fixture(reader);
    t.mock.method(fs, "realpath", async (input: string) => {
        assert.equal(input, path);
        steps.push("resolve");
        return file.target;
    });
    t.mock.method(fs, "lstat", async (input: string) => {
        assert.equal(input, file.target);
        return { ...file, isFile: () => true };
    });
    const probe = Buffer.from(JSON.stringify({
        format: { duration: "4" },
        streams: [
            { index: 0, codec_type: "video", width: 640, height: 360, avg_frame_rate: "30/1" },
            { index: 1, codec_type: "audio", sample_rate: "8000", channels: 1 },
        ],
    }));
    const controls = { changeAfter: "" };
    t.mock.method(processes, "runMediaProcess", async (binary: string, args: string[]) => {
        const stage = binary === "mock-probe" ? "probe" : args.includes("-vf") ? "frames" : "audio";
        steps.push(stage);
        assert.equal(args[args.indexOf("-i") + 1], target);
        if (stage === controls.changeAfter) file.ctimeNs++;
        if (stage === "frames") return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), stats: Buffer.from("1 1/1 4\n") };
        return { data: stage === "probe" ? probe : Buffer.alloc(200), stats: Buffer.alloc(0) };
    });
    const mixed = (id: string) => ({ ...read(id), modalities: ["frames", "audio"] });
    return { f, file, controls, steps, mixed };
}

test("video grants: the registered revision survives metadata, a mixed read and retry without duplicate probes", async t => {
    const { f, steps, mixed } = await versionedFixture(t);
    const id = await f.register();
    await f.request();
    await f.finish(await f.reply([metadata(id)]));
    const info = await f.request();
    assert.equal(info.input.at(-1).output.width, 640);
    assert.deepEqual(steps.splice(0), ["resolve", "probe", "resolve", "probe"]);
    await f.finish(await f.reply([mixed(id)]));
    const payload = await f.request();
    const { frames, audio } = payload.input.at(-1).output;
    assert.equal(frames[0].timestamp_seconds, 1);
    assert.match(audio.audio_url, /^data:audio\/wav/);
    assert.deepEqual(steps.splice(0), ["resolve", "probe", "frames", "audio"]);
    assert.doesNotMatch(JSON.stringify([f.history, payload]), /original\.mp4|mtimeNs|ctimeNs/);
    await f.fail();
    await f.start();
    assert.deepEqual(await f.request(), payload);
    assert.deepEqual(steps, []);
});

for (const change of ["overwrite", "retarget", "metadata", "revoked"]) {
    test(`video grants: reject ${change} before probing the new target`, async t => {
        const { f, file, steps, mixed } = await versionedFixture(t);
        const id = await f.register();
        await f.request();
        // Both calls are already on the wire. Once rejected, the second one
        // must not even resolve the path again in this same continuation.
        const calls = change === "metadata" ? [metadata(id)] : [
            mixed(id), { ...read(id), id: "vr_2", call_id: "second" },
        ];
        await f.finish(await f.reply(calls));
        if (change === "retarget") file.target = resolve(cwd, "elsewhere.mp4");
        else if (change === "revoked") f.manager.appendContextEdit(receipts(f)[0].id, null);
        else file.mtimeNs++; // Same name, inode, size and media metadata.
        if (change === "metadata") await assert.rejects(f.request(), /Video unavailable/);
        else if (change === "revoked") await assert.rejects(f.request(), /history/);
        else {
            const results = (await f.request()).input.slice(-2);
            assert.deepEqual(results.map((item: Wire) => item.call_id), ["read", "second"]);
            for (const item of results) assert.match(item.output, /Video unavailable/);
            file.target = resolve(cwd, "original.mp4");
            file.mtimeNs = 4n;
            await f.finish(await f.reply([answer]));
            assert.deepEqual(references(await nextTurn(f)), []);
        }
        assert.deepEqual(steps, change === "revoked" ? ["resolve", "probe"] : ["resolve", "probe", "resolve"]);
    });
}

test("video grants: a wrapper losing the registration proof cannot issue an unversioned ID", async t => {
    const { f, steps } = await versionedFixture(t);
    const probe = f.media.probe;
    f.media.probe = (file, signal) => probe(file, signal);
    await assert.rejects(f.register(), /Cannot open this local video/);
    assert.deepEqual(steps, ["resolve", "probe"]);
});

for (const loss of ["reader", "proof"]) {
    test(`video grants: missing track ${loss} cannot downgrade a bound ID to path access`, async t => {
        const { f, steps } = await versionedFixture(t);
        const id = await f.register();
        await f.request();
        await f.finish(await f.reply([metadata(id)]));
        const tracks = f.media.readTracks!;
        f.media.readTracks = loss === "reader" ? undefined : async (...args) => {
            const { source, frames } = await tracks(...args);
            return { source, frames };
        };
        await assert.rejects(f.request(), /Video unavailable/);
        assert.deepEqual(steps, loss === "reader" ? ["resolve", "probe"] : ["resolve", "probe", "resolve", "probe"]);
    });
}

for (const phase of ["attach", "metadata", "probe", "frames", "audio"]) {
    test(`video grants: a revision change during ${phase} cannot publish a receipt or partial result`, async t => {
        const { f, controls, steps, mixed } = await versionedFixture(t);
        if (phase === "attach") {
            controls.changeAfter = "probe";
            await assert.rejects(f.register(), /Cannot open this local video/);
            assert.deepEqual(steps, ["resolve", "probe"]);
            return;
        }
        const id = await f.register();
        steps.length = 0;
        await f.request();
        await f.finish(await f.reply([phase === "metadata" ? metadata(id) : mixed(id)]));
        controls.changeAfter = phase === "metadata" ? "probe" : phase;
        if (phase === "metadata") await assert.rejects(f.request(), /Video unavailable/);
        else assert.equal(typeof (await f.request()).input.at(-1).output, "string");
        const stages = ["resolve", "probe", "frames", "audio"];
        assert.deepEqual(steps, stages.slice(0, stages.indexOf(controls.changeAfter) + 1));
    });
}

test("video: real Pi serialization from attachment through metadata, frames and final answer", async () => {
    const f = await fixture();
    const id = await f.register();
    const first = await f.request();
    assert.equal(first.originalHook, true);
    assert.equal(first.store, false);
    assert.deepEqual(first.include, ["web_search_call.action.sources", "reasoning.encrypted_content"]);
    assert.deepEqual(first.input.at(-1), { role: "user", content: [{ type: "input_video_reference", execution: "client", video_id: id }] });
    const output = [{ type: "reasoning", id: "rs_1", encrypted_content: "sealed", summary: [] }, metadata(id)];
    const message = await f.reply(output);
    assert.equal(message.stopReason, "stop");
    const result = await f.finish(message);
    assert.equal(result.continue, true);
    assert.deepEqual(result.entries, [{ type: "custom_message", customType: "mpep.video-continuation", content: [], display: false }]);
    assert.deepEqual(await f.emit("session_before_compact", { reason: "threshold" }), { cancel: true });
    assert.equal(await f.emit("session_before_compact", { reason: "manual" }), undefined);
    // Simulate a context_edit omitting Pi's thinking-only assistant. Wire replay
    // still needs the entire original output, including encrypted reasoning.
    f.history.splice(f.history.indexOf(message), 1);
    const next = await f.request();
    assert.deepEqual(next.input.slice(0, -1), [...first.input, ...output]);
    assert.equal(next.input.at(-1).type, "video_metadata_call_output");
    assert.equal(await f.emit("session_before_compact", { reason: "threshold" }), undefined);
    await f.finish(await f.reply([read(id)]));
    const last = await f.request();
    assert.deepEqual(last.input.slice(0, -1), [...next.input, read(id)]);
    assert.equal(last.input.at(-1).output.frames[0].timestamp_seconds, 1);
    assert.equal(await f.finish(await f.reply([answer])), undefined);
    assert.ok(!JSON.stringify(f.history).includes("base64"));
    assert.deepEqual(f.reads, [`probe:${path}`, `probe:${path}`, `probe:${path}`, `frames:${path}`]);
    await f.emit("agent_end");
    await f.start();
    const followUp = JSON.stringify(await f.request());
    assert.ok(followUp.includes(id) && followUp.includes("input_video_reference"));
    assert.ok(!followUp.includes("base64") && !followUp.includes("video_read_call_output"));
});

test("video: mixed native, hosted and ordinary calls replay once in wire order including queued input", async () => {
    const f = await fixture();
    const id = await f.register();
    const sent = await f.request();
    const output = [metadata(id), search, ordinary, image, read(id)];
    const before = f.events.length;
    const message = await f.reply(output);
    assert.equal(f.events.length - before, 2 + 2 * output.length);
    assert.equal(message.stopReason, "toolUse");
    assert.deepEqual(message.content.map(c => c.type), ["toolCall"]);
    assert.equal(await f.finish(message, [{
        role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup", content: [{ type: "text", text: "from Pi" }],
    }]), undefined);
    assert.equal(f.reads.length, 1, "do not decode if ordinary tools terminate the turn");
    f.history.push({ role: "user", content: "Follow-up", timestamp: 2 });
    const next = await f.request();
    assert.deepEqual(next.input.slice(0, -4), [...sent.input, ...output]);
    assert.deepEqual(next.input.slice(-4).map((x: Wire) => x.call_id ?? x.role), ["meta", "lookup", "read", "user"]);
    assert.deepEqual(next.input.at(-3), { type: "function_call_output", call_id: "lookup", output: "from Pi" });
    assert.equal(next.input.at(-1).content[0].text, "Follow-up");
});

test("video: restore signed citations and joined refusals, but never restore edited message text", async () => {
    const { CitationCollector } = await import("../../mpep/responses-openai-hosted-tools/citations.ts");
    for (const edit of [false, true]) {
        const f = await fixture();
        const id = await f.register();
        await f.request();
        const item = {
            ...answer, id: "msg_" + "x".repeat(65), phase: "commentary",
            content: [
                { type: "output_text", text: "See [1]", annotations: [
                    { type: "url_citation", url: "https://fixture.invalid/doc", start_index: 4, end_index: 7 },
                ] },
                { type: "refusal", refusal: " No more." },
            ],
        };
        const message = await f.reply([item, metadata(id)]);
        const collector = new CitationCollector();
        for (const event of f.events) collector.observe(event);
        const displayed = collector.apply(message);
        assert.ok(displayed);
        Object.assign(message, displayed);
        await f.finish(message);
        const previous = f.original.onPayload!;
        f.original.onPayload = async (payload, requested) => {
            const next = await previous(payload, requested) as Wire;
            const projected = next.input.find((entry: Wire) => entry.type === "message");
            assert.equal(projected.content[0].text, "See [1] No more.");
            if (edit) projected.content[0].text = "Edited by a request hook";
            return next;
        };
        if (edit) {
            await assert.rejects(f.request(), /history/);
            assert.deepEqual(f.reads, [`probe:${path}`]);
        } else {
            const next = await f.request();
            assert.deepEqual(next.input.at(-3), item);
            assert.equal(next.input.at(-1).type, "video_metadata_call_output");
        }
    }
});

test("video: done-only ordering, incomplete responses and normally terminated ordinary batches", async () => {
    const f = await fixture();
    const id = await f.register();
    await f.request();
    const output = [metadata(id), read(id)];
    await f.finish(await f.reply(output, "completed", false));
    const replay = await f.request();
    assert.deepEqual(replay.input.slice(-4, -2), output);
    assert.deepEqual(replay.input.slice(-2).map((item: Wire) => item.call_id), ["meta", "read"]);
    const count = f.reads.length;
    assert.equal(await f.finish(await f.reply([read(id)], "incomplete")), undefined);
    assert.equal(await f.emit("session_before_compact", { reason: "threshold" }), undefined);
    assert.equal(f.reads.length, count);

    const terminated = await fixture();
    const video = await terminated.register();
    await terminated.request();
    const message = await terminated.reply([ordinary, read(video)]);
    assert.equal(await terminated.finish(message, [{ toolCallId: "lookup|fc_lookup", role: "toolResult" }]), undefined);
    await terminated.emit("agent_end");
    assert.deepEqual(terminated.reads, [`probe:${path}`]);
});

test("video: sparse terminal reasoning preserves Pi's completed opaque fields on the stateless wire", async t => {
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const route: Model<"openai-responses"> = {
        ...model, api: "openai-responses", baseUrl: "https://fixture.invalid/v1", reasoning: true,
        contextWindow: 32000, maxTokens: 1024,
    };
    const f = await fixture();
    const id = await f.register();
    await f.emit("agent_end");
    await f.start();
    const summary = [{ type: "summary_text", text: "Public fixture summary" }];
    const items: Wire[] = [
        { type: "reasoning", id: "rs_a", status: "completed", summary },
        { type: "reasoning", id: "rs_b", summary: [] },
        { type: "reasoning", id: "rs_c", summary: [] },
        { type: "reasoning", id: "rs_d", summary: [] },
    ];
    // Only synthetic handles. A and B arrive on done, C only at completion,
    // and D never receives a completed handle. Added is not a replay source.
    const done = [
        { ...items[0], encrypted_content: "opaque-a" }, { ...items[1], encrypted_content: "opaque-b" },
        items[2], items[3], metadata(id),
    ];
    const output = [
        items[0], { ...items[1], encrypted_content: null },
        { ...items[2], encrypted_content: "opaque-c" }, items[3], metadata(id),
    ];
    const events = [
        ...items.map((item, output_index) => ({
            type: "response.output_item.added", output_index,
            item: { ...item, status: "in_progress", summary: [], encrypted_content: "partial" },
        })),
        ...done.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })).reverse(),
        { type: "response.completed", response: { id: "resp_sparse", status: "completed", output } },
    ];
    const before = f.events.length;
    const sent: Wire[] = [];
    const baseline: Wire[] = [];
    async function round(frames: Wire[]) {
        const messages = (await f.emit("context_with_system", { messages: f.history }))?.messages ?? f.history;
        const context = normalizeContext({ messages: messages as Message[] });
        return streamSimple(route, context, f.bridge.wrapOptions(route, {
            ...f.original, apiKey: "offline", maxRetries: 0,
            async onPayload(payload, requested) {
                baseline.push(structuredClone(payload) as Wire);
                return f.original.onPayload!(payload, requested);
            },
            async fetch(input, init) {
                sent.push(await new Request(input, init).json() as Wire);
                return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
                    headers: { "Content-Type": "text/event-stream" },
                });
            },
        })).result();
    }
    const first = await round(events);
    assert.equal(first.stopReason, "stop", first.errorMessage ?? "First response failed");
    await f.emit("message_end", { message: first });
    f.history.push(first);
    assert.equal((await f.finish(first)).continue, true);
    const reply = [
        { type: "response.output_item.done", output_index: 0, item: answer },
        { type: "response.completed", response: { id: "resp_answer", status: "completed", output: [answer] } },
    ];
    const last = await round(reply);
    assert.equal(last.stopReason, "stop", last.errorMessage ?? "Continuation failed");
    assert.deepEqual(last.content.filter(block => block.type === "text").map(block => block.text), ["Finished."]);
    assert.deepEqual(f.events.slice(before), [...events, ...reply]);
    assert.equal(sent[1].store, false);
    const fields = (body: Wire) => body.input.filter((item: Wire) => item.type === "reasoning");
    const expected = [done[0], done[1], output[2], items[3]];
    assert.deepEqual(fields(baseline[1]), expected);
    const count = (body: Wire) => fields(body).filter((item: Wire) => item.encrypted_content).length;
    t.diagnostic(`opaque fields: Pi=${count(baseline[1])}, continuation=${count(sent[1])}`);
    assert.deepEqual(fields(sent[1]), expected);
});

async function checkEffortSwitch(scenario: "off" | "forged" | "edited") {
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const route: Model<"openai-responses"> = {
        ...model, api: "openai-responses", baseUrl: "https://fixture.invalid/v1", reasoning: true,
        contextWindow: 32000, maxTokens: 1024, compat: { supportsMidConvoEffort: true },
    };
    const f = await fixture();
    const id = await f.register();
    await f.emit("agent_end");
    await f.start();

    // Let the installed adapter build both payloads, including providerThinkingLevel.
    // Replace only fetch: no credentials, service or real media are involved.
    const raw: Wire[] = [];
    const sent: Wire[] = [];
    async function round(reasoning: "high" | undefined, output: Wire[]) {
        const messages = (await f.emit("context_with_system", { messages: f.history }))?.messages ?? f.history;
        const context = normalizeContext({ messages: messages as Message[] });
        const options = f.bridge.wrapOptions(route, {
            ...f.original, reasoning, apiKey: "offline", maxRetries: 0,
            async onPayload(payload, requested) {
                raw.push(structuredClone(payload) as Wire);
                if (raw.length === 3) {
                    const next = payload as Wire;
                    if (scenario === "forged") {
                        next.reasoning = { effort: "none" };
                        next.input = next.input.filter((item: Wire) => item.type !== "configuration_update");
                    } else if (scenario === "edited") {
                        next.input.find((item: Wire) => item.role === "user").content[0].text = "changed";
                    }
                }
                return f.original.onPayload!(payload, requested);
            },
            async fetch(input, init) {
                sent.push(await new Request(input, init).json() as Wire);
                const response = { id: `resp_effort_${sent.length}`, status: "completed", output };
                const events = [
                    ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
                    { type: "response.completed", response },
                ];
                return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
                    headers: { "Content-Type": "text/event-stream" },
                });
            },
        });
        const message = await streamSimple(route, context, options).result();
        await f.emit("message_end", { message });
        f.history.push(message);
        return message;
    }

    const first = await round("high", [ordinary, metadata(id)]);
    assert.equal(first.providerThinkingLevel, "high");
    await f.finish(first, [{
        role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup", isError: false,
        content: [{ type: "text", text: "original result" }],
    }]);
    const second = await round("high", [read(id)]);
    assert.equal(second.stopReason, "stop", second.errorMessage ?? "Expected an intermediate video read");
    await f.finish(second);
    const last = await round(scenario === "forged" ? "high" : undefined, [answer]);
    if (scenario !== "off") {
        assert.match(last.errorMessage ?? "", /history/);
        assert.equal(sent.length, 2);
        assert.ok(!f.reads.some(entry => entry.startsWith("frames:")));
        return;
    }
    const update = (item: Wire) => item.type === "configuration_update";
    assert.equal(raw[1].input.filter(update).length, 2);
    assert.deepEqual(raw[2].reasoning, { effort: "none" });
    assert.deepEqual(raw[2].input, raw[1].input.filter((item: Wire) => !update(item)));
    assert.equal(last.stopReason, "stop", last.errorMessage ?? "Expected the final response");
    assert.deepEqual(sent[2].input.slice(0, -2), sent[1].input.filter((item: Wire) => !update(item)));
    assert.deepEqual(sent[2].input.slice(-2).map((item: Wire) => item.type), ["video_read_call", "video_read_call_output"]);
}

test("video: Pi turns off the entire effort timeline without changing ordinary history", () => checkEffortSwitch("off"));
test("video: a payload hook cannot fake the effort switch", () => checkEffortSwitch("forged"));
test("video: turning off effort does not allow edited history", () => checkEffortSwitch("edited"));

async function preparedRead() {
    const f = await fixture();
    const id = await f.register();
    await f.request();
    await f.finish(await f.reply([ordinary, read(id)]), [{
        role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup", content: [{ type: "text", text: "once" }],
    }]);
    const sent = await f.request();
    assert.equal(sent.input.at(-1).type, "video_read_call_output");
    return { f, sent, id };
}

test("video blockImages: deny complete frame calls, keep metadata and independent audio paired", async () => {
    const f = await fixture();
    f.images.blockImages = true;
    const id = await f.register();
    await f.request();
    const probe = f.media.probe;
    f.media.probe = async (...args) => ({ ...await probe(...args), hasAudio: true });
    const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
    let audioReads = 0;
    f.media.readAudio = async () => {
        audioReads++;
        return { startSeconds: 1, mimeType: "audio/wav", data: wavFromPcm(Buffer.alloc(200), 8000, 1) };
    };
    const mixed = { ...read(id), id: "vr_2", call_id: "mixed", modalities: ["audio", "frames"] };
    const audio = { ...read(id), id: "vr_3", call_id: "audio", modalities: ["audio"], frames: null };
    const calls = [read(id), mixed, metadata(id), audio];
    await f.finish(await f.reply(calls));
    const next = await f.request();
    assert.deepEqual(next.input.slice(-8, -4), calls);
    const results = next.input.slice(-4);
    assert.deepEqual(results.map((item: Wire) => item.call_id), calls.map(call => call.call_id));
    assert.ok(!f.reads.some(entry => entry.startsWith("frames:")));
    for (const result of results.slice(0, 2)) {
        assert.equal(result.type, "video_read_call_output");
        assert.equal(result.status, "completed");
        assert.match(result.output, /blockImages/);
    }
    assert.equal(results[2].output.has_audio, true);
    assert.match(results[3].output.audio.audio_url, /^data:audio\/wav;base64,/);
    assert.equal(audioReads, 1);
    assert.doesNotMatch(JSON.stringify(next), /image_url/);
});

for (const source of ["generated", "user", "ordinary tool"]) {
    test(`video blockImages: reject ${source} image history before reading any attachment`, async () => {
        const f = await fixture();
        const part = { type: "image", mimeType: "image/png", data: "AQID" };
        if (source === "user") f.history[0].content = [part];
        const id = await f.register();
        const sent = await f.request();
        const before = structuredClone(sent);
        if (source === "ordinary tool") {
            await f.finish(await f.reply([read(id), ordinary]), [{
                role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup", content: [part],
            }]);
        } else {
            await f.finish(await f.reply(source === "generated" ? [image, read(id)] : [read(id)]));
        }
        f.images.blockImages = true;
        await assert.rejects(f.request(), /blockImages/);
        assert.deepEqual(f.reads, [`probe:${path}`]);
        assert.deepEqual(sent, before);
    });
}

for (const continuation of ["next round", "agent retry"]) {
    test(`video blockImages: never reuse earlier frames on ${continuation}`, async () => {
        const { f, id } = await preparedRead();
        const reads = [...f.reads];
        if (continuation === "agent retry") {
            await f.fail();
            await f.start();
        } else {
            await f.finish(await f.reply([metadata(id)]));
        }
        f.images.blockImages = true;
        await assert.rejects(f.request(), /blockImages/);
        assert.deepEqual(f.reads, reads);
    });
}

test("video blockImages: recheck after asynchronous probe and before returning decoded data", async () => {
    for (const phase of ["probe", "decode"]) {
        const f = await fixture();
        const id = await f.register();
        await f.request();
        await f.finish(await f.reply([read(id)]));
        if (phase === "probe") {
            const probe = f.media.probe;
            f.media.probe = async (...args) => {
                const info = await probe(...args);
                f.images.blockImages = true;
                return info;
            };
            const next = await f.request();
            assert.ok(!f.reads.some(entry => entry.startsWith("frames:")));
            assert.match(next.input.at(-1).output, /blockImages/);
        } else {
            const decode = f.media.readFrames;
            f.media.readFrames = async (...args) => {
                const frames = await decode(...args);
                f.images.blockImages = true;
                return frames;
            };
            await assert.rejects(f.request(), /blockImages/);
        }
    }
});

test("video blockImages: copied tool outputs still check policy at serialization", async () => {
    const f = await fixture();
    const id = await f.register();
    await f.request();
    await f.finish(await f.reply([ordinary, metadata(id)]), [{
        role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup",
        content: [{ type: "image", mimeType: "image/png", data: "AQID" }],
    }]);
    const next = await f.request();
    const input = next.input.map((item: Wire) => Array.isArray(item.output)
        ? { ...item, output: [...item.output, { type: "input_audio", audio_url: "mock" }] }
        : item);
    assert.match(JSON.stringify(input), /input_image/);
    f.images.blockImages = true;
    assert.throws(() => JSON.stringify({ ...next, input }), /blockImages/);
});

test("video blockImages: Pi provider retry reserializes without another payload hook", async () => {
    const { normalizeContext, isRetryableAssistantError } = await import("@earendil-works/pi-ai");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const { f, sent } = await preparedRead();
    const route: Model<"openai-responses"> = {
        ...model, api: "openai-responses", baseUrl: "https://fixture.invalid/v1", contextWindow: 32000, maxTokens: 1024,
    };
    let attempts = 0;
    let hooks = 0;
    const reply = await streamSimple(route, normalizeContext({ messages: [] }), {
        apiKey: "offline", maxRetries: 1,
        onPayload() { hooks++; return sent; },
        async fetch(input, init) {
            attempts++;
            assert.match(await new Request(input, init).text(), /data:image\/jpeg/);
            f.images.blockImages = true;
            return new Response("busy", { status: 503, headers: { "retry-after-ms": "1" } });
        },
    }).result();
    assert.equal(hooks, 1);
    assert.equal(attempts, 1);
    assert.match(reply.errorMessage ?? "", /blockImages/);
    assert.equal(isRetryableAssistantError(reply), false);
});

test("video: Pi session retries reuse the exact mixed request without repeating tools or media reads", async () => {
    const { f, sent } = await preparedRead();
    const reads = [...f.reads];
    for (const error of ["503 Service Unavailable", "stream was interrupted"]) {
        await f.fail(error);
        await f.start();
        assert.deepEqual(await f.request(), sent);
        assert.deepEqual(f.reads, reads);
    }
    assert.equal(await f.finish(await f.reply([answer])), undefined);
});

test("video: never infer a retry from agent_start alone or replay into a changed request", async () => {
    for (const change of ["missing edit", "different target", "input", "model"]) {
        const { f } = await preparedRead();
        await f.fail("503 Service Unavailable", change !== "missing edit");
        if (change === "different target") Object.assign(f.manager.getLeafEntry()!, { targetId: "other" });
        if (change === "input") f.history[0].content = "rewritten";
        await f.start();
        await assert.rejects(f.request(change === "model" ? { ...model, id: "other" } : model), /history/);
    }
    for (const event of ["agent_settled", "cancel", "before_agent_start", "model_select"]) {
        const { f } = await preparedRead();
        await f.fail();
        if (event === "cancel") await f.emit("agent_settled", { aborted: true });
        else await f.emit(event, { aborted: false });
        await f.start();
        assert.doesNotMatch(JSON.stringify(await f.request()), /video_read_call_output|base64/);
    }
});

test("video: ordinary model switches re-arm attachment in the same loop; outstanding media aborts it", async () => {
    const f = await fixture();
    f.flags.video_read = false;
    const previousModel = { ...model, id: "previous" };
    await f.request(previousModel);
    const message = await f.reply([ordinary]);
    f.flags.video_read = true;
    await f.emit("model_select", { previousModel, model });
    await f.finish(message, [{
        role: "toolResult", toolName: "lookup", toolCallId: "lookup|fc_lookup", content: [{ type: "text", text: "done" }],
    }]);
    assert.equal(f.ctx.signal.aborted, false);
    const id = await f.register(); // No intervening agent_start.
    await f.request();
    await f.finish(await f.reply([read(id)]));
    await f.emit("model_select", { previousModel: model, model: previousModel });
    assert.equal(f.ctx.signal.aborted, true);
    assert.deepEqual(f.reads, [`probe:${path}`]);
});

test("video: nested physical tool permission, not virtual selection, UI or prompt text, controls attachment", async () => {
    const f = await fixture();
    await f.request();
    await f.reply([ordinary]);
    const nested = "lookup|fc_lookup/1";
    await assert.rejects(f.invoke(nested, "https://example.invalid/clip.mp4"));
    await assert.rejects(f.invoke(nested, "\\\\server\\share\\file.mp4"));
    await assert.rejects(f.invoke("other|fc_unknown"));
    f.flags.video_read = false;
    await assert.rejects(f.invoke(nested));
    f.flags.video_read = true;
    f.selection.delete(active);
    await assert.rejects(f.invoke(nested));
    f.selection.add(active);
    await f.invoke(nested);
    assert.deepEqual(f.reads, [`probe:${path}`]);
});

test("video: only finalized successful nested attachments grant reads", async () => {
    const parent = "lookup|fc_lookup";
    for (const outerFailed of [false, true]) {
        const f = await fixture();
        await f.request();
        const message = await f.reply([ordinary]);
        const calls = [
            { id: parent + "/1", name: active, status: "ok" },
            { id: parent + "/2", name: active, status: "error" },
            { id: parent + "/3", name: active, status: "unfinished" },
            { id: parent + "/4", name: "other", status: "ok" },
            { id: parent + "/6", name: "wrapper", status: "error" },
            { id: parent + "/6/1", name: active, status: "ok" },
        ];
        // The probe succeeded for each candidate, before Pi ran tool_result hooks.
        const ids: string[] = [];
        for (const suffix of ["/1", "/2", "/3", "/4", "/5", "/6/1"]) {
            const result = await f.invoke(parent + suffix);
            ids.push(JSON.parse(result.content[0].text).video_id);
        }
        await f.finish(message, [{
            role: "toolResult", toolName: "lookup", toolCallId: parent, isError: outerFailed,
            content: [{ type: "text", text: "handled" }], nestedCalls: { complete: false, calls },
        }]);
        const next = await f.request();
        const references = next.input.flatMap((item: Wire) => item.content ?? [])
            .filter((part: Wire) => part.type === "input_video_reference");
        assert.deepEqual(references.map((part: Wire) => part.video_id), outerFailed ? [] : [ids[0]]);
    }
});

function references(payload: Wire): string[] {
    return payload.input.flatMap((item: Wire) => item.content ?? [])
        .filter((part: Wire) => part.type === "input_video_reference")
        .map((part: Wire) => part.video_id);
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function receipts(f: Fixture) {
    return f.manager.getBranch().flatMap(entry => entry.type === "message" && entry.message.role === "toolResult"
        ? [{ id: entry.id, message: entry.message, parent: entry.parentId }]
        : []);
}

async function nextTurn(f: Fixture) {
    await f.emit("agent_end");
    f.manager.appendMessage({ role: "user", content: "Continue", timestamp: 10 });
    f.refreshHistory();
    await f.start();
    return f.request();
}

for (const keep of [true, false]) {
    test(`video grants: Pi compaction ${keep ? "retains the original receipt" : "leaves only a summary"}`, async () => {
        const f = await fixture();
        const id = await f.register();
        const [receipt] = receipts(f);
        assert.deepEqual(references(await f.request()), [id]);
        await f.finish(await f.reply([answer]));
        await f.emit("agent_end");
        f.manager.appendCompaction(`Attachment ${id}`, keep ? receipt.parent : null, 200, { receipt: receipt.message });
        await f.emit("session_compact");
        assert.ok(f.manager.getBranch().some(entry => entry.id === receipt.id));
        assert.equal(f.manager.buildSessionProjection().entries.some(entry => entry.sourceEntry.id === receipt.id), keep);
        f.manager.appendMessage({ role: "user", content: "Continue", timestamp: 10 });
        f.refreshHistory();
        await f.start();
        const payload = await f.request();
        assert.deepEqual(references(payload), keep ? [id] : []);
        assert.deepEqual(f.reads, [`probe:${path}`]);
        const call = await f.reply([read(id)]);
        if (keep) {
            await f.finish(call);
            assert.equal((await f.request()).input.at(-1).output.frames.length, 1);
        } else {
            await assert.rejects(f.finish(call), /history/);
            assert.deepEqual(f.reads, [`probe:${path}`]);
        }
    });
}

for (const edit of ["omit", "replace", "omit issuer"]) {
    test(`video grants: ${edit} cannot be undone by a same-ID tool copy or metadata`, async () => {
        const f = await fixture();
        const id = await f.register();
        const [receipt] = receipts(f);
        if (edit === "omit issuer") f.manager.appendContextEdit(receipt.parent!, null);
        else f.manager.appendContextEdit(receipt.id, edit === "omit" ? null : { content: "Removed" });
        f.manager.appendCustomEntry("receipt-copy", { video_id: id, ...receipt.message });
        f.manager.appendMessage(structuredClone(receipt.message));
        assert.deepEqual(references(await nextTurn(f)), []);
        // Editing the same text back cannot recreate a discarded in-memory grant.
        f.manager.appendContextEdit(receipt.id, { content: receipt.message.content });
        assert.deepEqual(references(await nextTurn(f)), []);
        assert.deepEqual(f.reads, [`probe:${path}`]);
    });
}

test("video grants: restoring omitted text before the next request cannot revive a grant", async () => {
    const f = await fixture();
    const id = await f.register();
    const [receipt] = receipts(f);
    const sent = await f.request();
    assert.deepEqual(references(sent), [id]);
    assert.doesNotThrow(() => JSON.stringify(sent));
    f.manager.appendContextEdit(receipt.id, null);
    f.manager.appendContextEdit(receipt.id, { content: structuredClone(receipt.message.content) });
    // Pi shows the latest edit, but restoring a copied string is not a new attachment.
    assert.throws(() => JSON.stringify(sent), /history/);
    assert.deepEqual(references(await nextTurn(f)), []);
    assert.deepEqual(f.reads, [`probe:${path}`]);
});

test("video grants: reordered result entries bind same-name calls to their own successful receipt", async () => {
    const f = await fixture();
    await f.request();
    const other = { ...attach, id: "fc_other", call_id: "other" };
    const message = await f.reply([attach, other]);
    const results = [];
    for (const toolCallId of ["attach|fc_attach", "other|fc_other"]) {
        results.push({ role: "toolResult", toolName: active, toolCallId, ...await f.invoke(toolCallId) });
    }
    await f.finish(message, results, true);
    const [left, right] = results.map(result => JSON.parse(result.content[0].text).video_id);
    const [first] = receipts(f);
    f.manager.appendContextEdit(first.id, null);
    const payload = await nextTurn(f);
    assert.deepEqual(references(payload), [right]);
    assert.ok(!references(payload).includes(left));
    assert.equal(f.reads.length, 2);
});

test("video grants: a nested success follows the outer result, not displayed video_id text", async () => {
    const f = await fixture();
    await f.request();
    const message = await f.reply([ordinary]);
    const parent = "lookup|fc_lookup";
    const child = `${parent}/1`;
    const result = await f.invoke(child);
    const { video_id } = JSON.parse(result.content[0].text);
    await f.finish(message, [{
        role: "toolResult", toolName: "lookup", toolCallId: parent, content: [{ type: "text", text: "handled" }],
        nestedCalls: { complete: true, calls: [{ id: child, name: active, status: "ok" }] },
    }]);
    assert.deepEqual(references(await nextTurn(f)), [video_id]);
    f.manager.appendContextEdit(receipts(f)[0].id, null);
    assert.deepEqual(references(await nextTurn(f)), []);
    assert.equal(f.reads.length, 1);
});

for (const phase of ["pending", "probe", "agent retry", "provider retry"]) {
    test(`video grants: revoke during ${phase} even if the request copy still matches`, async () => {
        const f = await fixture();
        const id = await f.register();
        const [receipt] = receipts(f);
        const revoke = () => f.manager.appendContextEdit(receipt.id, null);
        await f.request();
        await f.finish(await f.reply([read(id)]));
        if (phase === "probe") {
            const probe = f.media.probe;
            f.media.probe = async (...args) => {
                const info = await probe(...args);
                revoke();
                return info;
            };
        } else if (phase === "pending") {
            revoke();
        } else {
            const sent = await f.request();
            assert.match(JSON.stringify(sent), /data:image\/jpeg/);
            if (phase === "provider retry") {
                revoke();
                assert.throws(() => JSON.stringify(sent), /history/);
                return;
            }
            await f.fail();
            await f.start();
            revoke();
        }
        const before = [...f.reads];
        await assert.rejects(f.request(), /history/);
        assert.deepEqual(f.reads, phase === "probe" ? [...before, `probe:${path}`] : before);
    });
}

for (const change of ["none", "omit after probe", "omit after frames", "block after frames", "omit after audio"]) {
    test(`video tracks: production bridge forwards one guarded mixed read (${change})`, async () => {
        const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
        const f = await fixture();
        const id = await f.register();
        const [receipt] = receipts(f);
        await f.request();
        await f.finish(await f.reply([{ ...read(id), modalities: ["frames", "audio"] }]));
        const stages: string[] = [];
        const omit = () => f.manager.appendContextEdit(receipt.id, null);
        f.media.readTracks = async (file, select, signal) => {
            assert.ok(typeof file === "string", "the legacy registration keeps its path interface");
            stages.push("probe");
            const source = { ...await f.media.probe(file, signal), hasAudio: true };
            if (change === "omit after probe") omit();
            const selection = select(source);
            assert.deepEqual(selection.frames, { startSeconds: 1, endSeconds: 2, fps: 1 });
            assert.deepEqual(selection.audio, { startSeconds: 1, endSeconds: 2 });
            stages.push("frames");
            const frames = await f.media.readFrames(file, selection.frames!, signal);
            if (change === "omit after frames") omit();
            if (change === "block after frames") f.images.blockImages = true;
            selection.validateFrames?.(frames);
            stages.push("audio");
            const audio = { startSeconds: 1, mimeType: "audio/wav", data: wavFromPcm(Buffer.alloc(200), 8000, 1) };
            if (change === "omit after audio") omit();
            return { source, frames, audio };
        };
        if (change === "none") {
            const output = (await f.request()).input.at(-1).output;
            assert.match(output.audio.audio_url, /^data:audio\/wav/);
            assert.match(output.frames[0].image_url, /^data:image\/jpeg/);
        } else {
            await assert.rejects(f.request(), change === "block after frames" ? /blockImages/ : /history/);
        }
        const expected = change.endsWith("probe") ? ["probe"] : change.endsWith("frames")
            ? ["probe", "frames"] : ["probe", "frames", "audio"];
        assert.deepEqual(stages, expected);
        assert.equal(f.reads.filter(step => step.startsWith("probe:")).length, 2, "attachment plus one native probe");
    });
}

test("video: auxiliary requests, stale branches, shutdown and same-instance restart", async () => {
    const f = await fixture();
    await f.register();
    for (const options of [
        { ...f.original, disableContinuation: true }, { ...f.original, sessionId: "aux" },
        { ...f.original, onPayload: undefined }, { ...f.original, signal: new AbortController().signal },
    ]) assert.equal(f.bridge.wrapOptions(model, options), options);
    f.manager.resetLeaf();
    await assert.rejects(f.request(), /history/);
    await f.emit("session_shutdown", { reason: "fork" });
    await f.emit("session_start", { reason: "fork" });
    f.history.splice(1);
    await f.start("child");
    const fresh = await f.register();
    assert.ok(JSON.stringify((await f.request()).input.at(-1)).includes(fresh));
    await f.emit("session_tree");
    await f.start();
    assert.ok(!JSON.stringify(await f.request()).includes("input_video_reference"));
    f.bridge.dispose();
});

test("video: abort or refuse mismatched history, physical model and unregistered IDs before media access", async () => {
    for (const change of ["history", "model", "cancel", "foreign", "disabled"]) {
        const f = await fixture();
        const id = await f.register();
        await f.request();
        const message = await f.reply([read(change === "foreign" ? "../other.mp4" : id)]);
        if (change === "foreign") {
            await assert.rejects(f.finish(message), /history/);
        } else {
            await f.finish(message);
            if (change === "cancel") f.ctx.abort();
            if (change === "history") f.history[0].content = "unrelated";
            if (change === "disabled") f.flags.video_read = false;
            if (change === "cancel") assert.equal(f.bridge.wrapOptions(model, f.original), f.original);
            else await assert.rejects(f.request(change === "model" ? { ...model, id: "other" } : model), /history/);
        }
        assert.deepEqual(f.reads, [`probe:${path}`]);
    }
});
