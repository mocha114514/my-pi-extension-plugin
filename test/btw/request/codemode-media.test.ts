import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { AgentSession, ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import type { MemoryTerminal } from "../../path-links/terminal.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, Socket, type Frame } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const id = "gpt-6-luna";
const file = "synthetic.txt";
const contents = "Basic usage: public file contents";
const privateItem = {
    type: "reasoning", id: "rs_private", encrypted_content: "PRIVATE_CIPHER",
    summary: [{ type: "summary_text", text: "PRIVATE_SUMMARY" }],
};
const call = {
    type: "function_call", name: "read", id: "fc_read", call_id: "read_once",
    arguments: JSON.stringify({ path: file }), status: "completed",
};

// Let the original read tool do its MIME check and stream the file. Neither
// open can touch disk; counting the stream distinguishes one read from replay.
function memoryFile(t: TestContext, dir: string) {
    const bytes = Buffer.from(contents);
    const stream = t.mock.fn(async function* () { yield bytes; });
    t.mock.method(fs, "access", async (path: string) => assert.equal(path, join(dir, file)));
    t.mock.method(fs, "open", async (path: string, flags: string) => {
        assert.equal(path, join(dir, file));
        assert.equal(flags, "r");
        return {
            async read(buffer: Buffer) { return { bytesRead: bytes.copy(buffer) }; },
            async stat() { return { size: bytes.length, isFile: () => true }; },
            createReadStream: stream,
            async close() {},
        };
    });
    syncBuiltinESMExports();
    return stream.mock;
}

interface Body {
    prompt_cache_key?: string;
    tools?: { type: string }[];
    input: Array<{
        type?: string;
        role?: string;
        output?: string;
        reasoning?: { effort: string };
        tools?: { type: string; name: string; description: string; format?: { syntax: string } }[];
    }>;
}

async function outlets(t: TestContext, root: string, ws: boolean) {
    const wire: Body[] = [];
    const sessions: string[] = [];
    function reply(body: Body, headers: Headers): Frame[] {
        assert.equal(headers.get("authorization"), "Bearer sk-synthetic");
        sessions.push(headers.get("session-id") ?? "");
        wire.push(body);
        const key = `r${wire.length}`;
        if (wire.length === 1) return [
            { type: "response.created", response: { id: key } },
            { type: "response.output_item.added", output_index: 0, item: { ...privateItem, summary: [] } },
            { type: "response.output_item.done", output_index: 0, item: privateItem },
            { type: "response.output_item.added", output_index: 1, item: { ...call, status: "in_progress", arguments: "" } },
            { type: "response.function_call_arguments.delta", output_index: 1, item_id: call.id, delta: call.arguments },
            { type: "response.output_item.done", output_index: 1, item: call },
            { type: "response.completed", response: { id: key, status: "completed", output: [privateItem, call] } },
        ];
        return answer(key, wire.length === 2 ? "Basic usage explained" : `Side answer ${wire.length - 2}`).all;
    }
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        assert.equal(ws, false);
        assert.equal(request.url, `${endpoint}/responses`);
        assert.equal(request.method, "POST");
        const frames = reply(await request.json() as Body, request.headers);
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
            return new Socket(data => reply(JSON.parse(data), headers));
        });
    }
    return { wire, sessions };
}

async function checkEvidence(t: TestContext, scope: SnapshotScope) {
    const { inspectBranch } = await import("../../../mpep/btw/request/origin.ts");
    const branch = scope.manager.buildSessionProjection();
    const catalog = scope.api.getAllTools();
    const active = scope.api.getActiveTools();
    const reader = catalog.find(tool => tool.name === "read_media")!;
    const probe = (replacement: ToolInfo, messages = branch, names = active) => inspectBranch({
        ...scope,
        api: {
            getAllTools: () => catalog.map(tool => tool === reader ? replacement : tool),
            getActiveTools: () => names,
            getSettings: () => ({ codemode: { mode: "on" } }),
        },
    }, messages);
    // The path must also work with the package metadata of either manifest.
    const workspace = dirname(dirname(reader.sourceInfo.path));
    for (const baseDir of [workspace, dirname(workspace)]) {
        probe({ ...reader, sourceInfo: { ...reader.sourceInfo, origin: "package", source: baseDir, baseDir } });
    }
    const trap = {
        ...reader, parameters: structuredClone(reader.parameters), outputSchema: structuredClone(reader.outputSchema),
        prepareLoadout: t.mock.fn(), execute: t.mock.fn(),
    };
    probe(trap);
    assert.equal(trap.prepareLoadout.mock.callCount(), 0);
    assert.equal(trap.execute.mock.callCount(), 0);
    assert.throws(() => probe(reader, branch, active.filter(name => name !== reader.name)), /Unverified BTW context/);
    for (const changed of [
        { ...reader, sourceInfo: { ...reader.sourceInfo, path: join(reader.sourceInfo.baseDir!, "shadow.ts") } },
        { ...reader, sourceInfo: { ...reader.sourceInfo, source: "sdk" } },
        { ...reader, sourceInfo: { ...reader.sourceInfo, baseDir: join(workspace, "shadow") } },
        { ...reader, outputSchema: { ...reader.outputSchema, required: [] } },
        { ...reader, exposure: "model-only" as const },
        { ...reader, description: reader.description + " altered" },
    ]) assert.throws(() => probe(changed), /Unverified BTW context/);

    // Check before projecting to basic, even when both copies of the input agree.
    for (const fault of ["parameters", "sampling", "original", "same length"]) {
        const copy = structuredClone(branch);
        const tool = copy.messages.find(message => message.role === "system")?.toolsAdded?.find(t => t.name === reader.name);
        assert.ok(tool);
        if (fault === "sampling") tool.constrainedSampling = false;
        if (fault === "original") tool.description = reader.description;
        if (fault === "same length") tool.description = tool.description.replace("resolves", "replaces");
        if (fault === "parameters") tool.parameters = { ...tool.parameters, required: [] };
        const entry = fault === "parameters" ? { ...reader, parameters: tool.parameters } : reader;
        assert.throws(() => probe(entry, copy), /Unverified BTW context/, fault);
    }
}

