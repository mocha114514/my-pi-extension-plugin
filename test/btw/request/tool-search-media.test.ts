import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
    AgentSession, ExtensionAPI, ToolInfo,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import type { MemoryTerminal } from "../../path-links/terminal.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, Socket, type Frame } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const id = "gpt-6-luna";
const reader = "media-reader";
const hosted = "responses-openai-hosted-tools";
const search = {
    type: "function_call", id: "fc_q", call_id: "call_q", name: "tool_search",
    arguments: JSON.stringify({ query: "geometry" }), status: "completed",
};

function invoke(key: string, call: typeof search): Frame[] {
    return [
        { type: "response.created", response: { id: key } },
        { type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: call.arguments },
        { type: "response.output_item.done", output_index: 0, item: call },
        { type: "response.completed", response: { id: key, status: "completed", output: [call] } },
    ];
}

interface Body {
    prompt_cache_key?: string;
    tools?: { type: string }[];
    input: Array<{
        type?: string;
        role?: string;
        output?: string;
        reasoning?: { effort: string };
        tools?: { type: string; name: string; description: string }[];
    }>;
}

async function outlets(t: TestContext, root: string, ws: boolean) {
    const wire: Body[] = [];
    const raw: string[] = [];
    const sessions: string[] = [];
    function reply(serialized: string, headers: Headers): Frame[] {
        raw.push(serialized);
        const body: Body = JSON.parse(serialized);
        assert.equal(headers.get("authorization"), "Bearer sk-synthetic");
        sessions.push(headers.get("session-id") ?? "");
        wire.push(body);
        const key = `r${wire.length}`;
        switch (wire.length) {
            case 1: return invoke(key, search);
            case 2: return answer(key, "Found geometry").all;
            case 5: return invoke(key, { ...search, id: "fc_m", call_id: "call_m", name: "math_demo", arguments: "{}" });
            case 6: return invoke(key, {
                ...search, id: "fc_u", call_id: "call_u", arguments: JSON.stringify({ query: "units" }),
            });
            case 7: return answer(key, "Found units").all;
            default: return answer(key, `Side answer ${wire.length - 2}`).all;
        }
    }
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        assert.equal(ws, false);
        assert.equal(request.url, `${endpoint}/responses`);
        assert.equal(request.method, "POST");
        const frames = reply(await request.text(), request.headers);
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            headers: { "Content-Type": "text/event-stream" },
        });
    });
    // The separately loaded extensions can use either SDK module format.
    const require = createRequire(join(root, "mpep/package.json"));
    const clients = new Set([
        require("openai/resources/responses/ws").ResponsesWS,
        (await import("openai/resources/responses/ws")).ResponsesWS,
    ]);
    type Client = { _wsOptions: Pick<RequestInit, "headers"> };
    for (const client of clients) {
        t.mock.method(client.prototype, "_createSocket", function (this: Client, url: URL) {
            assert.equal(ws, true);
            assert.equal(url.href, "wss://fixture.invalid/v1/responses");
            const headers = new Headers(this._wsOptions.headers);
            return new Socket(data => reply(data, headers));
        });
    }
    return { wire, sessions, raw };
}

