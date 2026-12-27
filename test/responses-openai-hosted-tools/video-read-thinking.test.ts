import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, normalize } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Pi from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

type Level = "off" | "low" | "high";
interface Item {
    type?: string;
    role?: string;
    id?: string;
    call_id?: string;
    reasoning?: { effort: string };
    content?: string | { type: string; video_id?: string; text?: string }[];
    output?: { audio?: { audio_url: string } };
}
interface Frame {
    input: Item[];
    reasoning: { effort: string; summary?: string };
}

const control = (item: Item) => item.type === "configuration_update";
const efforts = (frame: Frame) => frame.input.filter(control).map(item => item.reasoning?.effort);
const references = (frame: Frame) => frame.input.flatMap(item => Array.isArray(item.content) ? item.content : [])
    .filter(part => part.type === "input_video_reference");
const update = (effort: string) => ({ type: "configuration_update", reasoning: { effort } });

const faults = [
    "edit user", "revoke receipt", "fake switch", "remove history", "remove terminal", "remove all",
    "replace history", "replace terminal", "move history", "duplicate", "extra field", "invalid level",
    "drop source", "override source", "invalid source", "forge prior timeline",
] as const;
type Fault = typeof faults[number];
interface Scenario {
    history?: Level[];
    from?: Level;
    to?: Level;
    afterAttach?: boolean;
    fault?: Fault;
}

// Mutate Pi's actual payload in place, after the bridge saw it. A mode check
// alone cannot distinguish these changes from a genuine adapter transition.
function tamper(body: Frame, fault?: Fault) {
    const items = body.input;
    const index = items.findIndex(control);
    switch (fault) {
        case "fake switch":
            body.reasoning = { effort: "medium", summary: "auto" };
            items.splice(items.findIndex(item => item.id === "msg_1"), 0, update("high"));
            items.push(update("high"));
            break;
        case "remove history": items.splice(index, 1); break;
        case "remove terminal": items.pop(); break;
        case "remove all": body.input = items.filter(item => !control(item)); break;
        case "replace history": items[index].reasoning!.effort = "low"; break;
        case "replace terminal": items.at(-1)!.reasoning!.effort = "low"; break;
        case "move history": {
            const [old] = items.splice(index, 1);
            items.splice(items.findIndex(item => item.type === "function_call"), 0, old);
            break;
        }
        case "duplicate": items.splice(index, 0, update("high")); break;
        case "extra field": Object.assign(items[index], { injected: true }); break;
        case "invalid level": items[index].reasoning!.effort = "unknown"; break;
    }
}

function response(frame: Frame, n: number, prior: number) {
    if (n === prior + 1) return {
        type: "function_call", id: "fc_attach", call_id: "attach", name: "attach_video",
        status: "completed", arguments: JSON.stringify({ path: "clip.mp4" }),
    };
    if (n === prior + 2) return {
        type: "video_read_call", execution: "client", id: "vr_one", call_id: "read", status: "completed",
        video_id: references(frame)[0]?.video_id, start_seconds: 0, end_seconds: 0.02, modalities: ["audio"],
    };
    return {
        type: "message", id: "msg_" + n, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Answer " + n, annotations: [] }],
    };
}

