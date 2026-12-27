import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Pi from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const plugin = "responses-openai-hosted-tools";
const userPath = "file:///notes/user-image.png";
const changed = "Edited visible text";
const omitted = "This follow-up was withdrawn";
const source = "https://source.invalid/doc";

interface RequestBody {
    input: {
        role?: string;
        id?: string;
        phase?: string;
        content?: string | { text?: string }[];
    }[];
    tools?: { type: string; name?: string }[];
}

function message(id: string, text: string, cited = false) {
    const annotations = cited ? [{ type: "url_citation", url: source, start_index: 4, end_index: 7 }] : [];
    return {
        type: "message", role: "assistant", id, status: "completed", phase: "commentary",
        content: [{ type: "output_text", text, annotations }],
    };
}

/** Capture the SDK's serialized requests, not the extension's intermediate context. */
function endpoint(t: TestContext) {
    const requests: RequestBody[] = [];
    const image = { type: "image_generation_call", id: "ig_seed", status: "completed", result: "AQ==" };
    let reply: object[] | undefined = [
        message("msg_clean", "See [1]", true),
        message("msg_edited", "Old [1]", true),
        image,
    ];
    t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        const request = new Request(...args);
        assert.equal(request.url, "https://memory.invalid/v1/responses");
        const n = requests.push(await request.json() as RequestBody);
        const output = reply ?? [message("msg_reply_" + n, n === 2 ? omitted : "Synthetic result")];
        reply = undefined;
        const id = "resp_" + n;
        const events = [
            { type: "response.created", response: { id, status: "in_progress" } },
            ...output.flatMap((item, output_index) => [
                { type: "response.output_item.added", output_index, item },
                { type: "response.output_item.done", output_index, item },
            ]),
            { type: "response.completed", response: { id, status: "completed", output } },
        ];
        return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), {
            headers: { "content-type": "text/event-stream" },
        });
    });
    return {
        requests,
        unsolicitedResults() {
            reply = [message("msg_new", "New [1]", true), { ...image, id: "ig_new" }];
        },
    };
}

/** Keep the old metadata on a real Pi edit, and omit the image receipt's follow-up, not the receipt. */
function editHistory(manager: Pi.SessionManager, saved: string) {
    const entries = manager.getBranch();
    const target = entries.find(e => e.type === "message" && e.message.role === "user");
    const answers = entries.filter(e => e.type === "message").filter(e => e.message.role === "assistant");
    const [answer, followUp] = answers;
    assert.ok(target && answer.message.role === "assistant" && followUp.message.role === "assistant");
    assert.ok(followUp.message.content.some(b => b.type === "text" && b.text === omitted));
    const receipt = entries.find(e => e.type === "custom_message" && e.customType === "mpep-image-generation-result");
    assert.ok(receipt?.type === "custom_message");
    assert.equal(receipt.content, "Image generation succeeded. Saved locally:\n" + saved);

    const blocks = answer.message.content;
    const link = pathToFileURL(saved).href;
    assert.equal(blocks.filter(b => "mpepWebSearch" in b).length, 2);
    assert.ok(blocks.some(b => b.type === "text" && "mpepImageGeneration" in b && b.text.includes(link)));
    const content = blocks.map(b => {
        if (b.type !== "text" || !b.textSignature?.includes("msg_edited")) return b;
        assert.ok(b.text.includes(source));
        return { ...b, text: changed };
    });
    assert.ok(content.some(b => b.type === "text" && b.text === changed));
    manager.appendContextEdit(followUp.id, null);
    const leaf = manager.appendContextEdit(answer.id, { content });
    const snapshot = structuredClone(manager.getBranch(leaf));
    return { target: target.id, leaf, link, receipt: receipt.content, snapshot };
}

