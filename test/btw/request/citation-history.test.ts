import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import type { MpepWebSearchTextContent } from "../../../mpep/responses-openai-hosted-tools/citations.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, Socket, type Frame } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const id = "gpt-6-luna";
const link = "https://source.invalid/report";
const linked = "Read [report](" + link + ")";
const plain = "See [1]";
const followup = "Plain follow-up";
const question = "Side question";

type Scenario = "already_linked" | "inline" | "current" | "changed POST" | "copied block" |
    "edited display" | "unknown field" | "withdrawn marker" | "context replacement";
interface Body {
    input: { type?: string; id?: string; content?: unknown }[];
    tools?: { type: string }[];
    prompt_cache_key?: string;
}

function search(text: string): Frame[] {
    const term = text === linked ? "report" : "[1]";
    const start = text.indexOf(term);
    const annotation = {
        type: "url_citation", url: link, title: "Display only", text: term,
        start_index: start, end_index: start + term.length,
    };
    const output = [
        { type: "web_search_call", id: "ws_first", status: "completed" },
        {
            type: "message", role: "assistant", id: "msg_source", status: "completed", phase: "final_answer",
            content: [{ type: "output_text", text, annotations: [annotation] }],
        },
    ];
    return [
        { type: "response.created", response: { id: "first", status: "in_progress" } },
        ...output.flatMap((item, output_index) => [
            { type: "response.output_item.added", output_index, item },
            { type: "response.output_item.done", output_index, item },
        ]),
        { type: "response.completed", response: { id: "first", status: "completed", output } },
    ];
}

// Only replace the physical transports. Neither outlet supplies the capture layer with evidence.
async function outlets(t: TestContext, root: string, ws: boolean, text: string) {
    const wire: Body[] = [];
    const sessions: string[] = [];
    function reply(body: Body, headers: Headers) {
        sessions.push(headers.get("session-id") ?? "");
        const n = wire.push(body);
        if (n === 1) return search(text);
        return answer("r" + n, n === 2 ? followup : "Side response").all;
    }
    t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
        const request = new Request(input, init);
        assert.equal(ws, false);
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
    const prefix = main.input.filter(item => item.type !== "configuration_update");
    const instruction = [
        "This is a separate quick Q&A. Use the preceding conversation only as background.",
        "Answer the side question directly. Do not continue the main task, use tools, or take actions.",
    ].join(" ");
    assert.deepEqual(side, {
        model: id, store: false, tool_choice: "none", reasoning: { effort: "none" },
        prompt_cache_key: main.prompt_cache_key, max_output_tokens: maxTokens,
        ...(ws ? { type: "response.create" } : { stream: true }),
        input: [...prefix, {
            type: "message", id: "msg_pi_3", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: followup, annotations: [] }],
        }, {
            role: "user", content: [instruction, question].map(text => ({ type: "input_text", text })),
        }],
    });
    assert.doesNotMatch(JSON.stringify(side), /mpepWebSearch|Display only|web_search_call|url_citation|input_audio/);
}

