import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const toolNames = ["finish", "blocked", "ordinary", "failure"] as const;
type Tool = typeof toolNames[number];
interface Scenario {
    tools?: Tool[];
    secondImage?: boolean;
    failWrite?: boolean;
    failResponse?: boolean;
    abortBeforeReceipt?: boolean;
    priorContinuation?: boolean;
}

// Only a recognizable container boundary for the fake file handle. No real image or filesystem writes.
const bytes = Buffer.from("GIF89aoffline;").toString("base64");
function reply(turn: number, scenario: Scenario) {
    const id = `resp_${turn}`;
    const calls = turn === 0 ? scenario.tools ?? [] : [];
    const output: object[] = calls.map((name, index) => ({
        type: "function_call", name, id: `fc_${index}`, call_id: `call_${index}`, arguments: "{}", status: "completed",
    }));
    if (turn === 0 || (turn === 1 && scenario.secondImage)) {
        output.push({ type: "image_generation_call", id: `ig_${turn}`, status: "completed", result: bytes });
    }
    const events = [
        { type: "response.created", response: { id } },
        ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
        scenario.failResponse
            ? { type: "response.failed", response: { id, status: "failed", error: { code: "invalid_prompt", message: "fixture denial" } } }
            : { type: "response.completed", response: { id, status: "completed", output } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    });
}

/** Keep Pi's parser, tool execution, session projection and turn decisions real. */
async function run(t: TestContext, scenario: Scenario) {
    const dir = join(process.cwd(), "vb-test", `image-feedback-${randomUUID()}`);
    const previous = process.env;
    process.env = {
        HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_CLOUD_API_KEY: "offline-vertex",
    };
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        process.env = previous;
    });
    type Input = { type?: string; role?: string; content?: unknown }[];
    const requests: Input[] = [];
    t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
        const body = await new Request(...args).json() as { input: Input };
        requests.push(body.input);
        return reply(requests.length - 1, scenario);
    });

    const sdk = await import("@earendil-works/pi-coding-agent");
    assert.equal(sdk.getAgentDir(), dir);
    const ai = await import("@earendil-works/pi-ai");
    const { Type } = await import("typebox");
    const { resolve } = await import("import-meta-resolve");
    const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
    const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
    const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    t.after(() => modelRuntime.dispose());
    const model = modelRuntime.getModels("openai").find(candidate => candidate.api === "openai-responses");
    assert.ok(model);
    await modelRuntime.setRuntimeApiKey(model.provider, "offline-test");
    const settingsManager = sdk.SettingsManager.inMemory({
        compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
    const loaded = resourceLoader.getExtensions();
    const decisions: boolean[] = [];
    const setup = async (api: ExtensionAPI) => {
        api.on("tool_call", event => {
            if (event.toolName === "blocked") return { block: true, terminate: true, reason: "fixture block" };
        });
        api.on("turn_end", (event, ctx) => {
            if (event.turnIndex !== 0) return;
            if (scenario.abortBeforeReceipt) ctx.abort();
            if (scenario.priorContinuation) return { continue: true };
        });
        await hosted(api);
        api.on("turn_end", event => { decisions.push(event.continue); });
    };
    loaded.extensions.push(await loadExtensionFromFactory(setup, dir, sdk.createEventBus(), loaded.runtime));
    const executed: string[] = [];
    const manager = sdk.SessionManager.inMemory(dir);
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, modelRuntime, model, settingsManager, resourceLoader, sessionManager: manager,
        tools: [...toolNames],
        customTools: toolNames.map(name => ({
            name, label: name, description: "Offline fixture", parameters: Type.Object({}),
            async execute() {
                executed.push(name);
                if (name === "failure") throw new Error("fixture failure");
                return { content: [{ type: "text" as const, text: name }], details: {}, terminate: name === "finish" };
            },
        })),
    });
    t.after(() => session.dispose());

    const models = [{ id: model.id, "openai-hosted-tools": { image_generation: true } }];
    const read = t.mock.method(fs, "readFile", async (file: unknown) => {
        assert.equal(file, join(dir, "models.json"));
        return JSON.stringify({ providers: { openai: { models } } });
    });
    syncBuiltinESMExports();
    const errors: string[] = [];
    await session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });
    read.mock.restore();

    const saved: string[] = [];
    t.mock.method(fs, "mkdir", async () => {});
    t.mock.method(fs, "lstat", async () => ({ isDirectory: () => true }));
    t.mock.method(fs, "unlink", async () => {});
    t.mock.method(fs, "open", async (file: string) => ({
        async writeFile() {
            if (scenario.failWrite) throw new Error("fixture write failure");
            saved.push(file);
        },
        async close() {},
    }));
    syncBuiltinESMExports();
    await session.prompt("synthetic");
    assert.deepEqual(errors, []);
    const answers = session.messages.filter(message => message.role === "assistant");
    const results = session.messages.filter(message => message.role === "toolResult");
    const receipts = manager.getBranch().flatMap(entry => entry.type === "custom_message" &&
        entry.customType === "mpep-image-generation-result" ? [entry] : []);
    if (scenario.failResponse) assert.equal(answers[0].stopReason, "error");
    const expected = scenario.failWrite || scenario.failResponse ? 0 : scenario.secondImage ? 2 : 1;
    assert.equal(saved.length, expected);
    assert.equal(receipts.length, scenario.abortBeforeReceipt ? 0 : expected);
    for (const [index, file] of saved.entries()) {
        const block = answers[index].content.at(-1);
        assert.ok(block?.type === "text" && block.text.includes(pathToFileURL(file).href));
        if (scenario.abortBeforeReceipt) continue;
        const receipt = `Image generation succeeded. Saved locally:\n${file}`;
        assert.equal(receipts[index].display, false);
        assert.equal(receipts[index].content, receipt);
        if (requests[index + 1]) {
            const next = requests[index + 1];
            assert.equal(next.at(-1)?.role, "user");
            assert.deepEqual(next.at(-1)?.content, [{ type: "input_text", text: receipt }]);
            assert.doesNotMatch(JSON.stringify(next), /file:\/\/|mpepImageGeneration/);
        }
    }
    return { requests, decisions, executed, results };
}

