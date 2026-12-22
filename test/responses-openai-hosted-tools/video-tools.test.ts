import assert from "node:assert/strict";
import test from "node:test";
import type {
    Message, Model, Provider, StreamOptions, Tool, TranscriptContext,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const videoTools = () => import("../../mpep/responses-openai-hosted-tools/video-tools.ts");
const overlay = () => import("../../mpep/responses-ws/provider-overlay.ts");
const sdk = () => import("@earendil-works/pi-ai");

const generic = "read_video";
const attach = "attach_video";
const physical = { api: "openai-responses", provider: "fixture", id: "explicit" } as Model<string>;
const off = { ...physical, id: "other" };
const selected = { ...physical, api: "pi-virtual", id: "virtual" };
const request = { onPayload: (payload: unknown) => payload };
const tool = (name: string, description = name): Tool => ({ name, description, parameters: { type: "object" } });

function history(): Message[] {
    return [
        {
            role: "system", timestamp: 1, content: "Keep read_video in this text.",
            toolsAdded: [tool("read"), tool(attach, "old"), tool(generic)],
        },
        { role: "user", timestamp: 2, content: "attach_video" },
        {
            role: "system", timestamp: 3, content: "Delta", sections: { other: "unchanged" },
            toolsRemoved: [{ name: attach }, { name: generic }],
            toolsAdded: [tool(attach, "current"), tool(generic), tool("edit")],
        },
    ];
}

/** Use real Pi transcript semantics, but no provider, user profile or filesystem. */
async function fixture(selection = selected, unavailable = false) {
    const { installVideoTools } = await videoTools();
    const { normalizeContext, getCurrentTools } = await sdk();
    const active = new Set<string>();
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const pi = {
        getActiveTools: () => [...active],
        setActiveTools: () => assert.fail("must not edit the session's tool list"),
        on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
    } as unknown as ExtensionAPI;
    const hooks = installVideoTools(pi, () => ({
        forModel: model => ({
            video_read: model?.provider === physical.provider && model.id === physical.id && model.api === physical.api,
            web_search: true, image_generation: false,
        }),
    }), () => unavailable);
    // Registration happens after the hosted extension. No tool set should be frozen at install time.
    for (const name of [generic, attach, "read", "edit"]) active.add(name);
    function emit(name: string, event: object = {}) {
        return handlers.get(name)?.({ type: name, ...event }, { model: selection });
    }
    function prepare(messages: Message[]) {
        const result = emit("context_with_system", { messages }) as { messages: Message[] } | undefined;
        return normalizeContext({ messages: result?.messages ?? messages });
    }
    const names = (context: TranscriptContext) => getCurrentTools(context.messages).map(t => t.name);
    function reply(model: Model<string>, id: string, name: string) {
        emit("message_end", { message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            content: [{ type: "toolCall", id, name, arguments: {} }],
        } });
    }
    function blocked(toolName: string, toolCallId: string, parentToolCallId?: string): boolean {
        const result = emit("tool_call", { toolName, toolCallId, parentToolCallId, input: {} }) as { block?: boolean } | undefined;
        return result?.block === true;
    }
    return { active, hooks, prepare, emit, reply, blocked, names, getCurrentTools };
}

function assertAbsent(context: TranscriptContext, name: string) {
    for (const message of context.messages) {
        if (message.role !== "system") continue;
        assert.ok(!message.toolsAdded?.some(tool => tool.name === name));
        assert.ok(!message.toolsRemoved?.some(tool => tool.name === name));
    }
}

