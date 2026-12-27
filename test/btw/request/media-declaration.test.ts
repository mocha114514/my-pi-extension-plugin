import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import type { MediaMode } from "../../../mpep/shared/media/access.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, Socket } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const question = "Side question";
const replyText = "Plain answer";

interface Declaration {
    type: string;
    name?: string;
}

interface Body {
    model: string;
    input: { type?: string; tools?: Declaration[] }[];
    tools?: Declaration[];
    prompt_cache_key?: string;
}

// Pi sends ordinary tools at the top level or in an ordered additional_tools item.
function declarations(body: Body) {
    return body.input.find(item => item.type === "additional_tools")?.tools ?? body.tools ?? [];
}

async function outlets(t: TestContext, root: string, ws: boolean) {
    const wire: Body[] = [];
    const sessions: string[] = [];
    function reply(body: Body, headers: Headers) {
        sessions.push(headers.get("session-id") ?? "");
        const n = wire.push(body);
        return answer("r" + n, n === 1 ? replyText : "Side response").all;
    }
    t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(ws, false);
        assert.equal(request.method, "POST");
        assert.equal(request.url, endpoint + "/responses");
        const frames = reply(await request.json() as Body, request.headers);
        return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    });
    const require = createRequire(join(root, "mpep/package.json"));
    const clients = new Set([
        require("openai/resources/responses/ws").ResponsesWS,
        (await import("openai/resources/responses/ws")).ResponsesWS,
    ]);
    for (const client of clients) {
        t.mock.method(client.prototype, "_createSocket", function (this: { _wsOptions: RequestInit }, url: URL) {
            assert.equal(ws, true);
            assert.equal(url.href, "wss://fixture.invalid/v1/responses");
            const headers = new Headers(this._wsOptions.headers);
            return new Socket(data => reply(JSON.parse(data), headers));
        });
    }
    return { wire, sessions };
}

function checkSide(main: Body, side: Body, ws: boolean, maxTokens: number) {
    const tools = main.tools?.filter(tool => tool.type === "function");
    const prefix = main.input.filter(item => item.type !== "configuration_update");
    const instruction = [
        "This is a separate quick Q&A. Use the preceding conversation only as background.",
        "Answer the side question directly. Do not continue the main task, use tools, or take actions.",
    ].join(" ");
    assert.deepEqual(side, {
        model: main.model, store: false, tool_choice: "none", reasoning: { effort: "none" },
        prompt_cache_key: main.prompt_cache_key, max_output_tokens: maxTokens,
        ...(ws ? { type: "response.create" } : { stream: true }),
        ...(tools?.length ? { tools } : {}),
        input: [...prefix, {
            type: "message", id: "msg_pi_1", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: replyText, annotations: [] }],
        }, {
            role: "user", content: [instruction, question].map(text => ({ type: "input_text", text })),
        }],
    });
    // The attachment description can mention video_read; only an actual item has this type.
    assert.doesNotMatch(JSON.stringify(side), /"type":"(?:input_audio|input_image|video_read|function_call|custom_tool_call)/);
}

interface Scenario {
    audio: boolean;
    native: boolean;
    hook: MediaMode;
    physical: MediaMode;
    code?: boolean;
    fault?: "hook" | "upgrade" | "revoke";
}

const cases: Scenario[] = [
    { audio: false, native: false, hook: "basic", physical: "basic" },
    { audio: true, native: false, hook: "basic", physical: "full" },
    { audio: true, native: false, hook: "basic", physical: "full", code: true },
    { audio: false, native: true, hook: "hidden", physical: "hidden" },
    { audio: true, native: true, hook: "basic", physical: "audio-only", code: true },
    { audio: true, native: false, hook: "basic", physical: "full", fault: "hook" },
    { audio: false, native: false, hook: "basic", physical: "basic", fault: "upgrade" },
    { audio: true, native: false, hook: "basic", physical: "full", fault: "revoke" },
];