// Assert the complete serialized create, not just presence of the tool name.
// The main model's dynamic effort, private reasoning and hosted suffix are
// absent. The follow-up must preserve the first question and its public reply.
async function exercisePanel(
    terminal: MemoryTerminal, screen: () => string[], wire: Body[], ws: boolean, maxTokens: number,
) {
    const lines = screen();
    const y = lines.findIndex(line => line.includes("── btw"));
    assert.ok(y >= 0);
    const tui = await import("@earendil-works/pi-tui");
    terminal.click(tui.visibleWidth(lines[y].split("── btw")[0]) + 3, y);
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
        const text = index ? "Side answer 1" : "Basic usage explained";
        input.push({
            type: "message", id: index ? "msg_pi_5" : "msg_pi_3", role: "assistant", status: "completed",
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
        assert.doesNotMatch(JSON.stringify(side), /custom_tool_call|sk-synthetic|input_audio|input_image|PRIVATE_|rs_private/);
    }
}

for (const [kind, ws] of [["bundle", false], ["bundle", true], ["dist", false]] as const) {
    test(`BTW: installed reader + native Codemode on (${kind}, ${ws ? "WS" : "HTTP"})`, async t => {
        const { MemoryTerminal } = await import("../../path-links/terminal.ts");
        const { root, dir, state } = isolate(t);
        const reads = memoryFile(t, dir);
        const { wire, sessions } = await outlets(t, root, ws);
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
            codemode: { mode: "on" }, compaction: { enabled: false }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const calls: string[] = [];
        let scope: SnapshotScope | undefined;
        const observer = (api: ExtensionAPI) => {
            api.on("session_start", (_, ctx) => {
                scope = { api, manager: ctx.sessionManager, registry: ctx.modelRegistry, model, signal: new AbortController().signal };
            });
            api.on("tool_call", event => { calls.push(event.toolName); });
        };
        // Use Pi's per-entry Jiti loader, not a shared set of imported factories.
        const builtin = { name: "codemode", factory: pi.createCodemodeExtension(), builtin: true, replaceable: true };
        const loader = new pi.DefaultResourceLoader({
            cwd: dir, agentDir: dir, settingsManager, extensionFactories: [builtin, observer],
        });
        const paths = ["responses-ws", "responses-openai-hosted-tools", "media-reader", "btw"]
            .map(name => join(root, "mpep", name, "index.ts"));
        const loaded = await loader.loadFinalExtensionSet([...paths, "builtin:codemode"]);
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, 6);
        Object.assign(loader.getExtensions(), loaded);
        const services = {
            cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [],
        };
        const manager = pi.SessionManager.inMemory(dir);
        const { session }: { session: AgentSession } = await pi.createAgentSession({
            ...services, model, sessionManager: manager, thinkingLevel: "high",
            tools: ["read", "codemode", "attach_video", "read_media"],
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
            await session.prompt("Basic usage");
            assert.deepEqual(errors, []);
            assert.ok(scope);
            assert.equal(wire.length, 2);
            const main = wire[1];
            const declared = main.input.find(item => item.type === "additional_tools")!.tools!;
            const registered = scope.api.getAllTools().find(tool => tool.name === "read_media")!;
            const expanded = ai.getCurrentTools(scope.manager.buildSessionProjection().messages).find(tool => tool.name === "read_media")!;
            const basic = getMediaDeclaration("basic");
            assert.equal(registered.exposure, "direct");
            assert.equal(registered.sourceInfo.path, paths[2]);
            assert.equal(registered.description, getMediaDeclaration("full").description);
            assert.notEqual(registered.parameters, getMediaDeclaration("full").parameters);
            assert.notEqual(expanded.description, registered.description);
            assert.deepEqual(declared.map(t => t.name), ["read", "codemode", "read_media"]);
            assert.equal(declared[1].type, "custom");
            assert.equal(declared[1].format?.syntax, "lark");
            assert.deepEqual(declared[2], convertResponsesTools([basic], { supportsStrictMode: model.compat.supportsStrictMode })[0]);
            assert.deepEqual(main.tools?.map(tool => tool.type), ["web_search", "image_generation"]);
            assert.ok(main.input.some(item => item.type === "configuration_update" && item.reasoning?.effort === "high"));
            assert.deepEqual(main.input.find(item => item.type === "reasoning"), privateItem);
            assert.deepEqual(main.input.find(item => item.type === "function_call"), call);
            assert.equal(main.input.find(item => item.type === "function_call_output")?.output, contents);
            assert.equal(reads.callCount(), 1);
            session.setThinkingLevel("low");
            assert.equal(session.thinkingLevel, "low");
            const before = JSON.stringify(manager.getBranch());
            if (kind === "dist") await checkEvidence(t, scope);

            await exercisePanel(terminal, screen, wire, ws, model.maxTokens);
            assert.ok(sessions[2] && sessions[2] !== manager.getSessionId());
            assert.equal(sessions[3], sessions[2]);
            assert.deepEqual(calls, ["read"]);
            assert.equal(reads.callCount(), 1);
            assert.equal(JSON.stringify(manager.getBranch()), before);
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
