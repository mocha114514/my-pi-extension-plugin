import { isDeepStrictEqual } from "node:util";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { injectHostedTools } from "../../responses-openai-hosted-tools/payload.ts";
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

// The provider's own allowlist determines how historical tool-call IDs are encoded.
const nativeIds = new Set(["openai", "openai-codex", "opencode"]);
const fields = new Set([
    "model", "input", "tools", "tool_choice", "stream", "store", "temperature", "max_output_tokens",
    "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "reasoning", "include", "service_tier",
]);

interface ToolEvidence {
    readonly beforeTools?: string;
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
export function verifyCreate(model: Model<Api>, view: Projection, serialized: string, proof: ToolEvidence): void {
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
    const expected = prepareResponsesPrompt(model, normalizeContext({ messages }), nativeIds, {
        supportsMidConvoSystemMessages: midSystem,
        supportsAdditionalTools: compat?.supportsAdditionalTools ?? false,
        supportsToolSearch: compat?.supportsToolSearch ?? false,
        toolOptions: { supportsStrictMode: compat?.supportsStrictMode ?? false },
    });
    // Only the public projection reaches Pi's encoder. Compare the wire
    // separately rather than asking Pi to recreate any private items.
    const wire = JSON.parse(JSON.stringify({ input: expected.input, tools: expected.requestTools }));
    requireEvidence(isDeepStrictEqual(wire.input, publicInput(body.input, reasoning)));
    verifyTools(wire.tools, body.tools === undefined ? [] : body.tools, proof);
}
