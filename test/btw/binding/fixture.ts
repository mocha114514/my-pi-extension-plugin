import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type {
    AgentSession, AgentSessionRuntime, CreateAgentSessionRuntimeFactory, ModelRuntime,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { BtwCapture } from "../../../mpep/btw/core/contracts.ts" with { "resolution-mode": "import" };
import { isolate, type Frame } from "../request/offline.ts";

// Shared wire data for callers outside this fixture. The binding tests run above the wire.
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

interface ModelCall {
    model: string;
    text: string;
    signal?: AbortSignal;
    finish(): void;
}

/** Use real Pi sessions and extension dispatch. Only the model stream is local:
 * observe conversation text, not a provider's encoding or request options. */
export async function fixture(t: TestContext) {
    const owners = new Set<AgentSessionRuntime>();
    const errors: string[] = [];
    let runtime: ModelRuntime | undefined;

    // Register teardown before isolate's restore hook so shutdown also stays offline.
    t.after(async () => {
        for (const owner of owners) await owner.dispose();
        await runtime?.dispose();
        assert.deepEqual(errors, []);
        assert.equal(state.network, 0);
    });
    const { dir, state } = isolate(t);
    const sdk = await import("@earendil-works/pi-coding-agent");
    const ai = await import("@earendil-works/pi-ai");
    const { bindBtwCapture } = await import("../../../mpep/btw/binding/main.ts");
    const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(),
        modelsStore: new ai.InMemoryModelsStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
    });
    runtime = modelRuntime;
    await modelRuntime.setRuntimeApiKey("openai", "offline-only");
    const [model, alternative] = modelRuntime.getModels("openai");
    assert.ok(model);
    const provider = modelRuntime.getProvider(model.provider);
    assert.ok(provider);

    // Pi's main runtime and BTW's independent session meet only at the provider.
    const calls: ModelCall[] = [];
    let heldText: string | undefined;
    const stream: typeof provider.streamSimple = (selected, context, options) => {
        const pause = heldText;
        heldText = undefined;
        const text = pause ?? "Fixture reply";
        const message = {
            ...ai.fauxAssistantMessage(text),
            api: selected.api, provider: selected.provider, model: selected.id,
        };
        const output = ai.createAssistantMessageEventStream();
        const finish = () => {
            output.push({ type: "done", reason: "stop", message });
            output.end();
        };
        const conversation = context.messages
            .filter(item => item.role === "user" || item.role === "assistant")
            .map(({ content }) => {
                if (typeof content === "string") return content;
                return content.map(block => block.type === "text" ? block.text : "").join("");
            });
        calls.push({ model: selected.id, text: conversation.join("\n"), signal: options?.signal, finish });

        output.push({ type: "start", partial: { ...message, content: [] } });
        output.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        if (pause === undefined) finish();
        else options?.signal?.addEventListener("abort", () => {
            output.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } });
            output.end();
        }, { once: true });
        return output;
    };
    t.mock.method(provider, "streamSimple", stream);

    async function open() {
        const panel = {
            capture: (() => undefined) as BtwCapture,
            binds: 0, resets: 0, disposed: 0, cancelTree: false,
            disable: () => {},
        };
        const create: CreateAgentSessionRuntimeFactory = async ({ sessionManager, sessionStartEvent }) => {
            const settingsManager = sdk.SettingsManager.inMemory({
                compaction: { enabled: false, keepRecentTokens: 1 },
                cacheWarming: "off",
                retry: { enabled: false, provider: { maxRetries: 0 } },
            });
            const resourceLoader = new sdk.DefaultResourceLoader({
                cwd: dir, agentDir: dir, settingsManager,
                noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
                extensionFactories: [pi => {
                    pi.on("session_before_tree", () => ({ cancel: panel.cancelTree }));
                    pi.on("session_before_compact", ({ preparation }) => {
                        const { firstKeptEntryId, tokensBefore } = preparation;
                        return { compaction: { summary: "Main summary", firstKeptEntryId, tokensBefore } };
                    });
                    panel.disable = bindBtwCapture(pi, {
                        bind(_ctx, capture) { panel.binds++; panel.capture = capture; },
                        reset() { panel.resets++; },
                        dispose() { panel.disposed++; },
                    });
                }],
            });
            await resourceLoader.reload();
            assert.deepEqual(resourceLoader.getExtensions().errors, []);
            const services = {
                cwd: dir, agentDir: dir, settingsManager, resourceLoader, modelRuntime, diagnostics: [],
            };
            const result = await sdk.createAgentSession({
                ...services, sessionManager, sessionStartEvent, model, thinkingLevel: "off", noTools: "all",
            });
            return { ...result, services, diagnostics: [] };
        };

        // Cleanup is broadcast by ID. Distinct runners deliberately share one.
        const manager = sdk.SessionManager.inMemory(dir, { id: "shared-name" });
        const initial = await create({ cwd: dir, agentDir: dir, sessionManager: manager });
        const owner = new sdk.AgentSessionRuntime(initial.session, initial.services, create);
        owners.add(owner);
        const bind = (session: AgentSession) => session.bindExtensions({
            mode: "print",
            onError: error => errors.push(error.event),
        });
        owner.setRebindSession(bind);
        await bind(owner.session);
        const dispose = () => {
            owners.delete(owner);
            owner.session.dispose();
        };
        return {
            panel, owner, manager, bind, dispose,
            session: initial.session,
            settings: initial.services.settingsManager,
        };
    }

    return {
        open, calls, model, alternative,
        holdNext(text: string) { heldText = text; },
    };
}
