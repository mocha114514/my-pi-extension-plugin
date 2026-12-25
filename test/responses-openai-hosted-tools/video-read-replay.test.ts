import assert from "node:assert/strict";
import test from "node:test";
import type {
    AssistantMessage, Message, Model, Tool, ToolResultMessage,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ConvertResponsesMessagesOptions } from "@earendil-works/pi-ai/api/openai-responses-shared" with { "resolution-mode": "import" };
import type { TurnEndEvent } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { MediaReader } from "../../mpep/shared/media/types.ts" with { "resolution-mode": "import" };
import type { Pending, VideoPayload } from "../../mpep/responses-openai-hosted-tools/video-read/replay.ts" with { "resolution-mode": "import" };

const model = {
    api: "openai-responses", provider: "fixture", id: "physical", input: ["text"], reasoning: true,
} as Model<string>;
const video = { type: "video_read", execution: "client" };
const sources = new Map([["vid", { path: "fixture.mp4" }]]);
const metadata = { type: "video_metadata_call", execution: "client", video_id: "vid", id: "vm_1", call_id: "meta" };
const metadataResult = {
    type: "video_metadata_call_output", execution: "client", call_id: "meta",
    output: { duration_seconds: 3, width: 640, height: 360, source_fps: 24, has_audio: false },
};
const search = {
    type: "function_call", name: "tool_search", call_id: "search", id: "fc_search",
    arguments: '{"query":"inspect"}', status: "completed",
};
const searchResult: ToolResultMessage = {
    role: "toolResult", toolCallId: "search|fc_search", toolName: "tool_search", isError: false,
    content: [{ type: "text", text: "Loaded inspect" }], timestamp: 4,
};
const tool = (name: string): Tool => ({ name, description: name, parameters: { type: "object" } });
const user = (content: string): Message => ({ role: "user", content, timestamp: 2 });
const effort = (value: string) => ({ type: "configuration_update", reasoning: { effort: value } });
const turn = (...toolResults: ToolResultMessage[]) => ({ toolResults }) as TurnEndEvent;
const history: Message[] = [
    { role: "system", content: "Instructions", toolsAdded: [tool("tool_search"), tool("old")], timestamp: 1 },
    user("Analyze the clip."),
];

function assistant(...content: AssistantMessage["content"]): AssistantMessage {
    return {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, providerThinkingLevel: "high",
        content, stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop", timestamp: 3,
        usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    };
}

const searched = assistant({ type: "toolCall", name: search.name, id: "search|fc_search", arguments: { query: "inspect" } });
const loaded: Message = { role: "system", content: "", toolsAdded: [tool("inspect")], timestamp: 5 };

/** Use Pi's actual prompt builder for both sides of the splice. No transport or decoder. */
async function fixture(options: ConvertResponsesMessagesOptions = {}) {
    const { normalizeContext } = await import("@earendil-works/pi-ai");
    const { prepareResponsesPrompt } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
    const { planContinuation, prepareVideoRequest } = await import("../../mpep/responses-openai-hosted-tools/video-read/replay.ts");
    let probes = 0;
    const reader: MediaReader = {
        async probe() {
            probes++;
            return { durationSeconds: 3, width: 640, height: 360, sourceFps: 24, hasAudio: false };
        },
        async readFrames() { throw new Error("Unexpected frame read"); },
        async readAudio() { throw new Error("Unexpected audio read"); },
    };
    function render(messages: Message[], level = "high"): VideoPayload {
        const { input, requestTools } = prepareResponsesPrompt(model, normalizeContext({ messages }), new Set([model.provider]), {
            ...options, configurationUpdateEffort: level,
        });
        return { model: model.id, stream: true, store: false, input, tools: [...requestTools, video] } as unknown as VideoPayload;
    }
    const send = (payload: VideoPayload, pending?: Pending, files = sources) =>
        prepareVideoRequest(payload, pending, files, reader, new AbortController().signal);
    return { render, send, planContinuation, probes: () => probes };
}

test("video replay: ordinary requests stay with Pi when no video is involved", async () => {
    const f = await fixture();
    const request = f.render(history);
    const { sent, payload } = await f.send(request, undefined, new Map());
    assert.equal(payload, request);
    assert.equal(f.planContinuation(sent, [search], [], turn(searchResult)), undefined);
    const next = f.render([...history, searched, searchResult, loaded]);
    assert.equal((await f.send(next, undefined, new Map())).payload, next);
    // An ID still registered from a previous prompt is not a native call.
    const followUp = await f.send(request);
    assert.equal(f.planContinuation(followUp.sent, [search], [], turn(searchResult)), undefined);
    assert.equal(f.probes(), 0);
});

