import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type {
    AgentSession, CreateAgentSessionRuntimeFactory, ExtensionAPI, ExtensionUIContext,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

// Pi's public Responses types don't include the native video items.
interface Frame {
    type: string;
    tools?: { type: string }[];
    input: {
        type?: string;
        call_id?: string;
        content?: { type: string; video_id?: string; text?: string }[];
    }[];
}

function references(frame: Frame) {
    return frame.input.flatMap(item => Array.isArray(item.content)
        ? item.content.filter(part => part.type === "input_video_reference").map(part => part.video_id)
        : []);
}

function message(id: string, text: string, annotations: object[] = []) {
    return {
        type: "message", id, role: "assistant", status: "completed", phase: "commentary",
        content: [{ type: "output_text", text, annotations }],
    };
}

const citation = message("msg_cite", "See [1]", [
    { type: "url_citation", url: "https://source.invalid/doc", start_index: 4, end_index: 7 },
]);
const image = {
    type: "image_generation_call", id: "ig_result", status: "completed",
    result: Buffer.from("GIF89aoffline;").toString("base64"),
};

/** Only replace the physical socket. Inspect the serialized, post-overlay requests. */
class Socket extends EventEmitter {
    readonly platformSocket = this;
    readyState = 0;

    constructor(private readonly respond: (frame: Frame) => { id: string; output: object[] }) {
        super();
        queueMicrotask(() => {
            this.readyState = 1;
            this.emit("open");
        });
    }

    send(bytes: string) {
        const { id, output } = this.respond(JSON.parse(bytes));
        const emit = (event: object) => this.emit("message", JSON.stringify(event), false);
        emit({ type: "response.created", response: { id, status: "in_progress" } });
        for (const [output_index, item] of output.entries()) {
            emit({ type: "response.output_item.added", output_index, item });
            emit({ type: "response.output_item.done", output_index, item });
        }
        emit({ type: "response.completed", response: { id, status: "completed", output } });
    }

    close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close", code, "");
    }
    terminate() { this.close(1006); }
}

type Boundary = "after attachment" | "after response.completed" | "after image staging";