function checkProjection(requests: RequestBody[], history: ReturnType<typeof editHistory>, ordinary: boolean) {
    // Pi can put the turn prefix and the remaining history into separate compaction calls.
    assert.ok(requests.length > 0);
    const input = requests.flatMap(request => request.input);
    const text = input.flatMap(({ content }) => Array.isArray(content)
        ? content.map(part => part.text) : [content]).join("\n");
    assert.ok(text.includes(userPath), "user-authored file URL");
    assert.ok(text.includes(history.receipt), "successful native path receipt");
    assert.ok(text.includes(changed));
    assert.ok(!text.includes("Old [1]") && !text.includes(omitted));
    const edited = input.find(item => item.role === "assistant" && Array.isArray(item.content) &&
        item.content.some(part => part.text === changed));
    if (ordinary) {
        assert.ok(edited);
        assert.ok(input.some(item => item.id === "msg_clean" && item.phase === "commentary"));
    }
    const serialized = JSON.stringify(input);
    assert.doesNotMatch(serialized, /mpepImageGeneration|mpepWebSearch|textSignature/);
    assert.deepEqual({
        displayLink: text.includes(history.link),
        renderedCitation: text.includes(source),
        originalCitation: text.includes("See [1]"),
        staleId: serialized.includes("msg_edited"),
        stalePhase: edited?.phase,
    }, {
        displayLink: false, renderedCitation: false, originalCitation: true, staleId: false, stalePhase: undefined,
    });
}