test("video tools: route per physical request, including incremental redefinitions, without editing history", async () => {
    const { hooks, prepare, names, getCurrentTools, active } = await fixture();
    const original = history();
    const snapshot = structuredClone(original);
    const baseline = prepare(original);
    assertAbsent(baseline, attach);
    assert.deepEqual(names(baseline), ["read", generic, "edit"]);
    for (const model of [off, selected, { ...physical, provider: "unrelated" }]) {
        assert.equal(hooks.projectContext(model, baseline, request, true), baseline);
    }
    const routed = hooks.projectContext(physical, baseline, request, true);
    assertAbsent(routed, generic);
    assert.deepEqual(names(routed), ["read", attach, "edit"]);
    assert.equal(getCurrentTools(routed.messages).find(t => t.name === attach)?.description, "current");
    assert.equal(routed.messages[1], original[1]);
    assert.equal(routed.messages[0].content, original[0].content);
    assert.equal(routed.messages.length, original.length);
    assert.deepEqual(original, snapshot);
    assert.deepEqual([...active], [generic, attach, "read", "edit"]);
    assert.deepEqual(names(hooks.projectContext(off, prepare(original), request, true)), ["read", generic, "edit"]);
});

test("video tools: never revive a disabled, absent or removed attachment or fall back to the generic tool", async () => {
    const { hooks, prepare, names, active } = await fixture();
    const baseline = prepare(history());
    active.delete(attach);
    assert.equal(hooks.canAttach(), false);
    assert.deepEqual(names(hooks.projectContext(physical, baseline, request, true)), ["read", "edit"]);
    const disabled = prepare(history());
    active.add(attach);
    assert.deepEqual(names(hooks.projectContext(physical, disabled, request, true)), ["read", "edit"]);
    const removed = prepare([...history(), { role: "system", content: "", timestamp: 4, toolsRemoved: [{ name: attach }] }]);
    assert.deepEqual(names(hooks.projectContext(physical, removed, request, true)), ["read", "edit"]);
    active.delete(generic);
    assert.deepEqual(names(prepare(history())), ["read", "edit"]);
    assert.deepEqual(names(hooks.projectContext(physical, prepare([]), request, true)), []);
});

test("video tools: codemode-only exposure stays a sample, not a direct tool or unrelated prompt edit", async () => {
    const { hooks, prepare, names } = await fixture();
    const sample = (name: string) => [
        `### \`${name}\``, "Tool description.", "", "codemode tool declaration:", "```ts",
        `declare const tools: { ${name}(args: {`, "  // Local file", "  path: string;", "}): Promise<string>; };", "```",
    ].join("\n");
    const codemode = [sample(attach), sample("read"), sample(generic)].join("\n\n");
    const baseline = prepare([{
        role: "system", content: "", timestamp: 1, sections: { codemode, other: attach },
        toolsAdded: [tool(attach), tool(generic), tool("codemode")],
    }]);
    const head = baseline.messages[0];
    assert.equal(head.role, "system");
    assert.ok(!head.sections?.codemode?.includes(attach));
    assert.ok(head.sections?.codemode?.includes(generic));
    const native = hooks.projectContext(physical, baseline, request, true);
    const projected = native.messages[0];
    assert.equal(projected.role, "system");
    assert.equal(projected.sections?.other, attach);
    assert.ok(projected.sections?.codemode?.includes(sample("read")));
    assert.ok(projected.sections?.codemode?.includes(sample(attach)));
    assert.ok(!projected.sections?.codemode?.includes(generic));
    assert.deepEqual(names(native), ["codemode"]);
});

test("video tools: check the issuing message's model and current active tools for direct and nested calls", async () => {
    const { hooks, prepare, emit, reply, blocked, active } = await fixture();
    const context = prepare(history());
    hooks.projectContext(physical, context, request, true);
    reply(physical, "call", attach);
    assert.deepEqual(hooks.modelForCall("call"), physical);
    assert.equal(blocked(attach, "call"), false);
    assert.equal(blocked(generic, "call"), true);
    assert.equal(blocked("read", "unrelated"), false);
    active.delete(attach);
    assert.equal(blocked(attach, "call"), true);
    active.add(attach);
    emit("model_select", { model: off });
    // A late response from the discarded route cannot authorize a new call.
    reply(physical, "late", attach);
    assert.equal(hooks.modelForCall("late"), undefined);
    assert.equal(blocked(attach, "call"), true);
    prepare(history());
    reply(off, "script", "codemode");
    assert.equal(blocked(generic, "script/1", "script"), false);
    assert.equal(blocked(attach, "script/2", "script"), true);
    assert.equal(blocked(generic, "call"), true);
    hooks.projectContext(physical, prepare(history()), request, true);
    reply(physical, "next", "codemode");
    assert.equal(blocked(generic, "next/1", "next"), true);
    assert.equal(blocked(attach, "next/1/1", "next/1"), false);
    emit("agent_end");
    assert.equal(hooks.modelForCall("next"), undefined);
    assert.equal(hooks.canAttach(), false);
});