async function fixture(t: TestContext, rebind?: Boundary) {
    const dir = join(process.cwd(), "vb-test", `hosted-rebind-${randomUUID()}`);
    const previous = process.env;
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    const sessions = new Set<AgentSession>();
    const errors: string[] = [];
    const http = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected HTTP fallback"));
    t.after(() => {
        for (const session of sessions) session.dispose();
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
        assert.equal(http.mock.callCount(), 0);
        assert.deepEqual(errors, []);
    });

    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    assert.equal(sdk.getAgentDir(), dir);
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    t.after(() => modelRuntime.dispose());
    const base = modelRuntime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(base);
    const model = { ...base, baseUrl: "https://model.invalid/v1" };
    await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");

    const probes: string[] = [];
    const media = await import("../../mpep/shared/media/index.ts");
    t.mock.method(media, "createMediaReader", () => ({
        async probe(file: string) {
            probes.push(file);
            return { durationSeconds: 3, width: 640, height: 360, sourceFps: 24, hasAudio: false };
        },
    }));
    const { default: ws } = await import("../../mpep/responses-ws/index.ts");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const { ResponsesWS } = await import("openai/resources/responses/ws");
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);

    // No workspace, profile, video or generated image exists on disk.
    const saved: string[] = [];
    const flags = { video_read: true, web_search: true, image_generation: true };
    const models = [{ id: model.id, ws: true, "openai-hosted-tools": flags }];
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        if (args[0] === join(dir, "mpep-cache", "plugins.json")) {
            return JSON.stringify({ version: 1, enabled: { "responses-ws": true, "responses-openai-hosted-tools": true } });
        }
        return read(...args);
    });
    t.mock.method(fs.promises, "readFile", async (file: string) => {
        assert.equal(file, join(dir, "models.json"));
        return JSON.stringify({ providers: { openai: { models } } });
    });
    t.mock.method(fs.promises, "mkdir", async () => {});
    t.mock.method(fs.promises, "lstat", async () => ({ isDirectory: () => true }));
    t.mock.method(fs.promises, "open", async (file: string) => ({
        async writeFile(bytes: Buffer) {
            assert.equal(bytes.toString("base64"), image.result);
            saved.push(file);
        },
        async close() {},
    }));
    t.mock.method(fs.promises, "unlink", async () => assert.fail("Unexpected image rollback"));
    syncBuiltinESMExports();

    const frames: Frame[] = [];
    const sockets: Socket[] = [];
    function respond(frame: Frame) {
        assert.equal(frame.type, "response.create");
        const n = frames.push(frame);
        const id = `resp_${n}`;
        if (n === 1) return { id, output: [{
            type: "function_call", id: "fc_attach", call_id: "attach", name: "attach_video",
            arguments: JSON.stringify({ path: "clip.mp4" }), status: "completed",
        }] };
        const [video_id] = references(frame);
        if (n === 2 && video_id) {
            const metadata = { type: "video_metadata_call", execution: "client", id: "vm_1", call_id: "meta", video_id };
            // A separate invalid result should warn the newly bound UI, not the previous one.
            const invalid = rebind === "after response.completed" ? [{ ...image, id: "ig_bad", result: "invalid" }] : [];
            return { id, output: [metadata, citation, image, ...invalid] };
        }
        return { id, output: [message(`msg_${n}`, "Finished")] };
    }
    t.mock.method(ResponsesWS.prototype as unknown as { _createSocket(): Socket }, "_createSocket", () => {
        const socket = new Socket(respond);
        sockets.push(socket);
        return socket;
    });

    const notifications: string[][] = [];
    const bind = async (session: AgentSession) => {
        const notices: string[] = [];
        notifications.push(notices);
        const uiContext = { notify: (text: string) => notices.push(text) } as unknown as ExtensionUIContext;
        await session.bindExtensions({ mode: "tui", uiContext, onError: event => errors.push(event.error) });
        assert.equal(session.extensionRunner.createContext().ui.notify, uiContext.notify);
    };
    const create: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
        const settingsManager = sdk.SettingsManager.inMemory({
            cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        // Register after Hosted Tools, so each boundary observes real collector/bridge state.
        const observe = (pi: ExtensionAPI) => {
            pi.on("turn_end", async () => {
                if (rebind === "after attachment" && frames.length === 1) await bind(session);
            });
            pi.on("provider_stream_event", async ({ data }) => {
                if (rebind === "after response.completed" && frames.length === 2 &&
                    (data as { type: string }).type === "response.completed") await bind(session);
            });
            pi.on("message_end", async ({ message }) => {
                if (rebind === "after image staging" && frames.length === 2 && message.role === "assistant") {
                    await bind(session);
                }
            });
        };
        resourceLoader.reload = async () => {
            const loaded = resourceLoader.getExtensions();
            loaded.runtime = sdk.createExtensionRuntime();
            loaded.extensions = [];
            const bus = sdk.createEventBus();
            for (const factory of [ws, hosted, observe]) {
                loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime));
            }
        };
        await resourceLoader.reload();
        const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader, modelRuntime, diagnostics: [] };
        const result = await sdk.createAgentSession({
            ...services, sessionManager, sessionStartEvent, model, tools: ["attach_video"],
        });
        const { session } = result;
        sessions.add(session);
        return { ...result, services, diagnostics: [] };
    };
    async function host() {
        const sessionManager = sdk.SessionManager.inMemory(dir, { id: "same" });
        const initial = await create({ cwd: dir, agentDir: dir, sessionManager });
        const owner = new sdk.AgentSessionRuntime(initial.session, initial.services, create);
        owner.setBeforeSessionInvalidate(() => sessions.delete(owner.session));
        owner.setRebindSession(bind);
        await bind(owner.session);
        return owner;
    }
    const owner = await host();
    const { session } = owner;
    const runner = session.extensionRunner;
    await session.prompt("Inspect the clip");
    assert.equal(session.extensionRunner, runner);
    assert.deepEqual(errors, []);
    return { owner, session, host, bind, frames, sockets, notifications, saved, probes, dir, flags };
}