for (const { audio, native, hook, physical, code, fault } of cases) {
    const ws = !!code;
    const id = code ? "gpt-6-luna" : "gpt-5.4";
    const title = ["BTW text only", hook, physical, ws ? "Codemode WS" : "direct HTTP", fault].filter(Boolean);
    test(title.join(" / "), async t => {
        const { MemoryTerminal } = await import("../../path-links/terminal.ts");
        const { root, dir, state } = isolate(t);
        const { wire, sessions } = await outlets(t, root, ws);
        const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
        const pi = await import(pathToFileURL(join(dist, "bundle/index.js")).href);
        const ai = await import("@earendil-works/pi-ai");
        const tui = await import("@earendil-works/pi-tui");
        const { createChatViewport } = await import(pathToFileURL(join(dist, "modes/interactive/chat-viewport.js")).href);
        assert.equal(pi.VERSION, "1.11.0");
        pi.initTheme("dark");
        const { getMediaDeclaration } = await import("../../../mpep/media-reader/tool/definition.ts");
        const { mediaDeclarationMode } = await import("../../../mpep/shared/media/access.ts");
        const { convertResponsesTools } = await import("@earendil-works/pi-ai/api/openai-responses-shared");
        function profile(enabled: boolean) {
            const flags = { ws, "media-reader": { audio: enabled }, "openai-hosted-tools": { video_read: native } };
            return JSON.stringify({ providers: { openai: { baseUrl: endpoint, modelOverrides: { [id]: flags } } } });
        }
        state.models = profile(audio);
        const runtime = await pi.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
        });
        await runtime.setRuntimeApiKey("openai", "sk-synthetic");
        const model = runtime.getModel("openai", id);
        assert.equal(model.baseUrl, endpoint);
        const settingsManager = pi.SettingsManager.inMemory({
            codemode: { mode: code ? "on" : "off" }, compaction: { enabled: false }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const convert = (mode: Exclude<MediaMode, "hidden">) => convertResponsesTools(
            [getMediaDeclaration(mode)], { supportsStrictMode: model.compat.supportsStrictMode },
        )[0];
        const calls: string[] = [];
        const hooks: unknown[] = [];
        let scope: SnapshotScope | undefined;
        const observe = (api: ExtensionAPI) => {
            api.on("tool_call", event => { calls.push(event.toolName); });
            api.on("context_with_system", ({ messages }, ctx) => {
                assert.ok(ctx.signal);
                scope = { api, model, manager: ctx.sessionManager, registry: ctx.modelRegistry, signal: ctx.signal };
                const reader = ai.getCurrentTools(messages).find(tool => tool.name === "read_media");
                hooks.push(structuredClone(reader));
                // The real overlay will still produce a valid full declaration from this wrong hook.
                if (fault === "hook" && reader) Object.assign(reader, getMediaDeclaration("full"));
            });
            api.on("before_provider_request", event => {
                if (fault !== "upgrade") return;
                const tools = declarations(event.payload as Body);
                const index = tools.findIndex(tool => tool.name === "read_media");
                assert.ok(index >= 0);
                tools[index] = convert("full");
            });
        };
        const builtin = { name: "codemode", factory: pi.createCodemodeExtension(), builtin: true, replaceable: true };
        const loader = new pi.DefaultResourceLoader({
            cwd: dir, agentDir: dir, settingsManager, extensionFactories: code ? [builtin, observe] : [observe],
        });
        const paths = ["responses-ws", "responses-openai-hosted-tools", "media-reader", "btw"]
            .map(name => join(root, "mpep", name, "index.ts"));
        const loaded = await loader.loadFinalExtensionSet(code ? [...paths, "builtin:codemode"] : paths);
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, code ? 6 : 5);
        // Order the inline observer between the producer and BTW, without replacing either extension.
        loaded.extensions.splice(3, 0, loaded.extensions.pop());
        Object.assign(loader.getExtensions(), loaded);
        const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [] };
        const manager = pi.SessionManager.inMemory(dir);
        const { session }: { session: AgentSession } = await pi.createAgentSession({
            ...services, model, sessionManager: manager, thinkingLevel: "high",
            tools: ["read", ...(code ? ["codemode"] : []), "attach_video", "read_media"],
        });
        const owner = new pi.AgentSessionRuntime(session, services, () => assert.fail("Unexpected session"));
        const terminal = new MemoryTerminal(112, 36);
        const mode = new pi.InteractiveMode(owner, { terminal, tuiMode: "fullscreen" });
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
        const errors: string[] = [];
        const uiContext = mode.createExtensionUIContext();
        uiContext.confirm = async () => { errors.push("Unexpected confirmation"); return false; };
        uiContext.notify = () => {};
        function screen(): string[] {
            mode.ui.renderNow();
            return mode.renderer.getScreenLines().map(tui.stripTerminalSequences);
        }
        async function waitFor(pattern: RegExp) {
            for (let i = 0; i < 100; i++) {
                const current = screen().join("\n");
                if (pattern.test(current)) return;
                assert.ok(!/No reliable context|暂无可靠背景/.test(current), "Unexpected unavailable panel");
                await delay(5);
            }
            assert.fail("Expected panel state: " + pattern);
        }
        try {
            await session.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e.error) });
            // An uninstalled edit in the in-memory file must not change either effective mode.
            state.models = profile(!audio);
            await session.prompt("Pure text");
            assert.ok(scope);
            assert.equal(wire.length, 1);
            assert.deepEqual(hooks, [hook === "hidden" ? undefined : structuredClone(getMediaDeclaration(hook))]);
            const main = wire[0];
            assert.equal(main.model, id);
            const sent = declarations(main).filter(tool => tool.name);
            assert.deepEqual(sent.map(tool => tool.name), [
                "read", ...(code ? ["codemode"] : []),
                ...(physical === "hidden" ? [] : ["read_media"]), ...(native ? ["attach_video"] : []),
            ]);
            if (physical !== "hidden") {
                const reader = sent.find(tool => tool.name === "read_media");
                assert.deepEqual(reader, convert(fault === "upgrade" ? "full" : physical));
            }
            assert.deepEqual(main.tools?.filter(tool => !tool.name) ?? [],
                native ? [{ type: "video_read", execution: "client" }] : []);
            assert.doesNotMatch(JSON.stringify(main), /input_audio|input_image|function_call|video_read_call/);
            const { registry, manager: ownerManager } = scope;
            assert.equal(mediaDeclarationMode(registry, ownerManager, model), physical);
            const namesake = pi.SessionManager.inMemory(dir, { id: manager.getSessionId() });
            assert.equal(mediaDeclarationMode(registry, namesake, model), undefined);
            assert.equal(mediaDeclarationMode(new pi.ModelRegistry(runtime), ownerManager, model), undefined);
            if (fault === "revoke") {
                await runtime.refresh({ allowNetwork: false });
                assert.equal(mediaDeclarationMode(registry, ownerManager, model), "basic");
            }
            const before = JSON.stringify(manager.getBranch());
            const lines = screen();
            const y = lines.findIndex(line => line.includes("── btw"));
            assert.ok(y >= 0);
            terminal.click(tui.visibleWidth(lines[y].split("── btw")[0]) + 3, y);
            if (fault) {
                await waitFor(/No reliable context|暂无可靠背景/);
                assert.equal(wire.length, 1);
            } else {
                await waitFor(/Ask a side question|在这里单独提问/);
                for (const key of question + "\r") terminal.input!(key);
                await waitFor(/Side response/);
                assert.equal(wire.length, 2);
                checkSide(main, wire[1], ws, model.maxTokens);
                assert.ok(sessions[1] && sessions[1] !== manager.getSessionId());
            }
            assert.equal(JSON.stringify(manager.getBranch()), before);
            assert.deepEqual(calls, []);
        } finally {
            await owner.dispose();
            mode.unsubscribe();
            mode.ui.stop();
            mode.footerDataProvider.dispose();
            await runtime.dispose();
            if (scope) assert.equal(mediaDeclarationMode(scope.registry, scope.manager, model), undefined);
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
        }
    });
}
