import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import type { SnapshotScope } from "../../../mpep/btw/request/origin.ts" with { "resolution-mode": "import" };
import { answer } from "../binding/fixture.ts";
import { isolate, type Frame } from "./offline.ts";

const endpoint = "https://fixture.invalid/v1";

interface Declaration {
    type: string;
    name: string;
    description: string;
    format?: { type: string; syntax: string; definition: string };
}

interface Body {
    tools?: Declaration[];
    input: Array<{ type?: string; role?: string; tools?: Declaration[] }>;
    tool_choice?: string;
    prompt_cache_key?: string;
    previous_response_id?: string;
    store: boolean;
}

function forcedCall(id: string): Frame[] {
    const item = {
        type: "custom_tool_call", name: "codemode", id: "ctc_rejected", call_id: "call_rejected",
        status: "completed", input: "SYNTHETIC_INPUT",
    };
    return [
        { type: "response.created", response: { id } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, status: "completed", output: [item] } },
    ];
}

// Neither model has compatibility overrides. Only the physical address is synthetic.
for (const [id, additional] of [["gpt-5.4", false], ["gpt-6-luna", true]] as const) {
    test(`BTW: native Codemode grammar in ${additional ? "additional_tools" : "tools"}`, async t => {
        const { root, dir, state } = isolate(t);
        const sdk = await import("@earendil-works/pi-coding-agent");
        const ai = await import("@earendil-works/pi-ai");
        const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
        const { inspectBranch } = await import("../../../mpep/btw/request/origin.ts");
        const { loadExtensionFromFactory } = await import(pathToFileURL(join(root,
            "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href);
        const wire: Body[] = [];
        let force = false;
        t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            const request = new Request(url, init);
            assert.equal(request.url, `${endpoint}/responses`);
            const body = await request.json() as Body;
            wire.push(body);
            const key = `response_${wire.length}`;
            const frames = force ? forcedCall(key) : answer(key, body.tool_choice === "none" ? "Side" : "Main").all;
            return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
                headers: { "Content-Type": "text/event-stream" },
            });
        });

        state.models = JSON.stringify({ providers: { openai: { baseUrl: endpoint } } });
        const runtime = await sdk.ModelRuntime.create({
            credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
            modelsPath: join(dir, "models.json"), refreshOnCreate: false, allowModelNetwork: false,
        });
        t.after(() => runtime.dispose());
        await runtime.setRuntimeApiKey("openai", "sk-synthetic");
        const model = runtime.getModel("openai", id);
        assert.ok(model && model.api === "openai-responses" && model.baseUrl === endpoint);
        const settingsManager = sdk.SettingsManager.inMemory({
            codemode: { mode: "on" }, compaction: { enabled: false }, cacheWarming: "off",
            retry: { enabled: false, provider: { maxRetries: 0 } },
        });
        const manager = sdk.SessionManager.inMemory(dir);
        const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
        const loaded = loader.getExtensions();
        const bus = sdk.createEventBus();
        const signal = new AbortController().signal;
        let capture: BtwCapture = () => undefined;
        let scope: SnapshotScope | undefined;
        let mutate: ((body: Body) => void) | undefined;
        let calls = 0;
        const observer = (api: ExtensionAPI) => {
            bindBtwCapture(api, {
                bind(ctx, read) {
                    capture = read;
                    scope = { manager, registry: ctx.modelRegistry, api, model, signal };
                },
                reset() {}, dispose() {},
            });
            // Alter the main payload only after BTW has seen the original hook.
            api.on("before_provider_request", event => { mutate?.(event.payload as Body); });
            api.on("tool_call", () => { calls++; return { block: true, reason: "No execution" }; });
        };
        loaded.extensions.push(
            await loadExtensionFromFactory(sdk.createCodemodeExtension(), dir, bus, loaded.runtime, "builtin:codemode"),
            await loadExtensionFromFactory(observer, dir, bus, loaded.runtime),
        );
        // No read/bash description transform in the first case: activation
        // and source checks must not depend on another tool's description.
        const names = [additional ? "read" : "edit", "codemode", "write"];
        const { session } = await sdk.createAgentSession({
            cwd: dir, agentDir: dir, sessionManager: manager, modelRuntime: runtime, settingsManager,
            model, resourceLoader: loader, tools: names, thinkingLevel: additional ? "high" : "off",
        });
        const errors: string[] = [];
        t.after(() => {
            session.dispose();
            assert.deepEqual(errors, []);
            assert.equal(state.network, 0);
            assert.equal(calls, 0);
        });
        await session.bindExtensions({ mode: "print", onError: error => errors.push(error.event) });
        await session.prompt("Original question");
        assert.ok(scope);
        const actual = scope;
        const branch = manager.buildSessionProjection();
        const main = wire[0];
        const declarations = (body: Body) => additional ? body.input[0].tools! : body.tools!;
        const tools = declarations(main);
        const code = ai.getCurrentTools(branch.messages).find(tool => tool.name === "codemode")!;
        const sampling = code.constrainedSampling;
        assert.ok(sampling && sampling.type === "grammar" && sampling.variants.openai_lark);
        assert.deepEqual(tools.map(tool => tool.name), names);
        assert.deepEqual(tools[1], {
            type: "custom", name: code.name, description: code.description,
            format: { type: "grammar", syntax: "lark", definition: sampling.variants.openai_lark },
        });
        assert.equal(main.input.filter(item => item.type === "additional_tools").length, Number(additional));
        assert.equal(main.input.some(item => item.type === "configuration_update"), additional);
        if (additional) assert.equal(main.tools, undefined);

        await t.test("the side POST preserves the exact declaration but cannot execute a forced call", async () => {
            const before = JSON.stringify(manager.getBranch());
            const lease = await capture(signal);
            assert.ok(lease);
            try {
                const ask = () => lease.respond({ question: "Side?", signal, history: [], onDelta() {} });
                assert.deepEqual(await ask(), { kind: "done", text: "Side" });
                assert.equal(wire.length, 2);
                const side = wire[1];
                const prefix = main.input.filter(item => item.type !== "configuration_update");
                assert.deepEqual(side.input.slice(0, -2), prefix);
                assert.deepEqual(side.tools, main.tools);
                assert.deepEqual(declarations(side), tools);
                assert.equal(side.tool_choice, "none");
                assert.equal(side.store, false);
                assert.equal(side.previous_response_id, undefined);
                assert.equal(side.prompt_cache_key, main.prompt_cache_key);
                assert.doesNotMatch(JSON.stringify(side), /custom_tool_call|configuration_update|reasoning.encrypted_content/);
                force = true;
                assert.deepEqual(await ask(), { kind: "failed" });
                assert.equal(wire.length, 3);
                assert.equal(wire[2].tool_choice, "none");
                assert.equal(calls, 0);
                assert.equal(JSON.stringify(manager.getBranch()), before);
            } finally {
                force = false;
                lease.release();
            }
        });

        await t.test("a lookalike source, inactive tool, altered grammar or third-party grammar is not proof", () => {
            const catalog = actual.api.getAllTools();
            const probe = (active: string[], mode: "on" | "only", shadow = false) => inspectBranch({
                ...actual,
                api: {
                    getSettings: () => ({ codemode: { mode } }), getActiveTools: () => active,
                    getAllTools: () => catalog.map(tool => tool.name === "codemode" && shadow
                        ? { ...tool, sourceInfo: { ...tool.sourceInfo, path: "<inline:shadow>" } } : tool),
                },
            }, branch);
            assert.doesNotThrow(() => probe(names, "on"));
            assert.throws(() => probe(names, "on", true));
            assert.throws(() => probe(names.filter(name => name !== "codemode"), "on"));
            assert.throws(() => probe(names, "only"));
            for (const fault of ["altered", "third-party", "duplicate"]) {
                const changed = structuredClone(branch);
                const head = changed.messages.find(message => message.role === "system");
                const added = head?.toolsAdded;
                assert.ok(added);
                if (fault === "altered") added[1].constrainedSampling = { type: "grammar", variants: { openai_lark: "changed" } };
                if (fault === "third-party") added[2].constrainedSampling = sampling;
                if (fault === "duplicate") added.push(structuredClone(added[1]));
                assert.throws(() => inspectBranch(actual, changed), /Unverified BTW context/, fault);
            }
        });

        await t.test("reject a rewritten, relocated or reordered declaration at the physical POST", async () => {
            for (const fault of ["definition", "syntax", "description", "extra", "order", "position"]) {
                const count = wire.length;
                let hits = 0;
                mutate = body => {
                    const list = declarations(body);
                    const tool = list[1];
                    hits++;
                    if (fault === "definition") tool.format!.definition += " changed";
                    if (fault === "syntax") tool.format!.syntax = "regex";
                    if (fault === "description") tool.description += " changed";
                    if (fault === "extra") Object.assign(tool, { extra: true });
                    if (fault === "order") list.reverse();
                    if (fault === "position") {
                        if (additional) body.tools = body.input.shift()!.tools;
                        else {
                            body.input.unshift({ type: "additional_tools", role: "developer", tools: list });
                            body.tools = undefined;
                        }
                    }
                };
                await session.prompt(`Main ${fault}`);
                mutate = undefined;
                assert.equal(hits, 1);
                const reply = session.messages.at(-1);
                assert.ok(reply?.role === "assistant" && reply.stopReason === "stop");
                assert.equal(wire.length, count + 1);
                assert.equal(await capture(signal), undefined, fault);
                assert.equal(wire.length, count + 1);
            }

            // A later unmodified request on this same branch still works.
            await session.prompt("Restored request");
            const recovered = await capture(signal);
            assert.ok(recovered);
            recovered.release();
        });

        await t.test("a paired historical custom call remains ineligible", () => {
            const call = { type: "toolCall" as const, id: "call_old|ctc_old", name: "codemode", arguments: { code: "old" } };
            manager.appendMessage({
                ...ai.fauxAssistantMessage([call], { stopReason: "toolUse" }),
                api: model.api, provider: model.provider, model: model.id,
            });
            manager.appendMessage({
                role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, timestamp: 1,
                content: [{ type: "text", text: "Old result" }],
            });
            assert.throws(() => inspectBranch(actual, manager.buildSessionProjection()), /Unverified BTW context/);
        });
    });
}