for (const boundary of [undefined, "after attachment", "after response.completed", "after image staging"] as const) {
    test(`Hosted Tools: preserve the physical request and results ${boundary ?? "without a rebind"}`, async t => {
        const { session, frames, sockets, notifications, saved, probes, dir } = await fixture(t, boundary);
        assert.equal(sockets.length, 1);
        assert.equal(notifications.length, boundary ? 2 : 1);
        for (const name of ["web_search", "image_generation", "video_read"]) {
            assert.ok(frames[1].tools?.some(tool => tool.type === name), `missing hosted tool: ${name}`);
        }
        const [id] = references(frames[1]);
        assert.ok(id?.startsWith("vid_"));
        const blocks = session.messages.flatMap(m => m.role === "assistant" ? m.content : []);
        assert.equal(blocks.filter(block => "mpepWebSearch" in block).length, 1, "citation");
        assert.equal(blocks.filter(block => "mpepImageGeneration" in block).length, 1, "image");
        assert.equal(saved.length, 1);
        const receipts = session.sessionManager.getBranch().filter(entry => entry.type === "custom_message" &&
            entry.customType === "mpep-image-generation-result");
        assert.equal(receipts.length, 1, "staged receipt");
        assert.equal(frames.length, 3, "one native continuation");
        assert.deepEqual(references(frames[2]), [id]);
        assert.deepEqual(probes, [join(dir, "clip.mp4"), join(dir, "clip.mp4")]);
        const { input } = frames[2];
        assert.deepEqual(input.filter(item => item.type === "video_metadata_call_output").map(i => i.call_id), ["meta"]);
        assert.deepEqual(input.find(item => item.type === "message"), citation);
        assert.equal(input.at(-1)?.content?.[0]?.text, `Image generation succeeded. Saved locally:\n${saved[0]}`);
        assert.equal(notifications[0].length, 0);
        if (boundary === "after response.completed") assert.equal(notifications[1].length, 1);
    });
}

test("Hosted Tools: an idle rebind retains only the live runner's grant", async t => {
    const { host, session, bind, frames, sockets } = await fixture(t);
    const ids = references(frames[1]);
    assert.equal(ids.length, 1);
    const other = await host();
    await other.session.prompt("No attachment here");
    assert.deepEqual(references(frames.at(-1)!), []);
    await bind(session);
    await other.dispose(); // Same string ID; SDK cleanup must not retire the first runner.
    await session.prompt("Continue");
    assert.deepEqual(references(frames.at(-1)!), ids);
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].readyState, 1);
});

for (const change of ["new session", "reload", "tree", "revoked receipt", "same-ID reset"]) {
    test(`Hosted Tools: no grant survives ${change} and a new UI`, async t => {
        const { owner, session, frames, bind, flags } = await fixture(t);
        const { extensionRunner, sessionManager } = session;
        assert.equal(references(frames[2]).length, 1);
        if (change === "new session") {
            assert.equal((await owner.newSession()).cancelled, false);
            assert.notEqual(owner.session.sessionManager, sessionManager);
        } else if (change === "reload") {
            await session.reload();
            assert.notEqual(session.extensionRunner, extensionRunner);
            assert.equal(session.sessionManager, sessionManager);
        } else if (change === "same-ID reset") {
            // An in-place reset changes neither the registry nor the in-memory file name.
            flags.web_search = false;
            sessionManager.newSession({ id: sessionManager.getSessionId() });
            session.refreshContext();
        } else {
            const receipt = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
            assert.ok(receipt);
            if (change === "tree") {
                // Keep the original successful attachment in the branch: pruning alone cannot pass this test.
                assert.equal((await session.navigateTree(receipt.id)).cancelled, false);
            } else {
                sessionManager.appendContextEdit(receipt.id, null);
                session.refreshContext();
            }
        }
        await bind(owner.session);
        const count = frames.length;
        await owner.session.prompt("Fresh request");
        assert.equal(frames.length, count + 1);
        assert.deepEqual(references(frames[count]), []);
        assert.ok(frames[count].tools?.some(tool => tool.type === "video_read"));
        assert.equal(frames[count].tools?.some(tool => tool.type === "web_search"), flags.web_search);
    });
}
