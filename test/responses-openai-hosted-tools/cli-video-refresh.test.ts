import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, normalize } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Pi from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Terminal } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

const provider = "openai";
const id = "cli-video-probe";
const key = "openai-hosted-tools";
const noop = () => {};

function profile(video: boolean | undefined, override?: boolean, sibling = false) {
    const model = (name: string, video_read?: boolean) => ({
        id: name, api: "openai-responses", baseUrl: "https://fixture.invalid/v1", input: ["text", "image"],
        contextWindow: 128000, maxTokens: 8000, "media-reader": { audio: true },
        [key]: { video_read, web_search: true, image_generation: true },
    });
    const models = [model(id, video), model("sibling", sibling), model("retained", true)];
    const modelOverrides = override === undefined ? undefined : { [id]: { [key]: { video_read: override } } };
    return JSON.stringify({
        providers: {
            [provider]: { models, modelOverrides },
            anthropic: { models: [model(id, true)] },
        },
    });
}

// Inspect the serialized Responses input. A historical text receipt is not a live reference.
interface Frame {
    tools: { type: string; name?: string; parameters?: { properties: Record<string, unknown> } }[];
    input: { type?: string; content?: string | { type: string; video_id?: string; text?: string }[] }[];
}

function references(frame: Frame) {
    return frame.input.flatMap(item => Array.isArray(item.content)
        ? item.content.filter(part => part.type === "input_video_reference").map(part => part.video_id)
        : []);
}

function checkTools(frame: Frame, video: boolean) {
    assert.equal(frame.tools.some(tool => tool.type === "video_read"), video);
    assert.equal(frame.tools.some(tool => tool.name === "attach_video"), video);
    assert.ok(frame.tools.some(tool => tool.type === "web_search"));
    assert.ok(frame.tools.some(tool => tool.type === "image_generation"));
    assert.ok(frame.tools.find(tool => tool.name === "read_media")?.parameters?.properties.audio);
}

function endpoint(t: TestContext) {
    const frames: Frame[] = [];
    let next: object | undefined;
    t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        const request = new Request(...args);
        assert.equal(request.url, "https://fixture.invalid/v1/responses");
        const n = frames.push(await request.json() as Frame);
        const item = next ?? {
            type: "message", id: "msg_" + n, role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "Answer " + n, annotations: [] }],
        };
        next = undefined;
        const response = { id: "resp_" + n, status: "completed", output: [item] };
        const events = [
            { type: "response.created", response: { id: response.id, status: "in_progress" } },
            { type: "response.output_item.added", item, output_index: 0 },
            { type: "response.output_item.done", item, output_index: 0 },
            { type: "response.completed", response },
        ];
        return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    });
    return { frames, issue(item?: object) { next = item; } };
}

// Run the real selector and Esc handler, never the process terminal or interactive loop.
interface Selector {
    refreshStatusSuccess: boolean;
    errorMessage?: string;
    handleInput(key: string): void;
}

interface Cli {
    setupEditorSubmitHandler(): void;
    defaultEditor: { onSubmit(text: string): Promise<void> };
    createExtensionUIContext(): Pi.ExtensionUIContext;
    editorContainer: { children: unknown[] };
    renderer: { requestRender(): void };
    themeController: { applyFromSettings(): void };
    footerDataProvider: { dispose(): void };
}

const terminal: Terminal = {
    columns: 100, rows: 36, kittyProtocolActive: false,
    start: noop, stop: noop, write: noop, moveBy: noop, hideCursor: noop, showCursor: noop,
    clearLine: noop, clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop,
    setProgramStatus: noop, drainInput: async () => {},
};