for (const mode of ["top-level", "additional_tools", "tool_search_call"] as const) {
    test(`video replay: merge Pi's ${mode} loadout with mixed results exactly once`, async () => {
        const f = await fixture({
            supportsMidConvoSystemMessages: mode !== "top-level",
            supportsAdditionalTools: mode === "additional_tools",
            supportsToolSearch: mode === "tool_search_call",
        });
        const first = await f.send(f.render(history));
        const raw = [metadata, search];
        const pending = f.planContinuation(first.sent, raw, [], turn(searchResult));
        assert.ok(pending);
        const update: Message = mode === "tool_search_call" ? loaded : { ...loaded, toolsRemoved: [{ name: "old" }] };
        const messages = [...history, searched, searchResult, update, user("Also check the end.")];
        const next = f.render(messages, "low");
        const resultIndex = next.input.findIndex(item => item.type === "function_call_output");
        assert.ok(resultIndex > 0);
        const tail = next.input.slice(resultIndex + 1);
        if (mode === "top-level") {
            assert.deepEqual(next.tools.map(t => t.name ?? t.type), ["tool_search", "inspect", "video_read"]);
        } else {
            assert.ok(tail.some(item => item.type === mode));
        }
        const replay = await f.send(next, pending);
        assert.deepEqual(replay.payload.tools, next.tools);
        assert.deepEqual(replay.payload.input, [
            ...first.payload.input, ...raw, metadataResult,
            { type: "function_call_output", call_id: "search", output: "Loaded inspect" }, ...tail,
        ]);
        assert.deepEqual(replay.payload.input.at(-1), effort("low"));
        assert.equal(f.probes(), 1);

        if (mode !== "tool_search_call") return;
        // Pi folds earlier deferred loads away on removal. Neither a stale
        // declaration nor another invocation of the old search may reappear.
        const again = { ...metadata, id: "vm_2", call_id: "meta2" };
        const more = f.planContinuation(replay.sent, [again], [], turn());
        assert.ok(more);
        const removed = f.render([
            ...messages, assistant(), { role: "system", content: "", toolsRemoved: [{ name: "inspect" }], timestamp: 7 },
        ], "low");
        const last = await f.send(removed, more);
        assert.deepEqual(last.payload.tools.map(t => t.name ?? t.type), ["tool_search", "old", "video_read"]);
        assert.deepEqual(last.payload.input, [
            ...replay.payload.input.filter(item => item.type !== "tool_search_call" && item.type !== "tool_search_output"),
            again, { ...metadataResult, call_id: "meta2" }, effort("low"),
        ]);
        assert.equal(f.probes(), 2);
    });
}

test("video replay: invisible replies preserve the old effort and place queued users before the next effort", async () => {
    const f = await fixture();
    const first = await f.send(f.render(history));
    assert.deepEqual(first.payload.input.at(-1), effort("high"));
    const pending = f.planContinuation(first.sent, [metadata], [], turn());
    assert.ok(pending);
    const next = f.render([...history, assistant(), user("Steer"), user("Follow up")], "low");
    assert.deepEqual(next.input.slice(-3), [
        { role: "user", content: [{ type: "input_text", text: "Steer" }] },
        { role: "user", content: [{ type: "input_text", text: "Follow up" }] },
        effort("low"),
    ]);
    const replay = await f.send(next, pending);
    assert.deepEqual(replay.payload.input, [...first.payload.input, metadata, metadataResult, ...next.input.slice(-3)]);
    assert.equal(f.probes(), 1);
});

test("video replay: an omitted reasoning-only reply can move the terminal effort, not a visible reply's history", async () => {
    const f = await fixture();
    const first = await f.send(f.render(history));
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" };
    const pending = f.planContinuation(first.sent, [reasoning, metadata], [], turn());
    assert.ok(pending);
    const queued = user("Continue");
    const reply = assistant({ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) });
    const visible = f.render([...history, reply, queued]);
    const omitted = f.render([...history, queued]);
    const expected = [...first.payload.input, reasoning, metadata, metadataResult, ...omitted.input.slice(-2)];
    assert.deepEqual((await f.send(omitted, pending)).payload.input, expected);
    assert.deepEqual((await f.send(visible, pending)).payload.input, expected);
    const altered = visible.input.map(item => item.type === "reasoning" ? { ...item, id: "other" } : item);
    await assert.rejects(f.send({ ...visible, input: altered }, pending), /history/);
    await assert.rejects(f.send({ ...omitted, input: omitted.input.slice(1) }, pending), /history/);
    assert.equal(f.probes(), 2);
});

test("video replay: match Pi's normalized arguments, not raw JSON spelling or edited contents", async () => {
    const f = await fixture();
    const first = await f.send(f.render(history));
    const raw = { ...search, arguments: '{ "query": "a\nb", "limit": 1.0 }' };
    const pending = f.planContinuation(first.sent, [raw, metadata], [], turn(searchResult));
    assert.ok(pending);
    const reply = assistant({
        type: "toolCall", name: search.name, id: searchResult.toolCallId, arguments: { limit: 1, query: "a\nb" },
    });
    const next = f.render([...history, reply, searchResult]);
    const call = next.input.find(item => item.type === "function_call")!;
    const valid = call.arguments;
    for (const edited of ['{"limit":1,"query":"changed"}', "not json", undefined]) {
        call.arguments = edited;
        await assert.rejects(f.send(next, pending), /history/);
    }
    assert.equal(f.probes(), 0);
    call.arguments = valid;
    const replay = await f.send(next, pending);
    assert.deepEqual(replay.payload.input[first.payload.input.length], raw);
    assert.equal(f.probes(), 1);
});

