import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";
const ordinary = ["read", "bash", "powershell"];

interface Body {
    input: unknown[];
    tools: { type: string; name: string; description: string }[];
    tool_choice?: string;
}

test("BTW: Pi's active Codemode on loadout is verifiable without running registered hooks", async t => {
    const { root, dir, state } = isolate(t);
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
    const { inspectBranch } = await import("../../../mpep/btw/request/origin.ts");
    const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
        "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
    const wire: Body[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        const request = new Request(url, init);
        assert.equal(request.url, `${endpoint}/responses`);
        const body = await request.json() as Body;
        wire.push(body);
        const reply = answer(`response_${wire.length}`, body.tool_choice === "none" ? "Side only" : "Main only");
        return new Response(reply.all.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "Content-Type": "text/event-stream" },
        });
    });

    // Change the physical endpoint only. The model's own function encoding,
    // strict parameters and Codemode declaration must reach the wire intact.
    state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
    const runtime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
    });
    await runtime.setRuntimeApiKey("openai", "sk-synthetic");
    const model = runtime.getModel("openai", "gpt-4.1");
    assert.ok(model && model.api === "openai-responses" && model.baseUrl === endpoint);
    const manager = sdk.SessionManager.inMemory(dir);
    const settingsManager = sdk.SettingsManager.inMemory({
        codemode: { mode: "on" }, compaction: { enabled: false }, cacheWarming: "off",
        retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
    const loaded = loader.getExtensions();
    const bus = sdk.createEventBus();
    let capture: BtwCapture = () => undefined;
    let scope: SnapshotScope | undefined;
    const observer = (api: ExtensionAPI) => {
        bindBtwCapture(api, {
            bind(ctx, read) {
                capture = read;
                scope = { manager, registry: ctx.modelRegistry, api, model, signal: new AbortController().signal };
            },
            reset() {}, dispose() {},
        });
    };
    loaded.extensions.push(
        await loadExtensionFromFactory(sdk.createCodemodeExtension(), dir, bus, loaded.runtime, "builtin:codemode"),
        await loadExtensionFromFactory(observer, dir, bus, loaded.runtime),
    );
    const { session } = await sdk.createAgentSession({
        cwd: dir, agentDir: dir, sessionManager: manager, settingsManager, model, modelRuntime: runtime,
        resourceLoader: loader, tools: [...ordinary, "edit", "write", "codemode"], thinkingLevel: "off",
    });
    const errors: string[] = [];
    t.after(() => {
        session.dispose();
        runtime.dispose();
        assert.deepEqual(errors, []);
        assert.equal(state.network, 0);
    });
    await session.bindExtensions({ mode: "print", onError: error => errors.push(error.event) });
    await session.prompt("Original question");
    assert.ok(scope);
    const actual = scope;
    const branch = manager.buildSessionProjection();
    const catalog = actual.api.getAllTools();
    const active = actual.api.getActiveTools();
    const main = wire[0];
    assert.deepEqual(main.tools.map(tool => tool.name), [...ordinary, "edit", "write", "codemode"]);
    assert.ok(main.tools.every(tool => tool.type === "function"));
    for (const tool of main.tools) {
        const registered = catalog.find(entry => entry.name === tool.name)!;
        assert.equal(registered.sourceInfo.path, `builtin:${tool.name}`);
        assert.equal(registered.description !== tool.description, ordinary.includes(tool.name));
    }

    await t.test("actual side POST matches Pi's full function declarations and leaves the main branch alone", async () => {
        const before = JSON.stringify(manager.getBranch());
        const lease = await capture(new AbortController().signal);
        assert.ok(lease);
        try {
            assert.deepEqual(await lease.respond({
                question: "Side question", signal: new AbortController().signal, history: [], onDelta() {},
            }), { kind: "done", text: "Side only" });
            assert.equal(wire.length, 2);
            const side = wire[1];
            assert.equal(side.tool_choice, "none");
            assert.deepEqual(side.tools, main.tools);
            assert.deepEqual(side.input.slice(0, main.input.length), main.input);
            assert.match(JSON.stringify(side.input.at(-2)), /Main only/);
            assert.equal(JSON.stringify(manager.getBranch()), before);
        } finally {
            lease.release();
        }
    });

    await t.test("a cloned schema, shadow source, wrong activation or altered declaration is not proof", () => {
        let calls = 0;
        const probe = (entries: ToolInfo[], names = active, mode: "on" | "only" = "on") => {
            const api = {
                getActiveTools: () => names,
                getAllTools: () => entries,
                getSettings: () => ({ codemode: { mode } }),
            };
            return inspectBranch({ ...actual, api }, branch);
        };
        const trap = catalog.map(tool => ({ ...tool, prepareLoadout() { calls++; } }));
        assert.doesNotThrow(() => probe(trap));
        assert.equal(calls, 0);
        assert.throws(() => probe(catalog, active.filter(name => name !== "codemode")));
        assert.throws(() => probe(catalog, active, "only"));
        const readTool = catalog.find(tool => tool.name === "read")!;
        const clonedOutput = { ...readTool, outputSchema: structuredClone(readTool.outputSchema) };
        assert.throws(() => probe(catalog.map(tool => tool === readTool ? clonedOutput : tool)));
        for (const name of [...ordinary, "codemode"]) {
            const original = catalog.find(tool => tool.name === name)!;
            for (const replacement of [
                { ...original, parameters: structuredClone(original.parameters) },
                { ...original, sourceInfo: { ...original.sourceInfo, source: "sdk" } },
                { ...original, sourceInfo: { ...original.sourceInfo, path: "<inline:shadow>" } },
                { ...original, description: `${original.description} altered` },
            ]) {
                assert.throws(() => probe(catalog.map(tool => tool === original ? replacement : tool)));
            }
        }
        for (const fault of ["suffix", "parameters", "sampling"]) {
            const changed = structuredClone(branch);
            const head = changed.messages.find(message => message.role === "system");
            const read = head?.toolsAdded?.find(tool => tool.name === "read");
            assert.ok(read);
            if (fault === "suffix") read.description += "\n\nCodemode: `tools.read(args)` resolves to `string`.";
            if (fault === "parameters") read.parameters = { type: "object", properties: {} };
            if (fault === "sampling") read.constrainedSampling = false;
            assert.throws(() => inspectBranch(actual, changed), /Unverified BTW context/, fault);
        }
    });

    await t.test("an otherwise paired historical custom call cannot use the function-only fallback", () => {
        const id = "call_one|ctc_one";
        const call = { type: "toolCall" as const, name: "codemode", id, arguments: { code: "synthetic" } };
        manager.appendMessage({
            ...ai.fauxAssistantMessage([call], { stopReason: "toolUse" }),
            api: model.api, provider: model.provider, model: model.id,
        });
        manager.appendMessage({
            role: "toolResult", toolCallId: id, toolName: call.name, isError: false, timestamp: 1,
            content: [{ type: "text", text: "Synthetic result" }],
        });
        assert.throws(() => inspectBranch(actual, manager.buildSessionProjection()), /Unverified BTW context/);
    });
});
