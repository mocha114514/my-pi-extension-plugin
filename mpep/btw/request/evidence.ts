import { isDeepStrictEqual } from "node:util";
import {
    clampThinkingLevel, getCurrentTools, getSupportedThinkingLevels, normalizeContext,
    type Api, type Model, type ModelThinkingLevel, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { prepareResponsesPrompt } from "../responses-sdk.ts";
import { injectHostedTools } from "../../responses-openai-hosted-tools/payload.ts";
import { codemodeGrammar, grammarDeclaration } from "./origin.ts";
import { copyData, fingerprint, requireEvidence, requirePublicString, type Projection } from "./transcript.ts";

/** No credentials, endpoint, cache key, session identifiers or provider callbacks
 * are handed to the side chat. The future sender must resolve the same route. */
export interface SnapshotModel {
    readonly api: "openai-responses";
    readonly provider: string;
    readonly id: string;
    readonly route: string;
}

export function identify(model: Model<Api>): SnapshotModel {
    requireEvidence(model.api === "openai-responses" && (!model.type || model.type === "chat"));
    const { api, provider, id, baseUrl, input, reasoning, contextWindow, maxTokens, compat, thinkingLevelMap } = model;
    requirePublicString(provider);
    requirePublicString(id);
    requirePublicString(baseUrl);
    const url = new URL(baseUrl);
    requireEvidence(["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
    const route = fingerprint(copyData({
        api, provider, id, baseUrl, input, reasoning, contextWindow, maxTokens, compat, thinkingLevelMap,
    }));
    return { api: "openai-responses", provider, id, route };
}

export function matchesSnapshotModel(expected: SnapshotModel, model: Model<Api>): boolean {
    try {
        return isDeepStrictEqual(expected, identify(model));
    } catch {
        return false;
    }
}

export interface MainEffort {
    readonly level: ModelThinkingLevel;
    readonly signIn: boolean;
}

/** Capture Pi's simple request before any payload hook. The session can
 * change while the SDK is awaiting a hook. Never retain auth or options. */
export function captureMainEffort(
    model: Model<Api>, original: SimpleStreamOptions, options: SimpleStreamOptions,
): MainEffort | undefined {
    const enabled = (model as Model<"openai-responses">).compat?.supportsMidConvoEffort;
    if (enabled === undefined || enabled === false) return;
    requireEvidence(enabled === true && model.reasoning === true);
    const { reasoning, apiKey } = original;
    requireEvidence(reasoning === options.reasoning && apiKey === options.apiKey);
    // clampThinkingLevel also clamps invalid strings. Reject them first.
    requireEvidence(reasoning === undefined || ["minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoning));
    const clamped = clampThinkingLevel(model, reasoning ?? "off");
    for (const request of [original, options]) {
        requireEvidence(!("reasoningEffort" in request) && !("reasoningSummary" in request));
    }
    // Pi applies sampling fields last, including the model's per-level map.
    // Even a matching override is not evidence of the native transformation.
    for (const params of [
        model.samplingParams, model.samplingParamsByThinkingLevel?.[clamped],
        original.samplingParams, options.samplingParams,
    ]) {
        if (params) requireEvidence(!("input" in params) && !("reasoning" in params) && !("include" in params));
    }
    const signIn = model.provider === "openai" && model.baseUrl === "https://api.openai.com/v1" &&
        apiKey !== undefined && !apiKey.startsWith("sk-");
    // streamSimple only clamps a requested effort. An absent option stays
    // off even for a model that doesn't expose off in its level picker.
    return Object.freeze({ level: reasoning === undefined ? "off" : clamped, signIn });
}

/** Pi 1.11 uses a constant top-level baseline for dynamic effort. The
 * actual controls come from this invocation and the checked history, never
 * from the baseline or from configuration_update items on the wire. */
function verifyMainEffort(
    model: Model<Api>, messages: Projection["messages"], body: Record<string, unknown>, proof?: MainEffort,
): string | undefined {
    requireEvidence(proof && typeof proof.signIn === "boolean");
    const { level, signIn } = proof;
    const map = model.thinkingLevelMap;
    const supported = getSupportedThinkingLevels(model).filter(value => value !== "off");
    const values = new Set(supported.map(value => map?.[value] ?? value));
    for (const value of values) requirePublicString(value);
    for (const message of messages) {
        if (message.role === "assistant" && message.providerThinkingLevel !== undefined) {
            requireEvidence(values.has(message.providerThinkingLevel));
        }
    }

    const active = level !== "off";
    const include = active || model.provider === "xai" ? ["reasoning.encrypted_content"] : undefined;
    requireEvidence(isDeepStrictEqual(body.include, include));
    if (!active) {
        const off = model.provider === "github-copilot" || map?.off === null ? undefined : { effort: map?.off ?? "none" };
        if (off) requirePublicString(off.effort);
        requireEvidence(isDeepStrictEqual(body.reasoning, off));
        return;
    }
    requireEvidence(supported.includes(level));
    const effort = map?.[level] ?? level;
    requireEvidence(isDeepStrictEqual(body.reasoning, { effort: signIn ? effort : "medium", summary: "auto" }));
    return signIn ? undefined : effort;
}

/** The branch attests the final declarations. Replay Pi's remove-then-add
 * deltas as well: a tool added later, or a different definition with the
 * same name, cannot establish the identity of an earlier call. */
function verifyFunctionHistory(messages: Projection["messages"], supportsGrammar: boolean): void {
    const attested = new Map(getCurrentTools(messages).map(tool => [tool.name, tool]));
    const effective = new Map<string, Tool>();
    for (const message of messages) {
        if (message.role === "system") {
            for (const tool of message.toolsRemoved ?? []) effective.delete(tool.name);
            for (const tool of message.toolsAdded ?? []) effective.set(tool.name, tool);
            continue;
        }
        if (message.role !== "assistant") continue;
        for (const block of message.content) {
            if (block.type !== "toolCall") continue;
            // Pi represents custom calls as toolCall too. Check the original
            // item ID and declaration before the encoder can reinterpret it.
            requireEvidence(message.stopReason === "toolUse" && /^[^|]+\|fc_[^|]+$/.test(block.id));
            const tool = effective.get(block.name);
            requireEvidence(tool && isDeepStrictEqual(tool, attested.get(block.name)));
            const sampling = tool.constrainedSampling;
            requireEvidence(sampling === undefined || sampling === false || sampling.type === "json_schema" ||
                (sampling.type === "grammar" && !supportsGrammar));
        }
    }
    // project() already validated inert public JSON and a unique, matching
    // result for each call. Leave both intact for the full wire comparison.
}

// The provider's own allowlist determines how historical tool-call IDs are encoded.
const nativeIds = new Set(["openai", "openai-codex", "opencode"]);
const fields = new Set([
    "model", "input", "tools", "tool_choice", "stream", "store", "temperature", "max_output_tokens",
    "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "reasoning", "include", "service_tier",
]);

// Only the exact declaration from the checked physical projection survives
// into a snapshot. A copied schema or a matching name cannot mint this proof.
const confirmedGrammars = new WeakMap<Tool, ReturnType<typeof codemodeGrammar>>();

interface ToolEvidence {
    readonly beforeTools?: string;
    readonly background?: Readonly<Projection["messages"]>;
    readonly decorated: boolean;
    readonly hosted: boolean;
    readonly native: boolean;
}

/** Match each excluded item in situ against Pi's signed history. An item
 * shifted across a user, result or another assistant block is not equivalent. */
function publicInput(input: unknown, reasoning: Projection["reasoning"]) {
    requireEvidence(Array.isArray(input));
    let index = 0;
    let ordinal = 0;
    let waiting = false;
    const visible = input.filter(item => {
        if (item.type === "reasoning") {
            const witness = reasoning[index++];
            requireEvidence(witness && witness.before === ordinal && witness.signature === fingerprint(JSON.stringify(item)));
            requireEvidence(typeof item.id === "string" && item.id && Array.isArray(item.summary));
            requireEvidence(Object.keys(item).every(key => ["type", "id", "summary", "status", "encrypted_content"].includes(key)));
            requireEvidence(item.status === undefined || item.status === "completed");
            requireEvidence(item.encrypted_content == null || typeof item.encrypted_content === "string");
            const text = item.summary.map((part: { type: string; text: string }) => {
                requireEvidence(part.type === "summary_text" && typeof part.text === "string");
                return part.text;
            }).join("\n\n");
            requireEvidence(witness.summary === fingerprint(text));
            waiting = true;
            return false;
        }
        const assistant = (item.type === "message" && item.role === "assistant") ||
            item.type === "function_call" || item.type === "custom_tool_call";
        requireEvidence(!waiting || assistant);
        waiting = false;
        if (assistant) ordinal++;
        return true;
    });
    requireEvidence(!waiting && index === reasoning.length);
    return visible;
}

// Check Pi's projection before allowing the separate, main-only hosted suffix.
// Neither a tool search result nor a function with the same name is a custom
// Codemode declaration. The full ordered arrays are compared to the POST below.
function verifyDeclarations(
    wire: { tools: unknown[]; input: { type?: string; tools?: unknown[] }[] },
    grammar: ReturnType<typeof codemodeGrammar> | undefined, additional: boolean,
): void {
    let found = false;
    function check(tools: unknown[], allowed: boolean) {
        for (const tool of tools) {
            if ((tool as { type: string }).type === "function") continue;
            requireEvidence(allowed && grammar && isDeepStrictEqual(tool, grammar));
            found = true;
        }
    }
    check(wire.tools, !additional);
    for (const item of wire.input) {
        if (item.tools) check(item.tools, additional && item.type === "additional_tools");
    }
    requireEvidence(found === !!grammar);
}

function verifyTools(ordinary: unknown[], actual: unknown, proof: ToolEvidence): void {
    requireEvidence(Array.isArray(actual));
    if (proof.beforeTools !== undefined) requireEvidence(proof.beforeTools === fingerprint(ordinary));
    if (isDeepStrictEqual(ordinary, actual)) {
        requireEvidence(!proof.native);
        return;
    }
    // No generic hosted-tool allowlist: only the exact suffix the installed
    // layer appends after the last Pi hook, including its order and options.
    requireEvidence(proof.hosted && proof.decorated && proof.beforeTools !== undefined);
    const extra = actual.slice(ordinary.length);
    const expected = injectHostedTools({ tools: ordinary }, {
        web_search: extra.some(tool => tool.type === "web_search"),
        image_generation: extra.some(tool => tool.type === "image_generation"),
        video_read: proof.native,
    });
    requireEvidence(isDeepStrictEqual(expected, { tools: actual }));
}

/** Compare against the actual serialized create, never an intermediate onPayload
 * object. Unknown projections, stateful continuation and extra capabilities fail
 * closed. Never save or replay the raw body. This encoder performs no I/O. */
export function verifyCreate(
    model: Model<Api>, view: Projection, serialized: string, proof: ToolEvidence, main?: { effort?: MainEffort },
): void {
    const { messages, reasoning } = view;
    requireEvidence(typeof serialized === "string");
    const body = JSON.parse(serialized);
    requireEvidence(body.model === model.id && body.store === false && Object.keys(body).every(key => fields.has(key)));
    requireEvidence(body.stream === true);
    requireEvidence(body.tool_choice === undefined || body.tool_choice === "auto" || body.tool_choice === "none");
    const compat = (model as Model<"openai-responses">).compat;
    const midSystem = compat?.supportsMidConvoSystemMessages ?? false;
    // Otherwise Pi folds later systems into the head, potentially dropping revoked
    // sections or removed declarations that would still exist in the snapshot.
    requireEvidence(midSystem || messages.filter(message => message.role === "system").length <= 1);
    // The independent side request has no main options and must encode no
    // updates, even when the public history contains provider level metadata.
    let configurationUpdateEffort: string | undefined;
    if (main && compat?.supportsMidConvoEffort) {
        configurationUpdateEffort = verifyMainEffort(model, messages, body, main.effort);
    }
    // Enable declaration encoding only. No grammarToolInputProperties: a
    // custom call/result must never be replayed as a trusted function pair.
    const declaration = compat?.supportsOpenAIGrammarTools ? grammarDeclaration(messages) : undefined;
    let grammar: ReturnType<typeof codemodeGrammar> | undefined;
    if (declaration && main) {
        grammar = codemodeGrammar(declaration);
    } else if (!main && compat?.supportsOpenAIGrammarTools) {
        const { background } = proof;
        const pinned = background && grammarDeclaration(background);
        if (pinned || declaration) {
            requireEvidence(background && pinned && declaration);
            requireEvidence(isDeepStrictEqual(messages.slice(0, background.length), background));
            requireEvidence(!messages.slice(background.length).some(message => message.role === "system"));
            grammar = confirmedGrammars.get(pinned);
            requireEvidence(grammar);
        }
    }
    if (grammar || (main && compat?.supportsMidConvoEffort)) {
        verifyFunctionHistory(messages, compat?.supportsOpenAIGrammarTools ?? false);
    }
    const expected = prepareResponsesPrompt(model, normalizeContext({ messages }), nativeIds, {
        configurationUpdateEffort,
        supportsMidConvoSystemMessages: midSystem,
        supportsAdditionalTools: compat?.supportsAdditionalTools ?? false,
        supportsToolSearch: compat?.supportsToolSearch ?? false,
        toolOptions: {
            supportsStrictMode: compat?.supportsStrictMode ?? false,
            supportsOpenAIGrammarTools: !!grammar,
        },
    });
    // Only the public projection reaches Pi's encoder. Compare the wire
    // separately rather than asking Pi to recreate any private items.
    const wire = JSON.parse(JSON.stringify({ input: expected.input, tools: expected.requestTools }));
    verifyDeclarations(wire, grammar, midSystem && !!compat?.supportsAdditionalTools);
    requireEvidence(isDeepStrictEqual(wire.input, publicInput(body.input, reasoning)));
    verifyTools(wire.tools, body.tools === undefined ? [] : body.tools, proof);
    if (main && declaration && grammar) confirmedGrammars.set(declaration, grammar);
}