test("video tools: a missing route or skipped bridge grants neither native attachment nor generic fallback", async () => {
    for (const selection of [physical, selected]) {
        const f = await fixture(selection, true);
        const baseline = f.prepare(history());
        assert.deepEqual(f.names(baseline), ["read", "edit"]);
        f.reply(physical, "call", attach);
        assert.equal(f.blocked(attach, "call"), true);
        assert.equal(f.blocked(generic, "call"), true);
    }
    const f = await fixture();
    const baseline = f.prepare(history());
    assert.deepEqual(f.names(f.hooks.projectContext(physical, baseline, request, false)), ["read", "edit"]);
    f.reply(physical, "script", "codemode");
    assert.equal(f.blocked(attach, "script/1", "script"), true);
    assert.equal(f.blocked(generic, "script/2", "script"), true);
    f.hooks.projectContext(physical, f.prepare(history()), request, true);
    f.reply({ ...physical, id: "changed" }, "wrong", attach);
    assert.equal(f.blocked(attach, "wrong"), true);
});

test("video tools: both provider entry points compose with WS in either order and detach independently", async () => {
    const { installResponsesOverlay } = await overlay();
    for (const wsFirst of [true, false]) {
        const { hooks, prepare, names } = await fixture();
        const context = prepare(history());
        const calls: { context: TranscriptContext; options?: StreamOptions }[] = [];
        const record = (_model: Model<string>, context: TranscriptContext, options?: StreamOptions) => {
            calls.push({ context, options });
        };
        const base = { id: physical.provider, getModels: () => [physical], stream: record, streamSimple: record };
        const runtime = {
            async prepareRequest(model: Model<string>) {
                return { model, provider: base as unknown as Provider };
            },
        };
        const original = runtime.prepareRequest;
        const registry = {
            runtime,
            getProvider: () => base,
            getRegisteredNativeProvider: () => undefined,
            getRegisteredProviderConfig: () => undefined,
        } as unknown as ModelRegistry;
        const install = (feature: "ws" | "search") => installResponsesOverlay(
            registry, physical.provider, feature, () => true,
            (_model, options) => options && { ...options, headers: { ...options.headers, [feature]: "on" } },
            feature === "search" ? (m, c, o) => hooks.projectContext(m, c, o, true) : undefined,
        );
        const first = install(wsFirst ? "ws" : "search");
        const second = install(wsFirst ? "search" : "ws");
        assert.equal(first.status, "installed");
        assert.equal(second.status, "installed");
        const { provider } = await runtime.prepareRequest(physical);
        provider.stream(physical, context, request);
        provider.streamSimple(physical, context, request);
        for (const call of calls) {
            assert.deepEqual(names(call.context), ["read", attach, "edit"]);
            assert.deepEqual(call.options?.headers, { ws: "on", search: "on" });
        }
        provider.streamSimple(physical, context, { ...request, disableContinuation: true });
        provider.stream(physical, context);
        assert.equal(calls[2].context, context);
        assert.equal(calls[3].context, context);
        (wsFirst ? second : first).dispose();
        provider.streamSimple(physical, context, request);
        assert.equal(calls[4].context, context);
        assert.deepEqual(calls[4].options?.headers, { ws: "on" });
        (wsFirst ? first : second).dispose();
        assert.equal(runtime.prepareRequest, original);
    }
});