// Dist shares this test's SDK identities. Exercise the public validator on
// detached copies; none of the rejected requests reach even the mock outlet.
async function rejectDrift(scope: SnapshotScope, raw: string) {
    const { inspectBranch } = await import("../../../mpep/btw/request/origin.ts");
    const { verifyCreate } = await import("../../../mpep/btw/request/evidence.ts");
    const { fingerprint } = await import("../../../mpep/btw/request/transcript.ts");
    const branch = scope.manager.buildSessionProjection();
    const active = scope.api.getActiveTools();
    const catalog = scope.api.getAllTools();
    const invalid = /Unverified BTW context/;
    const probe = (tools = catalog, names = active, projection = branch) => inspectBranch({
        ...scope, api: { getActiveTools: () => names, getAllTools: () => tools },
    }, projection);
    const { physical } = probe();
    const searchTool = catalog.find(t => t.name === "tool_search")!;
    const added = catalog.find(t => t.name === "math_demo")!;
    const replace = (entry: ToolInfo) => catalog.map(t => t.name === entry.name ? entry : t);
    for (const changed of [
        { ...searchTool, parameters: structuredClone(searchTool.parameters) },
        { ...searchTool, sourceInfo: { ...searchTool.sourceInfo, path: "builtin:tool_search" } },
        { ...searchTool, exposure: "direct" as const },
        { ...added, exposure: "direct" as const },
        { ...added, sourceInfo: { ...added.sourceInfo, path: "<sdk:other>" } },
        { ...added, parameters: { ...added.parameters, required: ["other"] } },
        { ...added, reachesTools: () => "all" as const },
    ]) assert.throws(() => probe(replace(changed)), invalid);
    assert.throws(() => probe([...catalog, added]), invalid);
    for (const names of [active.slice(0, -1), active.toReversed(), [...active, "other"], [...active, added.name]]) {
        assert.throws(() => probe(catalog, names), invalid);
    }
    for (const flag of ["supportsMidConvoSystemMessages", "supportsAdditionalTools"]) {
        const model = { ...scope.model, compat: { ...scope.model.compat, [flag]: false } };
        assert.throws(() => inspectBranch({ ...scope, model }, branch), invalid);
    }

    for (const fault of [
        "body", "section", "removal", "duplicate", "sampling", "order", "media moved", "media schema",
        "head capability", "folded", "not committed", "reader schema", "reader source",
        "result", "details", "error", "query", "early call", "wrong id", "shadow search", "shadow delta",
    ]) {
        const copy = structuredClone(branch);
        const [head, , assistant, result, delta] = copy.messages;
        assert.ok(head.role === "system" && head.toolsAdded && delta.role === "system" && delta.toolsAdded);
        assert.ok(assistant.role === "assistant" && result.role === "toolResult");
        const call = assistant.content[0];
        assert.ok(call.type === "toolCall");
        const video = head.toolsAdded.find(t => t.name === "attach_video")!;
        const media = head.toolsAdded.find(t => t.name === "read_media")!;
        let tools = catalog;
        switch (fault) {
            case "body": delta.content = "Injected"; break;
            case "section": delta.sections = { injected: "extra" }; break;
            case "removal": delta.toolsRemoved = [{ name: added.name }]; break;
            case "duplicate": delta.toolsAdded.push(head.toolsAdded[0]); break;
            case "sampling": delta.toolsAdded[0].constrainedSampling = false; break;
            case "order": head.toolsAdded.reverse(); break;
            case "head capability": head.toolsAdded[0].constrainedSampling = false; break;
            case "folded": {
                head.toolsAdded.push(...delta.toolsAdded);
                copy.messages.splice(4, 1);
                copy.entries.splice(copy.entries.findIndex(row => row.messages[0] === delta), 1);
                break;
            }
            case "not committed": {
                const row = copy.entries.find(row => row.messages[0] === delta)!;
                assert.ok(row.sourceEntry.type === "message");
                row.sourceEntry.message = structuredClone(delta);
                break;
            }
            case "reader schema": {
                media.parameters = { type: "object", properties: {} };
                tools = replace({ ...catalog.find(t => t.name === media.name)!, parameters: media.parameters });
                break;
            }
            case "reader source": {
                const entry = catalog.find(t => t.name === media.name)!;
                tools = replace({ ...entry, sourceInfo: { ...entry.sourceInfo, source: "sdk" } });
                break;
            }
            case "media moved":
                delta.toolsAdded.unshift(...head.toolsAdded.splice(head.toolsAdded.indexOf(video), 1));
                break;
            case "media schema": {
                video.parameters = { type: "object", properties: {} };
                tools = replace({ ...catalog.find(t => t.name === video.name)!, parameters: video.parameters });
                break;
            }
            case "result": result.content = [{ type: "text", text: "Loaded" }]; break;
            case "details": result.details = { loaded: ["other"] }; break;
            case "error": result.isError = true; break;
            case "query": call.arguments = { query: "units" }; break;
            case "early call": call.name = result.toolName = added.name; break;
            case "wrong id": call.id = result.toolCallId = "call_q|ctc_q"; break;
            case "shadow search": tools = replace({ ...searchTool, description: "Shadow" }); break;
            case "shadow delta": delta.toolsAdded[0].description = "Shadow"; break;
        }
        assert.throws(() => probe(tools, active, copy), invalid, fault);
    }

    // The last assistant answer is not part of its own input.
    const request = { ...physical, messages: physical.messages.slice(0, -1) };
    const verify = (body: string) => verifyCreate(scope.model, request, body, {
        hosted: true, native: false, decorated: true, beforeTools: fingerprint([]),
    }, { effort: { level: "high", signIn: false } });
    verify(raw);
    for (const fault of ["rehome", "reorder", "extra"]) {
        const body: Body = JSON.parse(raw);
        const first = body.input[0].tools!;
        if (fault === "rehome") first.push(...body.input[7].tools!.splice(0));
        if (fault === "reorder") first.reverse();
        if (fault === "extra") body.tools!.push({ type: "other" });
        assert.throws(() => verify(JSON.stringify(body)), invalid, fault);
    }
}

