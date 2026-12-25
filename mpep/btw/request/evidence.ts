import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeContext, type Api, type Message, type Model } from "@earendil-works/pi-ai";
import { prepareResponsesPrompt } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { copyData, requireEvidence, requirePublicString } from "./transcript.ts";

export function fingerprint(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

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
    "model", "input", "tools", "tool_choice", "stream", "store", "type", "temperature", "max_output_tokens",
    "prompt_cache_key", "prompt_cache_retention", "prompt_cache_options", "reasoning", "include", "service_tier",
]);

/** Compare against the actual serialized create, never an intermediate onPayload
 * object. Unknown projections, stateful continuation and extra capabilities fail
 * closed. Never save or replay the raw body. This encoder performs no I/O. */
export function verifyCreate(model: Model<Api>, messages: Message[], serialized: string): void {
    requireEvidence(typeof serialized === "string");
    const body = JSON.parse(serialized);
    requireEvidence(body.model === model.id && body.store === false && Object.keys(body).every(key => fields.has(key)));
    requireEvidence(body.type === undefined ? body.stream === true : body.type === "response.create" && body.stream === undefined);
    requireEvidence(body.tool_choice === undefined || body.tool_choice === "auto" || body.tool_choice === "none");
    const compat = (model as Model<"openai-responses">).compat;
    const midSystem = compat?.supportsMidConvoSystemMessages ?? false;
    // Otherwise Pi folds later systems into the head, potentially dropping revoked
    // sections or removed declarations that would still exist in the snapshot.
    requireEvidence(midSystem || !messages.some((m, i) => m.role === "system" && i !== 0));
    const expected = prepareResponsesPrompt(model, normalizeContext({ messages }), nativeIds, {
        supportsMidConvoSystemMessages: midSystem,
        supportsAdditionalTools: compat?.supportsAdditionalTools ?? false,
        supportsToolSearch: compat?.supportsToolSearch ?? false,
        toolOptions: { supportsStrictMode: compat?.supportsStrictMode ?? false },
    });
    // Match wire semantics (absent optional properties), not JavaScript object
    // identity. In particular a tool injected after the main hook cannot pass.
    const wire = JSON.parse(JSON.stringify({ input: expected.input, tools: expected.requestTools }));
    requireEvidence(isDeepStrictEqual(wire.input, body.input));
    requireEvidence(isDeepStrictEqual(wire.tools, body.tools === undefined ? [] : body.tools));
}