test("video replay: keep function and grammar inputs and namespaces when item snapshots are sparse", async () => {
    const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
    const { processResponsesStream } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
    const { VideoStream } = await import("../../mpep/responses-openai-hosted-tools/video-read/replay.ts");
    const grammarToolInputProperties = new Map([["script", "code"]]);
    const f = await fixture({ grammarToolInputProperties });
    const first = await f.send(f.render(history));
    const fn = { ...search, arguments: "" };
    const custom = { type: "custom_tool_call", id: "ctc_1", name: "script", call_id: "script" };
    const code = "return 'ok';";
    const response = { id: "resp", status: "completed", output: [fn, custom, metadata] };
    const stream = new VideoStream();
    async function* events() {
        yield { type: "response.created", response: { id: response.id } };
        yield { type: "response.output_item.added", output_index: 0, item: { ...fn, namespace: "tools" } };
        yield { type: "response.output_item.added", output_index: 1, item: custom };
        yield { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"query":' };
        yield { type: "response.custom_tool_call_input.delta", output_index: 1, delta: "return" };
        yield { type: "response.custom_tool_call_input.done", output_index: 1, input: code };
        yield { type: "response.output_item.done", output_index: 1, item: { ...custom, namespace: "scripts" } };
        yield { type: "response.function_call_arguments.done", output_index: 0, arguments: search.arguments };
        yield { type: "response.output_item.done", output_index: 0, item: fn };
        yield { type: "response.output_item.done", output_index: 2, item: metadata };
        yield { type: "response.completed", response };
    }
    const message = assistant();
    await processResponsesStream(events() as never, message, createAssistantMessageEventStream(), {
        ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }, { grammarToolInputProperties, onProviderStreamEvent: data => stream.observe(data) });
    const result = { ...searchResult, toolName: custom.name, toolCallId: "script|ctc_1" };
    const event = { ...turn(searchResult, result), message };
    const pending = f.planContinuation(first.sent, stream.finish(event, true)!, [], event);
    assert.ok(pending);
    const next = f.render([...history, message, searchResult, result]);
    const grammar = next.input.find(item => item.type === "custom_tool_call")!;
    assert.equal(next.input.find(item => item.type === "function_call")?.namespace, "tools");
    assert.equal(grammar.namespace, "scripts");
    grammar.namespace = "other";
    await assert.rejects(f.send(next, pending), /history/);
    grammar.namespace = "scripts";
    assert.equal(grammar.input, code);
    grammar.input = "return 'edited';";
    await assert.rejects(f.send(next, pending), /history/);
    assert.equal(f.probes(), 0);
    grammar.input = code;
    const replay = await f.send(next, pending);
    const start = first.payload.input.length;
    assert.deepEqual(replay.payload.input.slice(start, start + 2), [
        { ...search, namespace: "tools" }, { ...custom, input: code, namespace: "scripts" },
    ]);
    assert.ok(!("namespace" in fn) && !("namespace" in custom));
    assert.equal(fn.arguments, "");
    assert.ok(!("input" in custom));
});

test("video replay: conflicting namespaces in a stream never grant a continuation", async () => {
    const { VideoStream } = await import("../../mpep/responses-openai-hosted-tools/video-read/replay.ts");
    const event = { ...turn(searchResult), message: searched };
    const initial = { ...search, namespace: "tools" };
    const changed = { ...search, namespace: "other" };
    for (const [done, final] of [[changed, search], [search, changed]]) {
        const stream = new VideoStream();
        stream.observe({ type: "response.output_item.added", output_index: 0, item: initial });
        stream.observe({ type: "response.output_item.done", output_index: 0, item: done });
        stream.observe({ type: "response.completed", response: { output: [final, metadata] } });
        assert.throws(() => stream.finish(event, true), /history/);
    }
});

test("video replay: reject changed history, calls, results and incomplete synthetic tool loads before reading", async () => {
    const f = await fixture({ supportsMidConvoSystemMessages: true, supportsToolSearch: true });
    const first = await f.send(f.render(history));
    const pending = f.planContinuation(first.sent, [search, metadata], [], turn(searchResult));
    assert.ok(pending);
    const next = f.render([...history, searched, searchResult, loaded], "low");
    const change = (type: string, fields: Record<string, unknown>) => ({
        ...next, input: next.input.map(item => item.type === type ? { ...item, ...fields } : item),
    });
    for (const invalid of [
        { ...next, model: "other" },
        { ...next, input: next.input.slice(1) },
        { ...next, tools: [...next.tools, { type: "web_search" }] },
        change("configuration_update", { reasoning: { effort: "medium" } }),
        change("function_call", { call_id: "other" }),
        change("function_call_output", { call_id: "other" }),
        change("tool_search_output", { call_id: "other" }),
        { ...next, input: next.input.filter(item => item.type !== "tool_search_output") },
        { ...next, input: next.input.slice(0, -1) },
    ]) await assert.rejects(f.send(invalid, pending), /history/);
    assert.equal(f.probes(), 0);
});