// Drive the actual overlay, including the second question. Compare the entire
// serialized request: no new tools or hosted suffix, no effort updates.
async function exercisePanel(
    terminal: MemoryTerminal, screen: () => string[], wire: Body[], ws: boolean, maxTokens: number,
) {
    const tui = await import("@earendil-works/pi-tui");
    const click = (label: string) => {
        const rows = screen();
        const y = rows.findIndex(line => line.includes(label));
        assert.ok(y >= 0, label);
        terminal.click(tui.visibleWidth(rows[y].split(label)[0]) + 3, y);
    };
    click("── btw");
    const waitFor = async (pattern: RegExp) => {
        for (let i = 0; i < 100; i++) {
            const view = screen().join("\n");
            assert.doesNotMatch(view, /No reliable context|暂无可靠背景/, `No reliable context; side sends: ${wire.length - 2}`);
            if (pattern.test(view)) return;
            await delay(5);
        }
        assert.fail(`Missing side-chat output: ${pattern}`);
    };
    await waitFor(/Ask a side question|在这里单独提问/);
    assert.equal(wire.length, 2);
    const main = wire[1];
    const prefix = main.input.filter(item => item.type !== "configuration_update" && item.type !== "reasoning");
    const input: unknown[] = [...prefix];
    const instruction = [
        "This is a separate quick Q&A. Use the preceding conversation only as background.",
        "Answer the side question directly. Do not continue the main task, use tools, or take actions.",
    ].join(" ");
    for (const [index, question] of ["First question", "Follow up"].entries()) {
        for (const key of question + "\r") terminal.input!(key);
        await waitFor(index ? /Side answer 2/ : /Side answer 1/);
        assert.equal(wire.length, 3 + index);
        const text = index ? "Side answer 1" : "Found geometry";
        input.push({
            type: "message", id: index ? "msg_pi_6" : "msg_pi_4", role: "assistant", status: "completed",
            content: [{ type: "output_text", text, annotations: [] }],
        }, {
            role: "user",
            content: (index ? [question] : [instruction, question]).map(text => ({ type: "input_text", text })),
        });
        const side = wire[2 + index];
        assert.deepEqual(side, {
            model: id, input, store: false, tool_choice: "none", reasoning: { effort: "none" },
            prompt_cache_key: main.prompt_cache_key, max_output_tokens: maxTokens,
            ...(ws ? { type: "response.create" } : { stream: true }),
        });
        assert.doesNotMatch(JSON.stringify(side), /custom_tool_call|sk-synthetic|input_audio|input_image/);
    }
    terminal.input!("\x1b");
    return { click, waitFor };
}

const cases: ["bundle" | "dist", boolean, string[]][] = [
    ["bundle", false, [reader]],
    ["bundle", false, [hosted]],
    ["bundle", false, [hosted, reader]],
    ["bundle", true, [hosted, reader]],
    ["dist", false, [hosted, reader]],
];