async function fixture(t: TestContext) {
    const root = join(process.cwd(), "mpep");
    const dir = join(process.cwd(), "vb-test", "video-selector-" + randomUUID());
    const path = join(dir, "models.json");
    const file = { text: profile(true), reads: 0 };
    const previous = process.env;
    process.env = {
        PI_CODING_AGENT_DIR: dir, HOME: dir, USERPROFILE: dir, PI_OFFLINE: "1",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false",
    };
    const probes: string[] = [];
    const reader = {
        async probe(name: string) {
            probes.push(name);
            return { durationSeconds: 3, width: 640, height: 360, sourceFps: 24, hasAudio: false };
        },
    };
    const slot = "video-selector-reader-" + randomUUID();
    Object.defineProperty(globalThis, slot, { value: reader, configurable: true });
    t.after(() => {
        Reflect.deleteProperty(globalThis, slot);
        process.env = previous;
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
    const exists = fs.existsSync;
    t.mock.method(fs, "existsSync", (name: string) =>
        !String(name).startsWith(dir) && basename(String(name)) !== ".git" && exists(name));
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        const name = args[0];
        if (name === join(dir, "mpep-cache", "plugins.json")) {
            return JSON.stringify({ version: 1, enabled: { "responses-openai-hosted-tools": true, "media-reader": true } });
        }
        if (typeof name === "string" && normalize(name) === join(root, "shared", "media", "reader.ts")) {
            return "export const createReader = () => globalThis[" + JSON.stringify(slot) + "];";
        }
        return read(...args);
    });
    // The strict plugin readers and Pi's catalog loader all see the same synthetic file.
    const readAsync = fs.promises.readFile;
    t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof readAsync>) => {
        if (args[0] === path) {
            file.reads++;
            return file.text;
        }
        if (String(args[0]).startsWith(dir)) throw Object.assign(new Error("Absent"), { code: "ENOENT" });
        return readAsync(...args);
    });
    syncBuiltinESMExports();
    const server = endpoint(t);
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const sdk: typeof Pi = await import(new URL("./bundle/index.js", entry).href);
    const ai = await import("@earendil-works/pi-ai");
    const { isReviewedModelCatalogVersion } = await import("../../mpep/shared/model-catalog-compat.ts");
    assert.ok(isReviewedModelCatalogVersion(sdk.VERSION), `Unreviewed Pi SDK: ${sdk.VERSION}`);
    assert.equal(sdk.getAgentDir(), dir);
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(), allowModelNetwork: false,
    });
    await runtime.setRuntimeApiKey(provider, "synthetic-key");
    const model = runtime.getModel(provider, id);
    assert.ok(model);
    const original = Reflect.get(runtime, "recomposeProvider");
    let registry: Pi.ExtensionContext["modelRegistry"];
    let selections = 0;
    const observe = (pi: Pi.ExtensionAPI) => {
        pi.on("session_start", (_event, ctx) => { registry = ctx.modelRegistry; });
        pi.on("model_select", () => { selections++; });
    };
    const settingsManager = sdk.SettingsManager.inMemory({
        cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager, extensionFactories: [observe],
        systemPrompt: "Memory only", appendSystemPrompt: [],
    });
    const paths = ["responses-openai-hosted-tools", "media-reader"].map(name => join(root, name, "index.ts"));
    resourceLoader.reload = async () => {
        const loaded: ReturnType<Pi.DefaultResourceLoader["getExtensions"]> =
            await resourceLoader["loadFinalExtensionSet"](paths, undefined);
        assert.deepEqual(loaded.errors, []);
        assert.deepEqual(loaded.extensions.slice(0, paths.length).map(extension => extension.path), paths);
        resourceLoader["extensionsResult"] = loaded;
    };
    await resourceLoader.reload();
    const services = { cwd: dir, agentDir: dir, settingsManager, resourceLoader, modelRuntime: runtime, diagnostics: [] };
    const { session } = await sdk.createAgentSessionFromServices({
        services, sessionManager: sdk.SessionManager.inMemory(dir), model, tools: ["attach_video", "read_media"],
    });
    const host = new sdk.AgentSessionRuntime(session, services, async () => assert.fail("Unexpected session change"));
    const cli = new sdk.InteractiveMode(host, { terminal, tuiMode: "regular", initialThemeSetting: "system" }) as unknown as Cli;
    const errors: string[] = [];
    const report = (message: string) => { errors.push(message); };
    Object.assign(cli, {
        showError: report, showWarning: report, showStatus: noop, setupAutocompleteProvider: noop,
        showLoadedResources: noop, setupExtensionShortcuts: noop, rebuildChatFromMessages: noop,
        resetExtensionUI: noop, applyRuntimeSettings: noop,
    });
    cli.themeController.applyFromSettings = noop;
    cli.renderer.requestRender = noop;
    t.after(async () => {
        cli.footerDataProvider.dispose();
        session.dispose();
        await runtime.dispose();
        assert.equal(Reflect.get(runtime, "recomposeProvider"), original);
        assert.deepEqual(errors, []);
    });
    cli.setupEditorSubmitHandler();
    const bind = () => session.bindExtensions({
        mode: "tui", uiContext: cli.createExtensionUIContext(), onError: event => report(event.error),
    });
    await bind();
    const { usesNativeVideo } = await import("../../mpep/shared/media/access.ts");
    const native = (name = id, owner = provider) => usesNativeVideo(registry, { ...model, provider: owner, id: name });
    const submit = (text: string) => cli.defaultEditor.onSubmit(text);
    async function selector() {
        const reads = file.reads;
        const done = Promise.withResolvers<Selector>();
        cli.renderer.requestRender = () => {
            const current = cli.editorContainer.children[0] as Selector;
            if (current?.refreshStatusSuccess || current?.errorMessage) done.resolve(current);
        };
        await submit("/model");
        const current = await done.promise;
        cli.renderer.requestRender = noop;
        assert.ok(current.refreshStatusSuccess, current.errorMessage ?? "Catalog refresh failed");
        assert.equal(file.reads, reads + 1);
        const atRefresh = native();
        current.handleInput("\x1b");
        assert.equal(cli.editorContainer.children[0], cli.defaultEditor);
        assert.equal(session.model, model);
        assert.equal(selections, 0);
        return atRefresh;
    }
    async function turn(text: string, item?: object) {
        const reads = file.reads;
        const start = server.frames.length;
        server.issue(item);
        await session.prompt(text);
        assert.equal(file.reads, reads, "A prompt must not reload the profile");
        assert.deepEqual(errors, []);
        return server.frames.slice(start);
    }
    return { file, turn, selector, probes, session, native, bind, runtime, reload: () => submit("/reload") };
}

