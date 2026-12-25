import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { matchesSnapshotModel, type Snapshot } from "../request/snapshot.ts";
import { requireEvidence } from "../request/transcript.ts";

export interface Access {
    readonly registry: ModelRegistry;
    /** Live project trust, independent of the selected model or current turn. */
    readonly isProjectTrusted: () => boolean;
    /** Retire on loss of authority or host disposal, NOT on a new main turn. */
    readonly revoked: AbortSignal;
}

/** Look up only the captured physical ID. Never consult ctx.model, reroute a
 * virtual selection or resolve credentials during capture. */
export function physical(access: Access, expected: Snapshot["model"]): Model<"openai-responses"> {
    const { registry } = access;
    requireEvidence(!access.revoked.aborted && access.isProjectTrusted() === true);
    const model = registry.find(expected.provider, expected.id);
    requireEvidence(model && matchesSnapshotModel(expected, model) && registry.hasConfiguredAuth(model));
    requireEvidence(!registry.getRegisteredNativeProvider(model.provider) && !registry.getRegisteredProviderConfig(model.provider));
    return model as Model<"openai-responses">;
}

// Support Pi's direct Responses auth, not arbitrary session, routing, cookie,
// proxy or continuation headers. Never silently drop a required custom header.
const allowedHeaders = new Set([
    "authorization", "cf-aig-authorization", "api-key", "x-api-key", "openai-organization", "openai-project",
]);

/** Ephemeral per-send material. Never attach this result to the lease. */
export async function authenticate(access: Access, expected: Snapshot["model"], signal: AbortSignal) {
    signal.throwIfAborted();
    const selected = physical(access, expected);
    const auth = await access.registry.getApiKeyAndHeaders(selected);
    signal.throwIfAborted();
    const current = physical(access, expected);
    requireEvidence(auth.ok && (auth.baseUrl === undefined || auth.baseUrl === current.baseUrl));
    const headers = new Headers();
    for (const source of [current.headers, auth.headers]) {
        for (const [name, value] of Object.entries(source ?? {})) {
            requireEvidence(allowedHeaders.has(name.toLowerCase()) && typeof value === "string");
            headers.set(name, value);
        }
    }
    requireEvidence(auth.apiKey || headers.get("authorization") || headers.get("cf-aig-authorization"));
    // Sampling overrides are not part of the frozen route. Pi applies them
    // last, even over input/tool_choice/store. Do not inherit that channel.
    const model = structuredClone({
        ...current, headers: undefined, samplingParams: undefined, samplingParamsByThinkingLevel: undefined,
    });
    return { model, apiKey: auth.apiKey, headers: Object.fromEntries(headers) };
}