for (const [kind, ws, plugins] of cases) {
    test(`BTW: native Tool Search with ${plugins.join(" + ")} (${kind}, ${ws ? "WS" : "HTTP"})`, async t => {
        const { MemoryTerminal } = await import("../../path-links/terminal.ts");
        const { root, dir, state } = isolate(t);
        process.env.LANGUAGE = "en";
        const { wire, sessions, raw } = await outlets(t, root, ws);
        const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
        const pi = await import(pathToFileURL(join(dist, kind === "bundle" ? "bundle/index.js" : "index.js")).href);
        const ai = await import("@earendil-works/pi-ai");
        const tui = await import("@earendil-works/pi-tui");
        const { createChatViewport } = await import(pathToFileURL(join(dist, "modes/interactive/chat-viewport.js")).href);
        const { getMediaDeclaration } = await import("../../../mpep/media-reader/tool/definition.ts");
        const { convertResponsesTools } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
        assert.equal(pi.VERSION, "1.11.0");
        pi.initTheme("dark");
        state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
        const runtime = await pi.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
        });
        await runtime.setRuntimeApiKey("openai", "sk-synthetic");
        const model = runtime.getModel("openai", id);
        assert.equal(model.baseUrl, endpoint);
        state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint, models: [
            { id, ws, "openai-hosted-tools": { web_search: true, image_generation: true } },
        ] } } });
        const settingsManager = pi.SettingsManager.inMemory({
            compaction: { enabled: false }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const calls: string[] = [];
        let scope: SnapshotScope | undefined;
        const observer = (api: ExtensionAPI) => {
            api.on("session_start", (_, ctx) => {
                scope = {
                    api, manager: ctx.sessionManager, registry: ctx.modelRegistry, model,
                    signal: new AbortController().signal,
                };
            });
            api.on("tool_call", event => { calls.push(event.toolName); });
        };
        // Use Pi's per-entry Jiti loader, not a shared set of imported factories.
        const builtin = { name: "tool-search", factory: pi.createToolSearchExtension(), builtin: true, replaceable: true };
        const loader = new pi.DefaultResourceLoader({
            cwd: dir, agentDir: dir, settingsManager, extensionFactories: [builtin, observer],
        });
        const paths = [...(ws ? ["responses-ws"] : []), ...plugins, "btw"]
            .map(name => join(root, "mpep", name, "index.ts"));
        const loaded = await loader.loadFinalExtensionSet([...paths, "builtin:tool-search"]);
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, paths.length + 2);
        Object.assign(loader.getExtensions(), loaded);
        const services = {
            cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [],
        };
        const manager = pi.SessionManager.inMemory(dir);
        const execute = t.mock.fn(async () => ({ content: [{ type: "text", text: "Synthetic value" }], details: {} }));
        const deferred = [
            ["math_demo", "Synthetic arithmetic geometry"],
            ["unit_demo", "Synthetic units"],
        ];
        // Exercise an ordered multi-tool batch on the second transport.
        if (ws) deferred.push(["line_demo", "Synthetic shapes geometry"]);
        const customTools = deferred.map(([name, description]) => ({
            name, label: name, description, exposure: "deferred", parameters: { type: "object", properties: {} }, execute,
        }));
        const initial = ["read"];
        if (plugins.includes(hosted)) initial.push("attach_video");
        if (plugins.includes(reader)) initial.push("read_media");
        initial.push("tool_search");
        const { session }: { session: AgentSession } = await pi.createAgentSession({
            ...services, model, sessionManager: manager, thinkingLevel: "high",
            customTools,
        });
        const owner = new pi.AgentSessionRuntime(session, services, () => assert.fail("unexpected session"));
        const terminal = new MemoryTerminal(112, 36);
        const mode = new pi.InteractiveMode(owner, { terminal, tuiMode: "fullscreen" });
        // Mount only the in-memory view. Do not start the CLI or any OS integration.
        mode.renderer.copySelection = async () => true;
        mode.renderer.onRightClickPaste = mode.renderer.openUrl = () => {};
        mode.renderWidgets();
        const parts = {
            document: mode.documentContainer, pendingMessages: mode.pendingMessagesContainer, status: mode.statusContainer,
            widgetsAbove: mode.widgetContainerAbove, editor: mode.editorContainer, widgetsBelow: mode.widgetContainerBelow,
            footer: mode.footerContainer,
        };
        const view = createChatViewport(parts);
        mode.transcriptScrollView = view.transcript;
        mode.fullscreenLayoutRoot = view.root;
        mode.mountInteractiveTui(mode.renderer, Object.values(parts));
        mode.ui.setFocus(mode.editor);
        mode.ui.start();
        mode.isInitialized = true;
        mode.subscribeToAgent();
        const uiContext = mode.createExtensionUIContext();
        const errors: string[] = [];
        uiContext.confirm = async () => { errors.push("unexpected confirmation"); return false; };
        uiContext.notify = () => {};
        const screen = (): string[] => {
            mode.ui.renderNow();
            return mode.renderer.getScreenLines().map(tui.stripTerminalSequences);
        };
        try {
            await session.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e.event) });
            // An SDK allowlist would remove unselected deferred tools from the catalog.
            session.setActiveToolsByName(initial);
            await session.prompt("Find geometry");
            assert.deepEqual(errors, []);
            assert.ok(scope);
            assert.equal(wire.length, 2);
            const main = wire[1];
            const [head, , , result, delta] = scope.manager.buildSessionProjection().messages;
            assert.ok(head.role === "system" && head.toolsAdded && delta.role === "system" && delta.toolsAdded);
            assert.ok(result.role === "toolResult" && !result.isError);
            const discovered = ws ? ["math_demo", "line_demo"] : ["math_demo"];
            assert.deepEqual(result.details, { loaded: discovered });
            assert.deepEqual(head.toolsAdded.map(t => t.name), initial);
            assert.deepEqual(session.getActiveToolNames(), [...initial, ...discovered]);
            assert.deepEqual(delta.toolsAdded.map(t => t.name), discovered);
            const registered = scope.api.getAllTools().find(t => t.name === "tool_search");
            assert.equal(registered?.sourceInfo.path, "builtin:tool-search");

            const first = head.toolsAdded.filter(t => t.name !== "attach_video")
                .map(t => t.name === "read_media" ? getMediaDeclaration("basic") : t);
            const options = { supportsStrictMode: model.compat.supportsStrictMode };
            assert.deepEqual(main.input.map(item => item.type ?? item.role), [
                "additional_tools", "developer", "user", "configuration_update", "function_call",
                "function_call_output", "developer", "additional_tools", "configuration_update",
            ]);
            assert.deepEqual(main.input.slice(0, 4), wire[0].input);
            assert.deepEqual(main.input[0].tools, convertResponsesTools(first, options));
            assert.deepEqual(main.input[4], search);
            assert.deepEqual(main.input[5], {
                type: "function_call_output", call_id: search.call_id,
                output: [
                    ws ? "Loaded 2 tools. They are available from your next call:" :
                        "Loaded 1 tool. They are available from your next call:",
                    "- math_demo: Synthetic arithmetic geometry",
                    ...(ws ? ["- line_demo: Synthetic shapes geometry"] : []),
                ].join("\n"),
            });
            assert.deepEqual(main.input[7].tools, convertResponsesTools(delta.toolsAdded, options));
            const suffix = plugins.includes(hosted) ? ["web_search", "image_generation"] : [];
            assert.deepEqual(main.tools?.map(t => t.type) ?? [], suffix);
            assert.deepEqual(main.tools, wire[0].tools);
            assert.equal(main.input[8].reasoning?.effort, "high");
            const before = JSON.stringify(manager.getBranch());
            const panel = await exercisePanel(terminal, screen, wire, ws, model.maxTokens);
            assert.ok(sessions[2] && sessions[2] !== manager.getSessionId());
            assert.equal(sessions[3], sessions[2]);
            assert.equal(JSON.stringify(manager.getBranch()), before);
            assert.deepEqual(calls, ["tool_search"]);
            assert.equal(execute.mock.callCount(), 0);
            if (kind === "dist") await rejectDrift(scope, raw[1]);

            // Use a discovered tool only after declaration, then discover another.
            // The old side exchange stays isolated until an explicit refresh.
            if (kind !== "bundle" || ws || plugins.length !== 2) return;
            await session.prompt("Use the result and find units");
            assert.equal(wire.length, 7);
            const latest = wire[6];
            assert.doesNotMatch(JSON.stringify(latest), /First question|Side answer|Follow up/);
            assert.deepEqual(latest.input.filter(i => i.tools).map(i => i.tools!.map(t => t.name)), [
                first.map(t => t.name), ["math_demo"], ["unit_demo"],
            ]);
            panel.click("── btw");
            await panel.waitFor(/Side answer 2/);
            panel.click("[ Refresh ]");
            await panel.waitFor(/Refresh context\?/);
            terminal.input!("\t");
            terminal.input!("\r");
            await panel.waitFor(/Ask a side question/);
            for (const key of "Updated?\r") terminal.input!(key);
            await panel.waitFor(/Side answer 6/);
            assert.deepEqual(wire[7].input.slice(0, -2), latest.input.filter(i => i.type !== "configuration_update"));
            assert.match(JSON.stringify(wire[7]), /Found units/);
            assert.doesNotMatch(JSON.stringify(wire[7]), /First question|Side answer|Follow up/);
            assert.deepEqual(calls, ["tool_search", "math_demo", "tool_search"]);
            assert.equal(execute.mock.callCount(), 1);
        } finally {
            await owner.dispose();
            mode.unsubscribe();
            mode.ui.stop();
            mode.footerDataProvider.dispose();
            await runtime.dispose();
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
        }
    });
}