async function exercise(t: TestContext, host: "bundle" | "dist", scenario: Scenario) {
    const { history = ["high"], from = "off", to = "high", afterAttach, fault } = scenario;
    const switchAfter = history.length + (afterAttach ? 1 : 2);
    const dir = join(process.cwd(), "vb-test", "thinking-" + randomUUID());
    const previous = process.env;
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", NO_PROXY: "*",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false",
    };
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
    });
    const raw: Frame[] = [];
    const sent: Frame[] = [];
    t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        const request = new Request(...args);
        assert.equal(request.url, "https://memory.invalid/v1/responses");
        const frame = await request.json() as Frame;
        const n = sent.push(frame);
        const item = response(frame, n, history.length);
        const id = "resp_" + n;
        const events = [
            { type: "response.created", response: { id, status: "in_progress" } },
            { type: "response.output_item.added", item, output_index: 0 },
            { type: "response.output_item.done", item, output_index: 0 },
            { type: "response.completed", response: { id, status: "completed", output: [item] } },
        ];
        return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    });
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const sdk: typeof Pi = await import(host === "bundle" ? new URL("./bundle/index.js", entry).href : entry);
    const ai = await import("@earendil-works/pi-ai");
    const { isReviewedModelCatalogVersion } = await import("../../mpep/shared/model-catalog-compat.ts");
    assert.ok(isReviewedModelCatalogVersion(sdk.VERSION), `Unreviewed Pi SDK: ${sdk.VERSION}`);
    assert.equal(sdk.getAgentDir(), dir);
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    t.after(() => modelRuntime.dispose());
    const base = modelRuntime.getModels("openai").find(m => m.id === "gpt-6-luna");
    assert.ok(base);
    const model = { ...base, baseUrl: "https://memory.invalid/v1" };
    await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");
    const settingsManager = sdk.SettingsManager.inMemory({
        cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false },
    });

    // Load the actual extension in Pi's own module graph. Only the media reader
    // is synthetic: no media files, subprocesses, or on-disk configuration.
    const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
    const data = wavFromPcm(Buffer.alloc(640, 9), 16000, 1);
    let probes = 0;
    let reads = 0;
    const reader = {
        async probe() {
            probes++;
            return { durationSeconds: 3, width: 640, height: 360, sourceFps: 24, hasAudio: true };
        },
        async readAudio() {
            reads++;
            return { startSeconds: 0, mimeType: "audio/wav", data };
        },
    };
    const key = "thinking-reader-" + randomUUID();
    Object.defineProperty(globalThis, key, { value: reader, configurable: true });
    t.after(() => { Reflect.deleteProperty(globalThis, key); });
    const root = join(process.cwd(), "mpep");
    const original = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof original>) => {
        const file = args[0];
        if (file === join(dir, "mpep-cache", "plugins.json")) {
            return JSON.stringify({ version: 1, enabled: { "responses-openai-hosted-tools": true } });
        }
        if (typeof file === "string" && normalize(file) === join(root, "shared", "media", "reader.ts")) {
            return "export function createReader() { return globalThis[" + JSON.stringify(key) + "]; }";
        }
        return original(...args);
    });
    t.mock.method(fs.promises, "readFile", async (file: string) => {
        assert.equal(file, join(dir, "models.json"));
        const models = [{ id: model.id, "openai-hosted-tools": { video_read: true } }];
        return JSON.stringify({ providers: { openai: { models } } });
    });
    syncBuiltinESMExports();

    const sessionManager = sdk.SessionManager.inMemory(dir);
    let receipt: string | undefined;
    let switched = false;
    const observe = (pi: Pi.ExtensionAPI) => {
        pi.on("turn_end", event => {
            if (event.toolResults[0]?.toolName === "attach_video") receipt = event.toolResultEntryIds[0];
            if (sent.length !== switchAfter || switched) return;
            switched = true;
            pi.setThinkingLevel(fault === "fake switch" ? "off" : to);
            if (fault === "edit user" || fault === "revoke receipt") {
                const first = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
                assert.ok(first && receipt);
                const edit: Pi.ContextEditEntryDraft = {
                    type: "context_edit", targetId: fault === "edit user" ? first.id : receipt,
                    replacement: { content: "edited" },
                };
                return { entries: [...event.entries, edit] };
            }
        });
        pi.on("context_with_system", event => {
            if (!switched || !["drop source", "override source", "invalid source"].includes(fault ?? "")) return;
            const level = fault === "drop source" ? undefined : fault === "override source" ? "low" : "unknown";
            return { messages: event.messages.map(m => m.role === "assistant" && m.responseId === "resp_1"
                ? { ...m, providerThinkingLevel: level } : m) };
        });
        pi.on("before_provider_request", event => {
            const body = event.payload as Frame;
            raw.push(structuredClone(body));
            // A forged earlier request can otherwise pre-seed exactly the
            // prefix that the adapter will genuinely restore on the next turn.
            if (fault === "forge prior timeline" && raw.length === switchAfter) {
                body.input.splice(body.input.findIndex(item => item.id === "msg_1"), 0, update("high"));
            }
            if (raw.length === switchAfter + 1) tamper(body, fault);
        });
    };
    const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager, extensionFactories: [observe],
    });
    const path = join(root, "responses-openai-hosted-tools", "index.ts");
    const loaded = await resourceLoader["loadFinalExtensionSet"]([path], undefined);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions[0].path, path);
    resourceLoader["extensionsResult"] = loaded;
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, model, modelRuntime, sessionManager, settingsManager, resourceLoader,
        tools: ["attach_video"],
    });
    t.after(() => session.dispose());
    const errors: string[] = [];
    await session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });
    for (const level of history) {
        session.setThinkingLevel(level);
        await session.prompt("Earlier " + level);
        const answer = session.messages.at(-1);
        assert.ok(answer?.role === "assistant");
        assert.equal(answer.providerThinkingLevel, level === "off" ? undefined : level);
    }
    session.setThinkingLevel(from);
    await session.prompt("Inspect the video");
    assert.deepEqual(errors, []);
    assert.ok(switched && receipt);
    const last = session.messages.at(-1);
    assert.ok(last?.role === "assistant");
    const prior = raw[switchAfter - 1];
    const next = raw[switchAfter];
    assert.ok(next);
    if (from === "off") {
        assert.deepEqual(prior.reasoning, { effort: "none" });
        assert.deepEqual(efforts(prior), []);
    }
    if (fault) {
        if (fault === "edit user" || fault === "revoke receipt") {
            const edit = sessionManager.getBranch().find(e => e.type === "context_edit");
            assert.ok(edit && JSON.stringify(edit.replacement).includes("edited"));
            assert.equal(edit.targetId === receipt, fault === "revoke receipt");
            assert.ok(JSON.stringify(next.input).includes("edited"));
        }
        assert.match(last.errorMessage ?? "", /history/);
        assert.equal(sent.length, switchAfter, "a rejected continuation must not reach fetch");
        assert.equal(probes, 1, "only the original attachment probe");
        assert.equal(reads, 0);
        return;
    }

    const restored = history.filter(level => level !== "off");
    const expected = to === "off" ? [] : [...restored, ...(from === "off" ? [] : [from]), to];
    assert.deepEqual(efforts(next), expected);
    if (from === "off" && to === "high" && history[0] === "high") {
        t.diagnostic("Pi restored " + JSON.stringify(efforts(next)) + " at " +
            next.input.flatMap((item, i) => control(item) ? [i] : []).join(", "));
    }
    const ordinary = prior.input.filter(item => !control(item));
    assert.deepEqual(next.input.filter(item => !control(item)).slice(0, ordinary.length), ordinary);
    assert.equal(last.stopReason, "stop", last.errorMessage ?? "Expected a completed video turn");
    assert.equal(sent.length, history.length + 3);
    assert.equal(reads, 1);
    const resumed = sent[switchAfter];
    assert.deepEqual(resumed.reasoning, next.reasoning);
    const invisible = !afterAttach && from !== "off" && to !== "off";
    assert.deepEqual(efforts(resumed), invisible ? [...expected.slice(0, -1), from, to] : expected);
    if (to !== "off") {
        assert.deepEqual(resumed.input.at(-1), update(to));
        for (const [i, level] of history.entries()) {
            const anchor = resumed.input.findIndex(item => item.id === "msg_" + (i + 1));
            assert.ok(anchor > 0);
            if (level === "off") assert.ok(!control(resumed.input[anchor - 1]));
            else assert.deepEqual(resumed.input[anchor - 1], update(level));
        }
    }
    const final = sent.at(-1)!;
    assert.equal(references(final).length, 1);
    const calls = final.input.filter(item => item.call_id);
    assert.deepEqual(calls.map(item => item.type), [
        "function_call", "function_call_output", "video_read_call", "video_read_call_output",
    ]);
    assert.equal(calls[3].output?.audio?.audio_url, "data:audio/wav;base64," + data.toString("base64"));
}

