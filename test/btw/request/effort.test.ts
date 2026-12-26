import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type {
    AssistantMessage, Model, SimpleStreamOptions, ThinkingLevel,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate } from "./offline.ts";

type Route = Model<"openai-responses">;
interface Body {
    input: Array<Record<string, unknown>>;
    reasoning?: { effort: string; summary?: string };
    include?: string[];
    tool_choice?: string;
    prompt_cache_key?: string;
}

interface Scenario {
    model?: Route;
    current?: ThinkingLevel;
    history?: Array<string | undefined>;
    signed?: boolean;
    call?: string;
    declaration?: "missing" | "late" | "replaced";
    apiKey?: string;
    layer?: Partial<SimpleStreamOptions>;
    change?: (body: Body) => void;
}

const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });
const lookup = {
    type: "function_call", id: "fc_a", call_id: "call_a", name: "lookup",
    arguments: JSON.stringify({ id: "example" }), status: "completed",
};
const receipt = { type: "function_call_output", call_id: "call_a", output: "only public output" };

function lookupFrames(id: string) {
    return [
        { type: "response.created", response: { id } },
        {
            type: "response.output_item.added", output_index: 0,
            item: { ...lookup, status: "in_progress", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: lookup.id, delta: lookup.arguments },
        { type: "response.function_call_arguments.done", output_index: 0, item_id: lookup.id, arguments: lookup.arguments },
        { type: "response.output_item.done", output_index: 0, item: lookup },
        { type: "response.completed", response: { id, status: "completed", output: [lookup] } },
    ];
}

const privateItem = {
    type: "reasoning", id: "rs_private", encrypted_content: "PRIVATE_CIPHER",
    summary: [{ type: "summary_text", text: "PRIVATE_SUMMARY" }],
};

test("BTW: verify Pi's per-request effort against the serialized Responses input", async t => {
    const { root, dir, state } = isolate(t);
    const { Type } = await import("typebox");
    const definition = { name: "lookup", description: "Offline", parameters: Type.Object({ id: Type.String() }) };
    const ai = await import("@earendil-works/pi-ai");
    const sdk = await import("@earendil-works/pi-coding-agent");
    const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-responses");
    const { observeMain } = await import("../../../mpep/btw/binding/observe.ts");
    const { ResponsesSnapshots } = await import("../../../mpep/btw/request/snapshot.ts");
    const { createResponsesCapture } = await import("../../../mpep/btw/transport/capture.ts");
    const endpoint = "https://fixture.invalid/v1";
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: join(dir, "models.json"), allowModelNetwork: false, refreshOnCreate: false,
    });
    t.after(() => {
        runtime.dispose();
        assert.equal(state.network, 0);
    });
    const registry = new sdk.ModelRegistry(runtime);
    await runtime.setRuntimeApiKey("openai", "sk-synthetic");
    const route = (id: string): Route => {
        const model = runtime.getModel("openai", id);
        assert.ok(model && model.api === "openai-responses" && model.baseUrl === endpoint);
        return model as Route;
    };
    const dynamic = route("gpt-6-luna");
    assert.equal(dynamic.compat?.supportsMidConvoEffort, true);
    const wire: Body[] = [];
    let issueLookup = false;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        assert.equal(request.method, "POST");
        const body = await request.json() as Body;
        wire.push(body);
        const id = `r_${wire.length}`;
        const frames = issueLookup ? lookupFrames(id) : answer(id, body.tool_choice === "none" ? "Side only" : "Main only").all;
        issueLookup = false;
        return new Response(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "Content-Type": "text/event-stream" },
        });
    });

    // Drive the real overlay and Pi encoder. A bad witness must invalidate only
    // BTW, not suppress, rewrite or retry the actual main request.
    async function send({ model = dynamic, current, history = [], signed, call, declaration, apiKey, layer, change }: Scenario) {
        const manager = sdk.SessionManager.inMemory(dir);
        const originalTool = declaration === "replaced" ? { ...definition, description: "Previous tool" } : definition;
        manager.appendMessage({
            role: "system", content: "Synthetic only", timestamp: 1,
            toolsAdded: call && declaration !== "late" && declaration !== "missing" ? [originalTool] : undefined,
        });
        for (const providerThinkingLevel of history) {
            manager.appendMessage({ role: "user", content: "Older question", timestamp: 2 });
            const content: AssistantMessage["content"] = [];
            if (signed) content.push({
                type: "thinking", thinking: "PRIVATE_SUMMARY", thinkingSignature: JSON.stringify(privateItem),
            });
            content.push({ type: "text", text: "Older answer" });
            if (call) content.push({
                type: "toolCall", name: "lookup", id: call,
                arguments: call.includes("|ctc_") ? {} : { id: "example" },
            });
            manager.appendMessage({
                ...ai.fauxAssistantMessage(content, { stopReason: call ? "toolUse" : "stop" }),
                api: model.api, model: model.id, provider: model.provider, providerThinkingLevel,
            });
            if (call) manager.appendMessage({
                role: "toolResult", toolName: "lookup", toolCallId: call, isError: false, timestamp: 3,
                content: [{ type: "text", text: "Public result" }],
            });
        }
        if (declaration === "late" || declaration === "replaced") {
            manager.appendMessage({
                role: "system", content: "Tool update", timestamp: 4, toolsAdded: [definition],
                toolsRemoved: declaration === "replaced" ? [{ name: "lookup" }] : undefined,
            });
        }
        manager.appendMessage({ role: "user", content: "Current question", timestamp: 5 });
        const signal = new AbortController().signal;
        const api: Pick<ExtensionAPI, "getAllTools" | "getActiveTools"> = {
            getActiveTools: () => call ? ["lookup"] : [],
            getAllTools: () => call ? [{
                ...definition, exposure: "direct",
                sourceInfo: { path: "<fixture>", source: "inline", scope: "temporary", origin: "top-level" },
            }] : [],
        };
        const ctx: Pick<ExtensionContext, "sessionManager" | "modelRegistry" | "model" | "signal" | "isProjectTrusted"> = {
            sessionManager: manager, modelRegistry: registry, model, signal, isProjectTrusted: () => true,
        };
        const observer = observeMain(api as ExtensionAPI, ctx as ExtensionContext);
        const raw = manager.buildSessionProjection().messages;
        observer.begin(raw);
        assert.ok(observer.overlay.matches(model));
        const context = ai.normalizeContext({ messages: sdk.convertToLlm(raw) });
        const original: SimpleStreamOptions = {
            signal, sessionId: manager.getSessionId(), maxRetries: 0, apiKey: apiKey ?? "sk-synthetic", reasoning: current,
            onPayload(payload) {
                observer.before(payload);
                if (change) change(payload as Body);
            },
        };
        const prepared = observer.overlay.apply(model, context, { ...original, ...layer }, original);
        const count = wire.length;
        const reply = await streamSimple(model, prepared.context, prepared.options).result();
        assert.equal(reply.stopReason, "stop");
        assert.equal(wire.length, count + 1);
        return { observer, body: wire[count], reply, raw, context, scope: { manager, registry, model, api, signal } };
    }

    for (const [label, current, history, expected] of [
        ["first high", "high", [], ["developer", "user", update("high")]],
        ["high to medium", "medium", ["high"], ["developer", "user", update("high"), "assistant", "user", update("medium")]],
        ["off to high", "high", [undefined], ["developer", "user", "assistant", "user", update("high")]],
        ["medium to off", undefined, ["medium"], ["developer", "user", "assistant", "user"]],
        ["unchanged", "medium", ["medium"], ["developer", "user", update("medium"), "assistant", "user", update("medium")]],
        ["still off", undefined, [undefined], ["developer", "user", "assistant", "user"]],
    ] satisfies Array<[string, ThinkingLevel | undefined, Scenario["history"], unknown[]]>) {
        await t.test(label, async () => {
            const { body, observer } = await send({ current, history });
            assert.deepEqual(body.input.map(item => item.role ?? item), expected);
            assert.deepEqual(body.reasoning, current ? { effort: "medium", summary: "auto" } : { effort: "none" });
            assert.equal(observer.open().ok, true);
        });
    }

    await t.test("clamp before mapping, and preserve each historical update even across equal levels", async () => {
        const model = { ...dynamic, thinkingLevelMap: { ...dynamic.thinkingLevelMap, low: "high", high: "low" } };
        const { body, observer } = await send({ model, current: "minimal", history: ["low", "low"] });
        assert.deepEqual(body.input.map(item => item.role ?? item), [
            "developer", "user", update("low"), "assistant", "user", update("low"), "assistant", "user", update("high"),
        ]);
        assert.equal(observer.open().ok, true);
    });

    await t.test("native exceptions never authorize fabricated updates", async () => {
        const official = { ...dynamic, baseUrl: "https://api.openai.com/v1" };
        for (const scenario of [
            { model: route("gpt-5.4"), current: "high" },
            { model: official, current: "high", apiKey: "synthetic-login" },
            { model: { ...dynamic, provider: "github-copilot" } },
            { model: route("gpt-6.3-astra") },
        ] satisfies Scenario[]) {
            const { body, observer } = await send({ ...scenario, history: ["medium"] });
            assert.deepEqual(body.input.map(item => item.role), ["developer", "user", "assistant", "user"]);
            assert.deepEqual(body.reasoning, scenario.current ? { effort: "high", summary: "auto" } : undefined);
            assert.equal(observer.open().ok, true);
            const forged = await send({ ...scenario, change: body => body.input.push(update("high")) });
            assert.equal(forged.observer.open().ok, false);
        }
        for (const scenario of [{ model: official }, { model: dynamic, apiKey: "synthetic-login" }]) {
            const { body, observer } = await send({ ...scenario, current: "high" });
            assert.deepEqual(body.input.at(-1), update("high"));
            assert.equal(observer.open().ok, true);
        }
    });

    await t.test("private history is checked in place but neither it nor pending arguments reach the side POST", async () => {
        const { body, observer, reply, scope } = await send({ current: "high", history: ["medium"], signed: true });
        assert.deepEqual(body.input.slice(2, 4), [update("medium"), privateItem]);
        const partial: AssistantMessage = {
            ...reply, stopReason: "pending", content: [
                { type: "text", text: "Visible" },
                { type: "toolCall", name: "lookup", id: "live", arguments: { key: "PRIVATE_DRAFT" } },
            ],
        };
        observer.update({
            type: "message_update", message: partial,
            assistantMessageEvent: { type: "text_delta", partial, contentIndex: 0, delta: "Visible" },
        });
        const capture = createResponsesCapture({ registry, isProjectTrusted: () => true, revoked: scope.signal, open: observer.open });
        const lease = await capture(scope.signal);
        assert.ok(lease);
        try {
            const count = wire.length;
            const result = await lease.respond({ question: "Side?", history: [], signal: scope.signal, onDelta() {} });
            assert.deepEqual(result, { kind: "done", text: "Side only" });
            assert.equal(wire.length, count + 1);
            const side = wire[count];
            assert.equal(side.tool_choice, "none");
            assert.deepEqual(side.reasoning, { effort: "none" });
            assert.equal(side.include, undefined);
            assert.equal(side.prompt_cache_key, body.prompt_cache_key);
            assert.match(JSON.stringify(side.input), /Older answer/);
            assert.match(JSON.stringify(side.input.at(-2)), /Visible/);
            assert.doesNotMatch(JSON.stringify(side), /PRIVATE_|rs_private|configuration_update|sk-synthetic|thinkingSignature|function_call/);
        } finally {
            lease.release();
        }
    });

    await t.test("a completed public call is replayable with or without updates; altered calls and results are not", async () => {
        const prior = { history: ["low"], call: "a|fc_old", signed: true };
        for (const current of ["high", undefined] as const) {
            const { observer, body } = await send({ ...prior, current });
            assert.equal(body.input.find(item => item.type === "function_call")?.arguments, lookup.arguments);
            const opened = observer.open();
            assert.ok(opened.ok);
            assert.doesNotMatch(JSON.stringify(opened.snapshot), /rs_private|PRIVATE_|thinkingSignature/);
        }
        const faults: Record<string, (item: Record<string, unknown>) => void> = {
            arguments: item => { item.arguments = JSON.stringify({ id: "rewritten" }); },
            result: item => { item.output = "Rewritten"; },
            incomplete: item => { item.status = "in_progress"; },
            identity: item => { item.call_id = "different"; },
            custom: item => { item.type = "custom_tool_call"; },
        };
        for (const [name, alter] of Object.entries(faults)) {
            const { observer } = await send({
                ...prior, current: "high",
                change(body) {
                    const type = name === "result" ? "function_call_output" : "function_call";
                    alter(body.input.find(item => item.type === type)!);
                },
            });
            assert.equal(observer.open().ok, false, name);
        }
    });

    await t.test("a changed level, position, count, structure, summary or private witness invalidates the sample", async () => {
        const faults: Record<string, (body: Body) => void> = {
            missing: b => { b.input.pop(); },
            stripped: b => { b.input = b.input.filter(item => item.type !== "configuration_update"); },
            extra: b => b.input.push(update("high")),
            swapped: b => { [b.input[2], b.input[6]] = [b.input[6], b.input[2]]; },
            moved: b => { [b.input[2], b.input[3]] = [b.input[3], b.input[2]]; },
            misplaced: b => { [b.input[5], b.input[6]] = [b.input[6], b.input[5]]; },
            old: b => { b.input[2] = update("high"); },
            guessed: b => { b.input[6] = update("medium"); },
            nested: b => { b.input[6].reasoning = { effort: "high", summary: "auto" }; },
            unknown: b => { b.input[6].extra = false; },
            baseline: b => { b.reasoning!.effort = "high"; },
            summary: b => { b.reasoning!.summary = "detailed"; },
            include: b => { b.include = []; },
            signature: b => { b.input[3].encrypted_content = "changed"; },
        };
        for (const [name, change] of Object.entries(faults)) {
            const { observer } = await send({ history: ["low"], current: "high", signed: true, change });
            assert.equal(observer.open().ok, false, name);
        }
    });

    // The first model response requests a real Pi tool round trip. Only the
    // provider is simulated; Pi owns argument parsing, execution and history.
    const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    for (const [prior, current] of [
        ["off", "off"], ["off", "high"], ["high", "medium"], ["medium", "medium"], ["medium", "off"],
    ] as const) {
        await t.test(`Pi executes lookup once; BTW preserves the public pair (${prior} to ${current})`, async t => {
            const manager = sdk.SessionManager.inMemory(dir);
            const settingsManager = sdk.SettingsManager.inMemory({
                compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
            });
            const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
            const loaded = loader.getExtensions();
            let capture: BtwCapture = () => undefined;
            const bind = (api: ExtensionAPI) => {
                bindBtwCapture(api, {
                    bind(_ctx, read) { capture = read; },
                    reset() {}, dispose() {},
                });
            };
            loaded.extensions.push(await loadExtensionFromFactory(bind, dir, sdk.createEventBus(), loaded.runtime));
            const executions: unknown[] = [];
            const { session } = await sdk.createAgentSession({
                cwd: dir, agentDir: dir, sessionManager: manager, settingsManager, resourceLoader: loader,
                modelRuntime: runtime, model: dynamic, thinkingLevel: prior, tools: ["lookup"],
                customTools: [{
                    ...definition, label: "Lookup",
                    async execute(id, args) {
                        executions.push([id, args]);
                        return { content: [{ type: "text", text: receipt.output }], details: { internal: "PRIVATE_DETAIL" } };
                    },
                }],
            });
            const errors: string[] = [];
            t.after(() => {
                issueLookup = false;
                session.dispose();
                assert.deepEqual(errors, []);
            });
            await session.bindExtensions({ mode: "print", onError: error => errors.push(error.event) });
            const start = wire.length;
            issueLookup = true;
            await session.prompt("First question");
            assert.equal(wire.length, start + 2);
            assert.deepEqual(executions, [["call_a|fc_a", { id: "example" }]]);
            if (prior !== current) session.setThinkingLevel(current);
            await session.prompt("Continue main thread");
            assert.equal(wire.length, start + 3);
            const main = wire[start + 2];
            const index = main.input.findIndex(item => item.type === "function_call");
            assert.ok(index >= 0);
            assert.deepEqual(main.input.slice(index, index + 2), [lookup, receipt]);
            const controls = current === "off" ? [] : [
                ...(prior === "off" ? [] : [update(prior), update(prior)]), update(current),
            ];
            assert.deepEqual(main.input.filter(item => item.type === "configuration_update"), controls);
            const before = JSON.stringify(manager.getBranch());
            const signal = new AbortController().signal;
            const lease = await capture(signal);
            assert.ok(lease);
            t.after(() => lease.release());
            const reply = await lease.respond({ question: "Side?", history: [], signal, onDelta() {} });
            assert.deepEqual(reply, { kind: "done", text: "Side only" });
            assert.equal(wire.length, start + 4);
            const side = wire[start + 3];
            const position = side.input.findIndex(item => item.type === "function_call");
            assert.deepEqual(side.input.slice(position, position + 2), [lookup, receipt]);
            assert.equal(side.tool_choice, "none");
            assert.equal(side.include, undefined);
            assert.deepEqual(side.reasoning, { effort: "none" });
            assert.equal(side.prompt_cache_key, main.prompt_cache_key);
            assert.doesNotMatch(JSON.stringify(side), /PRIVATE_|custom_tool_call|configuration_update/);
            assert.equal(JSON.stringify(manager.getBranch()), before);
            assert.equal(executions.length, 1);
        });
    }

    await t.test("missing, unsupported or overridden evidence cannot turn into a native request", async () => {
        const { scope, raw, context, body } = await send({ current: "high" });
        const source = new ResponsesSnapshots();
        const ticket = source.begin(scope, raw);
        assert.ok(ticket);
        assert.equal(source.observePost(ticket, {
            model: scope.model, context, signal: scope.signal, fetch: globalThis.fetch, decorated: false,
            url: `${endpoint}/responses`, method: "POST", body: JSON.stringify({ ...body, input: body.input.slice(0, -1) }),
        }), false);
        for (const scenario of [
            { current: "unknown" as ThinkingLevel },
            { current: "high", layer: { reasoning: "medium" } },
            { current: "high", layer: { apiKey: "other-synthetic" } },
            { current: "high", layer: { samplingParams: { reasoning: { effort: "medium", summary: "auto" } } } },
            { current: "high", history: ["unknown"] },
            { current: "high", history: ["minimal"] },
            { current: "high", history: ["none"] },
            { current: "high", history: ["low"], call: "a|ctc_old" },
            { history: ["low"], call: "a|ctc_old" },
            { current: "high", history: ["low"], call: "a|fc_old", declaration: "missing" },
            { current: "high", history: ["low"], call: "a|fc_old", declaration: "late" },
            { current: "high", history: ["low"], call: "a|fc_old", declaration: "replaced" },
            { change: b => { b.reasoning = { effort: "medium", summary: "auto" }; } },
            { change: b => { b.input.push(update("high")); } },
        ] satisfies Scenario[]) {
            const { observer } = await send(scenario);
            assert.equal(observer.open().ok, false);
        }
    });
});