test("Hosted Tools: reload projects only marked historical display blocks at all three Pi exits", async t => {
    const previous = process.env;
    const dir = join(process.cwd(), "vb-test", "projection-" + randomUUID());
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", NO_PROXY: "*",
        GOOGLE_CLOUD_API_KEY: "offline-vertex", JITI_FS_CACHE: "false",
    };
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
    });
    const wire = endpoint(t);
    const { resolve } = await import("import-meta-resolve");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const sdk: typeof Pi = await import(new URL("./bundle/index.js", entry).href);
    const ai = await import("@earendil-works/pi-ai");
    const { isReviewedModelCatalogVersion } = await import("../../mpep/shared/model-catalog-compat.ts");
    assert.ok(isReviewedModelCatalogVersion(sdk.VERSION), `Unreviewed Pi SDK: ${sdk.VERSION}`);
    assert.equal(sdk.getAgentDir(), dir);
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    t.after(() => modelRuntime.dispose());
    const base = modelRuntime.getModels("openai").find(m => m.api === "openai-responses");
    assert.ok(base);
    const model = { ...base, baseUrl: "https://memory.invalid/v1", contextWindow: 32_000, maxTokens: 2048 };
    await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");

    // Only persistence is synthetic. Run the real manager command, registry lookup,
    // model rules parser, collectors and image feedback in the same in-memory session.
    const preferences = await import("../../mpep/manager/preferences.ts");
    const storage = await import("../../mpep/responses-openai-hosted-tools/image-generation/storage.ts");
    const enabled = { [plugin]: true };
    const save = t.mock.method(preferences, "writePluginStates", (changes: Record<string, boolean>) => {
        Object.assign(enabled, changes);
    });
    const saved = join(dir, "mpep-cache", "image result.png");
    const store = t.mock.method(storage, "createImageStore", () => async () => saved);
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
        if (args[0] === join(dir, "mpep-cache", "plugins.json")) return JSON.stringify({ version: 1, enabled });
        return read(...args);
    });
    let flags = { web_search: true, image_generation: true, video_read: false };
    let rulesRead = 0;
    const readAsync = fs.promises.readFile;
    t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof readAsync>) => {
        if (args[0] !== join(dir, "models.json")) return readAsync(...args);
        rulesRead++;
        const models = [{ id: model.id, "openai-hosted-tools": flags }];
        return JSON.stringify({ providers: { openai: { models } } });
    });
    syncBuiltinESMExports();
    const { default: manager } = await import("../../mpep/manager/index.ts");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const settingsManager = sdk.SettingsManager.inMemory({
        cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
        compaction: { enabled: false, reserveTokens: 4000, keepRecentTokens: 1024 },
    });
    const sessionManager = sdk.SessionManager.inMemory(dir);
    const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: dir, agentDir: dir, settingsManager, extensionFactories: [manager, hosted],
        noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
        systemPrompt: "Synthetic session", appendSystemPrompt: [],
    });
    // Skip filesystem discovery, not the loader or session reload lifecycle.
    const noPackages = async () => ({ extensions: [], themes: [], skills: [], prompts: [], installFailures: [] });
    t.mock.method(resourceLoader["packageManager"], "resolve", noPackages);
    t.mock.method(resourceLoader["packageManager"], "resolveExtensionSources", noPackages);
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, model, modelRuntime, settingsManager, sessionManager, resourceLoader, tools: [],
    });
    t.after(() => session.dispose());
    const errors: string[] = [];
    await session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
    await session.prompt("Keep my own path: " + userPath);
    assert.deepEqual(errors, []);
    assert.equal(store.mock.callCount(), 1);
    assert.equal(wire.requests.length, 2);
    const history = editHistory(sessionManager, saved);

    // Reload from an actively routed session when disabling the whole plugin.
    for (const mode of ["rules off", "enabled", "plugin off"]) {
        const disabled = mode === "plugin off";
        const active = mode === "enabled";
        flags = { web_search: mode !== "rules off", image_generation: mode !== "rules off", video_read: disabled };
        if (disabled) {
            await session.prompt("/m-mng disable " + plugin);
            assert.equal(save.mock.callCount(), 1);
            assert.equal(enabled[plugin], false);
        }
        const before = resourceLoader.getExtensions().extensions[1];
        const reads = rulesRead;
        await session.reload();
        const loaded = resourceLoader.getExtensions();
        assert.deepEqual(loaded.errors, []);
        const extension = loaded.extensions[1];
        assert.notEqual(extension, before);
        if (sessionManager.getLeafId() === history.leaf) await session.navigateTree(history.target);
        await session.navigateTree(history.leaf);
        const firstAnswer = () => session.messages.find(m => m.role === "assistant");
        const visible = structuredClone(firstAnswer());
        assert.ok(visible?.content.some(b => b.type === "text" && b.text.includes(history.link)));
        const start: number = wire.requests.length;
        if (disabled) wire.unsolicitedResults();
        await session.prompt("tail ".repeat(1050));
        assert.deepEqual(firstAnswer(), visible);
        const normal = wire.requests.slice(start);
        assert.equal(normal.length, 1);
        const tools = normal[0].tools ?? [];
        for (const type of ["web_search", "image_generation"]) {
            assert.equal(tools.some(tool => tool.type === type), active, mode + ": " + type);
        }
        if (disabled) {
            const last = session.messages.at(-1);
            assert.ok(last?.role === "assistant" && last.content[0]?.type === "text");
            assert.equal(last.content[0].text, "New [1]");
            assert.ok(last.content.every(block => !("mpepWebSearch" in block || "mpepImageGeneration" in block)));
            assert.equal(store.mock.callCount(), 1);
        }
        const split = wire.requests.length;
        await session.compact();
        const compact = wire.requests.slice(split);
        await session.navigateTree(history.leaf);
        const branchStart = wire.requests.length;
        const navigation = await session.navigateTree(history.target, { summarize: true });
        assert.ok(navigation.summaryEntry);
        const branch = wire.requests.slice(branchStart);
        assert.deepEqual(errors, []);
        assert.deepEqual(sessionManager.getBranch(history.leaf), history.snapshot);
        assert.equal(rulesRead - reads, disabled ? 0 : 1);
        if (!active) {
            const hostedNames = new Set(["web_search", "image_generation", "video_read", "attach_video"]);
            for (const body of wire.requests.slice(start)) {
                for (const tool of body.tools ?? []) {
                    assert.ok(!hostedNames.has(tool.type) && !hostedNames.has(tool.name ?? ""));
                }
            }
        }
        t.diagnostic(mode + ": rules read=" + (rulesRead - reads) +
            ", ordinary/compaction/branch requests=" + [normal.length, compact.length, branch.length].join("/"));
        await t.test(mode + ": ordinary request", () => checkProjection(normal, history, true));
        await t.test(mode + ": compaction", () => checkProjection(compact, history, false));
        await t.test(mode + ": branch summary", () => checkProjection(branch, history, false));
        if (disabled) {
            assert.equal(extension.tools.size, 0);
            for (const name of ["before_agent_start", "provider_stream_event", "message_end", "turn_end"] as const) {
                assert.ok(!extension.handlers.has(name));
            }
            // The pre-existing owner also listens to each summary preparation.
            assert.equal(extension.handlers.get("context_with_system")?.length, 1);
            assert.equal(extension.handlers.get("session_before_compact")?.length, 2);
            assert.equal(extension.handlers.get("session_before_tree")?.length, 2);
        }
    }
});
