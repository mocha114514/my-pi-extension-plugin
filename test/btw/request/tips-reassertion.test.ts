import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
    AgentSession, ExtensionAPI, SessionEntry, SessionManager,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const id = "gpt-5.4";
const threshold = 63_904;
const template = "Synthetic tip only";

type Notice = Extract<SessionEntry, { type: "custom_message" }> & { content: string };
interface Body {
    input: { role?: string; content?: { type: string; text?: string }[] }[];
    tools?: unknown[];
    tool_choice?: string;
}

// Compare the complete emitted notice, not just the tip text shared by
// multiple issues. This oracle reads only the serialized HTTP request.
function count(body: Body, notice: Notice) {
    return body.input.filter(item => item.role === "user" && Array.isArray(item.content) &&
        item.content.some(block => block.type === "input_text" && block.text === notice.content)).length;
}

async function fixture(t: TestContext, omitStarter = false) {
    const { MemoryTerminal } = await import("../../path-links/terminal.ts");
    const { root, dir, state } = isolate(t);
    state.tips = true;
    process.env.LANGUAGE = "en";
    const wire: Body[] = [];
    let usage = threshold;
    let reply = "";
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        assert.equal(request.url, `${endpoint}/responses`);
        assert.equal(request.method, "POST");
        const body: Body = JSON.parse(await request.text());
        wire.push(body);
        const side = body.tool_choice === "none";
        const frames = answer(`r${wire.length}`, side ? "Side answer" : reply).all;
        if (!side) {
            const end = frames.at(-1)!;
            assert.equal(end.type, "response.completed");
            end.response = {
                ...end.response as object,
                usage: { input_tokens: usage - 50, output_tokens: 50, total_tokens: usage },
            };
        }
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
            headers: { "Content-Type": "text/event-stream" },
        });
    });

    const dist = join(root, "node_modules/@earendil-works/pi-coding-agent/dist");
    const pi = await import(pathToFileURL(join(dist, "bundle/index.js")).href);
    const ai = await import("@earendil-works/pi-ai");
    const tui = await import("@earendil-works/pi-tui");
    const { createChatViewport } = await import(pathToFileURL(join(dist, "modes/interactive/chat-viewport.js")).href);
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
    const settingsManager = pi.SettingsManager.inMemory({
        compaction: { enabled: false }, cacheWarming: "off",
        retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    assert.equal((model.contextWindow - settingsManager.getCompactionReserveTokens(model)) / 4, threshold);

    // Simulate an earlier projector withholding the startup notice. The raw
    // branch still has it, so a history-only test would mistake this for reuse.
    const omit = (api: ExtensionAPI) => {
        api.on("context", event => ({
            messages: event.messages.filter(m => m.role !== "custom" || m.customType !== "tips-reminder"),
        }));
    };
    const loader = new pi.DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager, extensionFactories: omitStarter ? [omit] : [],
    });
    const paths = ["tips", "btw"].map(name => join(root, "mpep", name, "index.ts"));
    const loaded = await loader.loadFinalExtensionSet(paths);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, omitStarter ? 3 : 2);
    Object.assign(loader.getExtensions(), loaded);
    const services = {
        cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [],
    };
    const manager: SessionManager = pi.SessionManager.inMemory(dir);
    const { session }: { session: AgentSession } = await pi.createAgentSession({
        ...services, model, sessionManager: manager, thinkingLevel: "off",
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
    t.after(async () => {
        await owner.dispose();
        mode.unsubscribe();
        mode.ui.stop();
        mode.footerDataProvider.dispose();
        await runtime.dispose();
        assert.deepEqual(errors, []);
        assert.equal(state.network, 0);
    });
    await session.bindExtensions({ mode: "tui", uiContext, onError: e => errors.push(e.event) });

    function click(label: string) {
        const lines = screen();
        const y = lines.findIndex(line => line.includes(label));
        assert.ok(y >= 0, label);
        terminal.click(tui.visibleWidth(lines[y].split(label)[0]) + 3, y);
    }
    async function visible(pattern: RegExp) {
        for (let i = 0; i < 100; i++) {
            const view = screen().join("\n");
            if (pattern.test(view)) return view;
            await delay(5);
        }
        assert.fail(`Missing BTW output: ${pattern}`);
    }
    async function open() {
        click("── btw");
        const view = await visible(/Ask a side question|No reliable context/);
        return view.includes("Ask a side question") ? "ready" : "unavailable";
    }
    async function main(tokens: number, text: string) {
        usage = tokens;
        reply = text;
        const initial = wire.length;
        await session.prompt(`Question for ${text}`);
        assert.equal(wire.length, initial + 1, "passive delivery must not trigger a turn");
        assert.notEqual(wire[initial].tool_choice, "none");
        return wire[initial];
    }
    async function ask(background: Body, answerText: string) {
        const branch = structuredClone(manager.getBranch());
        const initial = wire.length;
        for (const key of "Independent question\r") terminal.input!(key);
        await visible(/Side answer/);
        assert.equal(wire.length, initial + 1);
        const side = wire[initial];
        assert.equal(side.tool_choice, "none");
        assert.deepEqual(side.tools, background.tools);
        assert.deepEqual(side.input.slice(0, -2), background.input);
        assert.equal(side.input.at(-2)?.content?.[0].text, answerText);
        assert.match(JSON.stringify(side.input.at(-1)), /Independent question/);
        assert.deepEqual(manager.getBranch(), branch);
        return side;
    }
    return { manager, session, wire, terminal, main, open, ask, click, visible };
}

type Host = Awaited<ReturnType<typeof fixture>>;

// The template notice and the later milestone are distinct messages. Only
// their reminder lists match. Force the boundary with synthetic usage, not
// a hand-written reminder or a direct invocation of a Tips event handler.
async function cross(h: Host, sent = true) {
    const main = await h.main(threshold, "Crossing answer");
    const branch = h.manager.getBranch();
    const notices = branch.filter((entry): entry is Notice => entry.type === "custom_message" &&
        entry.customType === "tips-reminder" && typeof entry.content === "string");
    assert.equal(notices.length, 2);
    const [starter, repeat] = notices;
    const reply = branch.at(-2);
    assert.ok(reply?.type === "message" && reply.message.role === "assistant" && reply.message.stopReason === "stop");
    assert.equal(repeat.parentId, reply.id);
    assert.equal(h.manager.getLeafEntry(), repeat);
    assert.equal(repeat.display, false);
    const row = h.manager.buildSessionProjection().entries.at(-1)!;
    assert.equal(row.sourceEntry, repeat);
    assert.equal(row.messages.length, 1);
    assert.equal(row.messages[0].role, "custom");
    assert.match(repeat.content, /25%.*63,904 \/ 255,616 tokens/);
    assert.notEqual(starter.content, repeat.content);
    const section = "Session reminders (tips):";
    assert.ok(starter.content.includes(template));
    assert.ok(starter.content.includes(section));
    assert.equal(starter.content.split(section)[1], repeat.content.split(section)[1]);
    assert.equal(count(main, starter), sent ? 1 : 0);
    assert.equal(count(main, repeat), 0);
    assert.equal(JSON.stringify(main).includes(template), sent);
    return { main, starter, repeat, reply };
}

for (const refresh of [false, true]) {
    test("BTW Tips: use the last verified answer immediately on " + (refresh ? "refresh" : "first open"), async t => {
        const h = await fixture(t);
        if (refresh) {
            await h.main(threshold - 1, "Older answer");
            assert.equal(h.manager.getLeafEntry()?.type, "message");
            assert.equal(await h.open(), "ready");
            h.terminal.input!("\x1b");
        }
        const { main, starter, repeat } = await cross(h);
        assert.equal(await h.open(), "ready", "a verified repeat must not block opening");
        if (refresh) {
            h.click("[ Refresh ]");
            await delay(0);
            const panel = await h.visible(/Ask a side question|Refresh failed/);
            assert.doesNotMatch(panel, /Refresh failed/, "the old snapshot is not a successful refresh");
        }
        const side = await h.ask(main, "Crossing answer");
        assert.equal(count(side, starter), 1);
        assert.equal(count(side, repeat), 0);
        assert.equal(h.manager.getLeafEntry(), repeat);
    });
}

test("BTW Tips: synchronize the new notice only after the next actual main POST", async t => {
    const h = await fixture(t);
    const { starter, repeat } = await cross(h);
    const next = await h.main(threshold + 100, "Next answer");
    assert.equal(count(next, starter), 1);
    assert.equal(count(next, repeat), 1);
    assert.equal(await h.open(), "ready");
    const side = await h.ask(next, "Next answer");
    assert.equal(count(side, starter), 1);
    assert.equal(count(side, repeat), 1);
});

test("BTW Tips: a persisted notice omitted from the actual request is not a previously used reminder", async t => {
    const h = await fixture(t, true);
    await cross(h, false);
    assert.equal(await h.open(), "unavailable");
    assert.equal(h.wire.length, 1);
});

test("BTW Tips: a queued milestone cannot acquire a receipt when it eventually arrives", async t => {
    const h = await fixture(t);
    await h.main(threshold - 1, "Before queue");
    const send = h.session.sendCustomMessage.bind(h.session);
    let flush: (() => Promise<void>) | undefined;
    // Hold the real notice past the synchronous send boundary, then let Pi
    // append it unchanged. Even its eventual parent is the correct answer.
    t.mock.method(h.session, "sendCustomMessage", async (...args: Parameters<typeof send>) => {
        assert.equal(args[0].customType, "tips-reminder");
        assert.equal(args[1]?.triggerTurn, false);
        flush = () => send(...args);
    });
    await h.main(threshold, "Before delivery");
    const reply = h.manager.getLeafEntry();
    assert.ok(reply?.type === "message" && reply.message.role === "assistant" && flush);
    await flush();
    const tail = h.manager.getLeafEntry();
    assert.ok(tail?.type === "custom_message" && tail.parentId === reply.id);
    assert.equal(await h.open(), "unavailable");
    assert.equal(h.wire.length, 2);
});

test("BTW Tips: restoring the old state cannot legitimize an altered issue", async t => {
    const h = await fixture(t);
    const entry = h.manager.getBranch().find(e => e.type === "custom" && e.customType === "mpep.tips.state.v1");
    assert.ok(entry?.type === "custom");
    const state = entry.data as { tips: { content: string }[] };
    // Fault injection in the synthetic session only: change the state after
    // the POST but before agent_settled and restore it before opening BTW.
    const off = h.session.subscribe(event => {
        if (event.type === "agent_end") state.tips[0].content = "Different at issue time";
    });
    const main = await h.main(threshold, "Original reply");
    off();
    state.tips[0].content = template;
    const tail = h.manager.getLeafEntry();
    assert.ok(tail?.type === "custom_message" && typeof tail.content === "string");
    assert.match(tail.content, /Different at issue time/);
    assert.doesNotMatch(JSON.stringify(main), /Different at issue time/);
    assert.equal(await h.open(), "unavailable");
    assert.equal(h.wire.length, 1);
});

for (const fault of ["forged", "new generation", "changed text", "context edit", "other message"] as const) {
    test("BTW Tips: a milestone cannot excuse " + fault, async t => {
        const h = await fixture(t);
        const { manager } = h;
        if (fault === "new generation") {
            await h.main(threshold - 1, "Earlier answer");
            const state = manager.getBranch().find(e => e.type === "custom" && e.customType === "mpep.tips.state.v1");
            assert.ok(state?.type === "custom");
            // Same rendered tips, different durable state entry BEFORE the
            // crossing request. It is not an extra row in the metadata tail.
            manager.appendCustomEntry(state.customType, structuredClone(state.data));
        }
        const { repeat, reply } = await cross(h);
        switch (fault) {
            case "forged": {
                // Replace the notice with an exact copy under the same reply.
                // No navigation event or changed wording explains the refusal.
                manager.branch(reply.id);
                const id = manager.appendCustomMessageEntry(repeat.customType, repeat.content, repeat.display, repeat.details);
                assert.notEqual(id, repeat.id);
                assert.equal(manager.getLeafEntry()?.parentId, reply.id);
                break;
            }
            case "changed text": repeat.content = repeat.content.replace(template, "Changed tip"); break;
            case "context edit": manager.appendContextEdit(repeat.id, { content: repeat.content }); break;
            case "other message": manager.appendCustomMessageEntry("other", "New context", false); break;
        }
        const requests = h.wire.length;
        assert.equal(await h.open(), "unavailable");
        assert.equal(h.wire.length, requests);
    });
}