test("Hosted Tools: /model then Esc cuts off the registered video without rewriting history", async t => {
    const { file, turn, selector, probes, session, bind, reload } = await fixture(t);
    const seed = await turn("Inspect the clip", {
        type: "function_call", id: "fc_attach", call_id: "attach", name: "attach_video", status: "completed",
        arguments: JSON.stringify({ path: "clip.mp4" }),
    });
    assert.equal(seed.length, 2);
    checkTools(seed[1], true);
    const [video_id] = references(seed[1]);
    assert.ok(video_id);
    const metadata = (n: number) => ({
        type: "video_metadata_call", execution: "client", id: "vm_" + n, call_id: "meta_" + n, video_id,
    });
    file.text = profile(false);
    const before = await turn("Edited only", metadata(1));
    assert.deepEqual(references(before[0]), [video_id]);
    assert.ok(before[1].input.some(item => item.type === "video_metadata_call_output"));
    assert.equal(probes.length, 2);
    const history = structuredClone(session.messages);
    const atRefresh = await selector();
    assert.deepEqual(session.messages, history);

    // Ask for the exact old ID even if the server was not offered a native tool.
    const after = await turn("Try the old ID", metadata(2));
    assert.equal(probes.length, 2, "No new probe of the registered clip");
    assert.equal(atRefresh, false);
    assert.equal(after.length, 1);
    checkTools(after[0], false);
    assert.deepEqual(references(after[0]), []);
    const [plain] = await turn("Continue in text");
    assert.match(JSON.stringify(plain.input), /Inspect the clip/);
    assert.match(JSON.stringify(plain.input), /Answer 2/);
    const answer = session.messages.at(-1);
    assert.ok(answer?.role === "assistant" && answer.stopReason === "stop");
    assert.deepEqual(session.messages.slice(0, history.length), history);

    file.text = profile(true);
    assert.equal(await selector(), false, "An ordinary refresh cannot restore a grant");
    const reads = file.reads;
    await bind();
    assert.equal(file.reads, reads, "Rebinding the same UI must keep the revocation");
    const [rebound] = await turn("Same session");
    checkTools(rebound, false);
    assert.deepEqual(references(rebound), []);
    await reload();
    const [fresh] = await turn("Strict reload");
    checkTools(fresh, true);
    assert.deepEqual(references(fresh), [], "Loading fresh rules must not revive old video IDs");
});

test("Hosted Tools: only an installed, explicit video denial on the matching physical model counts", async t => {
    const { file, native, selector, runtime, turn } = await fixture(t);
    file.text = profile(undefined, undefined, true);
    assert.equal(await selector(), true, "Missing is not an explicit revocation");
    assert.equal(native("sibling"), false, "A different model cannot acquire a new grant");
    file.text = profile(false, true);
    assert.equal(await selector(), true, "Explicit override wins over the model entry");
    file.text = profile(true, false);
    const previous = runtime.getProvider(provider);
    await runtime.refresh({ providers: ["anthropic"], allowNetwork: false });
    assert.equal(runtime.getProvider(provider), previous);
    assert.equal(native(), true, "Loading a snapshot for another provider is not installation");
    checkTools((await turn("Unchanged provider"))[0], true);
    assert.equal(await selector(), false);
    assert.equal(native("retained"), true, "Revocation must not disable every model of the provider");
    assert.equal(native(id, "anthropic"), true, "The same ID on another provider is independent");
    checkTools((await turn("Override disabled"))[0], false);
});