test("video thinking: only effective video rules trigger the early assistant scan", async t => {
    const previous = process.env;
    const dir = join(process.cwd(), "vb-test", "thinking-gate-" + randomUUID());
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false",
    };
    t.after(() => { process.env = previous; });
    t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
    const sdk = await import("@earendil-works/pi-coding-agent");
    const preferences = await import("../../mpep/manager/preferences.ts");
    const config = await import("../../mpep/responses-openai-hosted-tools/config.ts");
    t.mock.method(preferences, "isPluginEnabled", () => true);
    let document = "{}";
    const load = t.mock.method(config, "loadHostedToolsRules", async () => config.parseHostedToolsRules(document));
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const loader = new sdk.DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager: sdk.SettingsManager.inMemory(), extensionFactories: [hosted],
    });
    const loaded = await loader["loadFinalExtensionSet"]([], undefined);
    assert.deepEqual(loaded.errors, []);
    const { handlers, tools } = loaded.extensions[0];
    assert.ok(tools.has("attach_video"));

    // Call the registered hooks directly: Pi's context clone and the adapter
    // would also read thinkingSignature. Display projection only checks type.
    let reads = 0;
    const assistant = {
        role: "assistant", provider: "fixture", api: "openai-responses", model: "physical", stopReason: "stop",
        providerThinkingLevel: "high",
        content: [{ type: "thinking", thinking: "", get thinkingSignature() { reads++; return "opaque"; } }],
    };
    const marker = { role: "custom", customType: "mpep.video-continuation", content: [], display: false };
    const key = "openai-hosted-tools";
    async function scan(flags?: object, override?: boolean) {
        const models = [{ id: "physical", [key]: flags }];
        const modelOverrides = override === undefined ? {} : { physical: { [key]: { video_read: override } } };
        document = flags ? JSON.stringify({ providers: { fixture: { models, modelOverrides } } }) : "{}";
        const ctx = {
            sessionManager: sdk.SessionManager.inMemory(dir), modelRegistry: {}, signal: new AbortController().signal,
            model: { api: "pi-virtual", id: "selection" },
        };
        const emit = async (type: string) => {
            for (const fn of handlers.get(type) ?? []) await fn({ type, reason: "new" }, ctx);
        };
        await emit("session_start");
        await emit("agent_start");
        reads = 0;
        let messages = [assistant, marker];
        for (const fn of handlers.get("context_with_system") ?? []) {
            const result = await fn({ type: "context_with_system", messages }, ctx) as { messages?: typeof messages } | undefined;
            messages = result?.messages ?? messages;
        }
        assert.equal(messages.length, 1, "marker cleanup must run independently of effort capture");
        assert.equal(messages[0], assistant);
        await emit("agent_end");
        await emit("session_shutdown");
        return reads;
    }

    // One installed bridge must track successive rule loads, not the initial
    // empty rules, the virtual selection, a pending call or a previous grant.
    const counts = [
        await scan(),
        await scan({ web_search: true }),
        await scan({ image_generation: true }),
        await scan({ video_read: true }),
        await scan({ video_read: true, web_search: true }, false),
        await scan({ video_read: false }, true),
        await scan(),
    ];
    assert.equal(load.mock.callCount(), counts.length);
    t.diagnostic("effort block reads: " + counts.join("/"));
    assert.deepEqual(counts, [0, 0, 0, 1, 0, 1, 0]);
});

for (const host of ["bundle", "dist"] as const) {
    const cases: Record<string, Scenario> = {
        "off to high after attachment": { afterAttach: true },
        "off to high during native read": {},
        "mixed historical levels": { history: ["low", "off", "high"] },
        "no earlier effort": { history: ["off"] },
        "high to off": { from: "high", to: "off" },
        "unchanged off": { to: "off" },
        "unchanged high": { from: "high" },
    };
    for (const [name, scenario] of Object.entries(cases)) {
        test("video thinking (" + host + "): " + name, t => exercise(t, host, scenario));
    }
    for (const fault of faults) {
        const afterAttach = fault === "forge prior timeline";
        test("video thinking (" + host + "): reject " + fault, t => exercise(t, host, { fault, afterAttach }));
    }
}