for (const [tools, turns] of [
    [["finish"], 1],
    [["blocked"], 1],
    [["finish", "blocked"], 1],
    [["ordinary"], 2],
    [["failure"], 2],
    [["finish", "ordinary"], 2],
    [["blocked", "failure"], 2],
] as const) {
    test(`Image feedback: Pi owns the tool batch (${tools.join(", ")})`, async t => {
        const { requests, decisions, executed, results } = await run(t, { tools: [...tools] });
        assert.deepEqual(executed, tools.filter(name => name !== "blocked"));
        assert.deepEqual(results.map(result => result.isError), tools.map(name => name === "blocked" || name === "failure"));
        assert.equal(requests.length, turns);
        assert.equal(decisions[0], false, "No explicit continuation for tool results");
        if (turns === 2) assert.equal(requests[1].filter(item => item.type === "function_call_output").length, tools.length);
    });
}

test("Image feedback: only the first receipt can wake an image-only chain", async t => {
    const images = await run(t, { secondImage: true });
    assert.deepEqual(images.decisions, [true, false]);
    assert.equal(images.requests.length, 2);
});

test("Image feedback: a natural tool turn consumes the same one-receipt opportunity", async t => {
    const { decisions, requests } = await run(t, { tools: ["ordinary"], secondImage: true });
    assert.deepEqual(decisions, [false, false]);
    assert.equal(requests.length, 2);
});

test("Image feedback: do not veto another extension's continuation", async t => {
    const { decisions, requests } = await run(t, { tools: ["finish"], priorContinuation: true });
    assert.deepEqual(decisions, [true, false]);
    assert.equal(requests.length, 2);
});

for (const scenario of ["failWrite", "failResponse", "abortBeforeReceipt"] as const) {
    test(`Image feedback: no receipt or wake-up on ${scenario}`, async t => {
        const { decisions, requests } = await run(t, { [scenario]: true });
        assert.deepEqual(decisions, [false]);
        assert.equal(requests.length, 1);
    });
}
