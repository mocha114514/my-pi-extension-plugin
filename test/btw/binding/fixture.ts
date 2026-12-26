import assert from "node:assert/strict";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type {
    AgentSession, CreateAgentSessionRuntimeFactory, ExtensionAPI,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { peers } from "../integration/manifest.ts";
import { isolate, Socket, type Frame } from "../request/offline.ts";

const endpoint = "https://fixture.invalid/v1";
const id = "gpt-5.4";

interface Body {
    input: unknown[];
    tools?: { type: string }[];
    tool_choice?: string;
    type?: string;
    stream?: boolean;
}

export function answer(key: string, text: string, tool = false, phase?: "commentary" | "final_answer") {
    const item = {
        type: "message", id: `msg_${key}`, role: "assistant", status: "completed", phase,
        content: [{ type: "output_text", text, annotations: [] }],
    };
    const call = {
        type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "fixture_tool",
        arguments: "{}", status: "completed",
    };
    const output = tool ? [item, call] : [item];
    const start: Frame[] = [
        { type: "response.created", response: { id: key } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text },
    ];
    const end: Frame[] = output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
    end.push({ type: "response.completed", response: { id: key, status: "completed", output } });
    return { start, end, all: [...start, ...end] };
}

type Write = (frames: Frame[]) => void;

export interface Reply {
    frames: Frame[];
    /** Deliver another public delta without completing the main stream. */
    hold?: (finish: Write, write: Write) => void;
}

/** A physical oracle only. No synthetic extension invokes a snapshot method,
 * supplies an event to the binding or hands it any of these requests. */
export async function fixture(t: TestContext, websocket = false, full = true) {
    const { root, dir, state } = isolate(t);
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { Type } = await import("typebox");
    const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    const files: string[] = full ? peers(root) : [];
    const factories = await Promise.all(files.map(async file => {
        const path = join(root, "mpep", file);
        const mod = await import(pathToFileURL(path).href);
        return { path, factory: mod.default?.default ?? mod.default };
    }));
    const wire: { via: "ws" | "http"; body: Body }[] = [];
    const server = {
        reply: (_body: Body): Reply => ({ frames: answer(`main_${wire.length}`, "Main final").all }),
    };
    const route = (via: "ws" | "http", body: Body): Reply => {
        wire.push({ via, body });
        return body.tool_choice === "none"
            ? { frames: answer(`side_${wire.length}`, "Side final").all }
            : server.reply(body);
    };
    t.mock.method(ResponsesWS.prototype as unknown as { _createSocket(url: URL): Socket }, "_createSocket", (url: URL) => {
        assert.equal(url.href, "wss://fixture.invalid/v1/responses");
        const socket = new Socket(serialized => {
            const { frames, hold } = route("ws", JSON.parse(serialized));
            const write: Write = rest => {
                for (const frame of rest) socket.emit("message", JSON.stringify(frame), false);
            };
            hold?.(write, write);
            return frames;
        });
        return socket;
    });
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        assert.equal(req.url, `${endpoint}/responses`);
        const { frames, hold } = route("http", await req.json() as Body);
        return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                const write = (events: Frame[]) => {
                    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
                };
                write(frames);
                if (!hold) return controller.close();
                req.signal.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true });
                hold(rest => { write(rest); controller.close(); }, write);
            },
        }), { headers: { "content-type": "text/event-stream" } });
    });
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
    });
    await runtime.setRuntimeApiKey("openai", "sk-synthetic");
    const model = runtime.getModel("openai", id);
    assert.ok(model && model.baseUrl === endpoint);
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint, models: [{
        id, ws: websocket, "openai-hosted-tools": { web_search: true, image_generation: true },
    }] } } });
    state.tips = full;
    const sessions = new Set<AgentSession>();
    const errors: string[] = [];
    const original = Reflect.get(runtime, "prepareRequest");
    t.after(() => {
        for (const session of sessions) session.dispose();
        runtime.dispose();
        assert.equal(state.network, 0);
        assert.deepEqual(errors, []);
    });

    async function open(enabled = true) {
        const panel = {
            capture: (() => undefined) as BtwCapture,
            binds: 0, resets: 0, disposed: 0, tools: 0, cancelTree: false,
            tool: async () => {}, disable: () => {},
        };
        const create: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
            const settingsManager = sdk.SettingsManager.inMemory({
                compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: "off",
                retry: { enabled: false, provider: { maxRetries: 0 } },
            });
            const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
            loader.getAgentsFiles = () => ({ agentsFiles: [{ path: join(dir, "AGENTS.md"), content: "Synthetic fixture only" }] });
            loader.reload = async () => {
                const loaded = loader.getExtensions();
                const bus = sdk.createEventBus();
                loaded.runtime = sdk.createExtensionRuntime();
                loaded.extensions = [];
                for (const { factory, path } of factories) {
                    loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime, path));
                }
                const extension = (pi: ExtensionAPI) => {
                    pi.on("session_before_tree", () => panel.cancelTree ? { cancel: true } : undefined);
                    if (enabled) panel.disable = bindBtwCapture(pi, {
                        bind(_ctx, capture) { panel.binds++; panel.capture = capture; },
                        reset() { panel.resets++; },
                        dispose() { panel.disposed++; },
                    });
                };
                loaded.extensions.push(await loadExtensionFromFactory(extension, dir, bus, loaded.runtime));
            };
            await loader.reload();
            const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [] };
            const result = await sdk.createAgentSession({
                ...services, sessionManager, sessionStartEvent, model, thinkingLevel: "off",
                customTools: [{
                    name: "fixture_tool", label: "Fixture", description: "Synthetic local tool", parameters: Type.Object({}),
                    async execute() {
                        panel.tools++;
                        await panel.tool();
                        return { content: [{ type: "text", text: "Tool receipt" }], details: { draft: "PRIVATE_DETAIL" } };
                    },
                }],
            });
            sessions.add(result.session);
            return { ...result, services, diagnostics: [] };
        };
        // Deliberately use the same ID across independently owned runners.
        const manager = sdk.SessionManager.inMemory(dir, { id: "shared-name" });
        const initial = await create({ cwd: dir, agentDir: dir, sessionManager: manager });
        const owner = new sdk.AgentSessionRuntime(initial.session, initial.services, create);
        const bind = (session: AgentSession) => session.bindExtensions({ mode: "print", onError: e => errors.push(e.event) });
        owner.setBeforeSessionInvalidate(() => sessions.delete(owner.session));
        owner.setRebindSession(bind);
        await bind(owner.session);
        const dispose = () => {
            sessions.delete(owner.session);
            owner.session.dispose();
        };
        return { panel, owner, manager, bind, dispose, session: initial.session, settings: initial.services.settingsManager };
    }
    return { open, runtime, server, wire, original, count: files.length };
}