for (const [scenario, ws] of [
    ["already_linked", false], ["inline", true], ["current", true], ["changed POST", false],
    ["copied block", true], ["edited display", false], ["unknown field", true],
    ["withdrawn marker", false], ["context replacement", true],
] as const satisfies readonly [Scenario, boolean][]) {
    test("BTW citation history: " + scenario + (ws ? " / WS" : " / HTTP"), async t => {
        const { MemoryTerminal } = await import("../../path-links/terminal.ts");
        const { root, dir, state } = isolate(t);
        const text = scenario === "inline" ? plain : linked;
        const { wire, sessions } = await outlets(t, root, ws, text);
        const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
        const pi = await import(pathToFileURL(join(dist, "bundle/index.js")).href);
        const ai = await import("@earendil-works/pi-ai");
        const tui = await import("@earendil-works/pi-tui");
        const { createChatViewport } = await import(pathToFileURL(join(dist, "modes/interactive/chat-viewport.js")).href);
        assert.equal(pi.VERSION, "1.11.0");
        pi.initTheme("dark");
        const flags = { ws, "openai-hosted-tools": { web_search: true, image_generation: true } };
        state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint, modelOverrides: { [id]: flags } } } });
        const runtime = await pi.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
        });
        await runtime.setRuntimeApiKey("openai", "sk-synthetic");
        const model = runtime.getModel("openai", id);
        assert.equal(model.baseUrl, endpoint);
        const settingsManager = pi.SettingsManager.inMemory({
            codemode: { mode: "on" }, compaction: { enabled: false }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const calls: string[] = [];
        let scope: SnapshotScope | undefined;
        const observe = (api: ExtensionAPI) => {
            api.on("session_start", (_, ctx) => {
                scope = { api, manager: ctx.sessionManager, registry: ctx.modelRegistry, model, signal: new AbortController().signal };
            });
            api.on("tool_call", event => { calls.push(event.toolName); });
            api.on("before_provider_request", event => {
                if (scenario !== "changed POST" || wire.length !== 1) return;
                const source = (event.payload as Body).input.find(item => item.id === "msg_source");
                if (source) source.content = [{ type: "output_text", text: "Changed", annotations: [] }];
            });
        };
        const builtin = { name: "codemode", factory: pi.createCodemodeExtension(), builtin: true, replaceable: true };
        const loader = new pi.DefaultResourceLoader({
            cwd: dir, agentDir: dir, settingsManager, extensionFactories: [builtin, observe],
        });
        const paths = ["responses-ws", "responses-openai-hosted-tools", "media-reader", "btw"]
            .map(name => join(root, "mpep", name, "index.ts"));
        const loaded = await loader.loadFinalExtensionSet([...paths, "builtin:codemode"]);
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, 6);
        Object.assign(loader.getExtensions(), loaded);
        const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [] };
        const manager = pi.SessionManager.inMemory(dir);
        const { session }: { session: AgentSession } = await pi.createAgentSession({
            ...services, model, sessionManager: manager, thinkingLevel: "high",
            tools: ["read", "codemode", "attach_video", "read_media"],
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
                assert.doesNotMatch(current, /No reliable context|暂无可靠背景/);
                await delay(5);
            }
            assert.fail("Expected panel state: " + pattern);
        }
        let released: (() => boolean) | undefined;
        try {
            await session.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e.error) });
            await session.prompt("Search");
            assert.ok(scope);
            const row = scope.manager.getLeafEntry();
            assert.ok(row?.type === "message" && row.message.role === "assistant");
            const block = row.message.content[0] as MpepWebSearchTextContent;
            assert.equal(block.mpepWebSearch?.sourceText, text);
            assert.equal(block.mpepWebSearch.citations[0].renderedLocation, text === linked ? "already_linked" : "inline");
            assert.equal(block.text === text, text === linked);
            if (scenario === "context replacement") {
                // Even reusing the original block cannot turn a replacement into the committed row.
                manager.appendContextEdit(row.id, { content: [block] });
                session.refreshContext();
            }
            if (scenario !== "current") {
                await session.prompt("Continue normally");
                assert.equal(wire.length, 2);
                assert.deepEqual(wire[1].tools?.map(tool => tool.type), ["web_search", "image_generation"]);
                assert.deepEqual(wire[1].input.find(item => item.id === "msg_source"), {
                    type: "message", id: "msg_source", role: "assistant", status: "completed", phase: "final_answer",
                    content: [{ type: "output_text", text: scenario === "changed POST" ? "Changed" : text, annotations: [] }],
                });
            }
            // These changes occur after the valid main POST, before opening the side panel.
            if (scenario === "copied block") row.message.content[0] = { ...block };
            if (scenario === "edited display") block.text = "Edited";
            if (scenario === "unknown field") Object.defineProperty(block, "unexpected", { value: true });
            if (scenario === "withdrawn marker") {
                // Stripping the tag leaves exactly the same text and signature for already_linked.
                const { mpepWebSearch, ...untagged } = block;
                row.message.content[0] = untagged;
            }
            const before = JSON.stringify(manager.getBranch());
            const lines = screen();
            const y = lines.findIndex(line => line.includes("── btw"));
            assert.ok(y >= 0);
            terminal.click(tui.visibleWidth(lines[y].split("── btw")[0]) + 3, y);
            if (scenario === "inline" || scenario === "already_linked") {
                await waitFor(/Ask a side question|在这里单独提问/);
                for (const key of question + "\r") terminal.input!(key);
                await waitFor(/Side response/);
                assert.equal(wire.length, 3);
                checkSide(wire[1], wire[2], ws, model.maxTokens);
                assert.ok(sessions[2] && sessions[2] !== manager.getSessionId());
                const { isCommittedCitation } = await import("../../../mpep/shared/citation-source.ts");
                const { registry, manager: source } = scope;
                const meta = block.mpepWebSearch;
                const published = (owner: object, record: object) => isCommittedCitation(registry, owner, row, 0, block, record);
                assert.equal(published(source, meta), true);
                assert.equal(published(source, structuredClone(meta)), false);
                assert.equal(published({}, meta), false);
                released = () => !published(source, meta);
            } else {
                await waitFor(/No reliable context|暂无可靠背景/);
                assert.equal(wire.length, scenario === "current" ? 1 : 2);
            }
            assert.equal(JSON.stringify(manager.getBranch()), before);
            assert.deepEqual(calls, []);
        } finally {
            await owner.dispose();
            mode.unsubscribe();
            mode.ui.stop();
            mode.footerDataProvider.dispose();
            await runtime.dispose();
            if (released) assert.ok(released(), "A retired instance must not vouch for old blocks");
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
        }
    });
}
