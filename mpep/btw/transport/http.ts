import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FetchFunction, TranscriptContext } from "@earendil-works/pi-ai";
import { verifyCreate } from "../request/evidence.ts";
import { cacheDisabled, matchesSnapshotModel, verifiedCacheKey, type Snapshot } from "../request/snapshot.ts";
import { requireEvidence } from "../request/transcript.ts";
import { physical, type Access, type authenticate } from "./access.ts";

export interface CheckedPost extends RequestInit {
    method: "POST";
    body: string;
    headers: Headers;
    signal: AbortSignal;
}

/** Both transports start with Pi's serialized POST. Only the checked body and
 * freshly constructed headers may reach direct HTTP or the private WS adapter.
 * The one-shot gate covers even a retry within the native client. */
export function checkedFetch(
    access: Access, snapshot: Snapshot, auth: Awaited<ReturnType<typeof authenticate>>,
    context: TranscriptContext, sessionId: string, signal: AbortSignal,
    send: (endpoint: string, post: CheckedPost) => Promise<Response>,
) {
    const requestId = randomUUID();
    const { model } = auth;
    let attempted = false;
    const fetch: FetchFunction = async (input, init) => {
        requireEvidence(!attempted);
        attempted = true;
        signal.throwIfAborted();
        requireEvidence(matchesSnapshotModel(snapshot.model, model));
        const endpoint = model.baseUrl.replace(/\/$/, "") + "/responses";
        requireEvidence(String(input) === endpoint && init?.method === "POST" && typeof init.body === "string");
        let serialized = init.body;
        const body = JSON.parse(serialized);
        requireEvidence(body.tool_choice === "none" && body.include === undefined);
        const disabled = cacheDisabled(snapshot);
        requireEvidence(body.prompt_cache_key === undefined || (!disabled && body.prompt_cache_key === sessionId));
        requireEvidence(body.prompt_cache_retention === undefined);
        requireEvidence(body.prompt_cache_options === undefined ||
            (disabled && isDeepStrictEqual(body.prompt_cache_options, { mode: "explicit" })));

        // Do not forward SDK ambient headers or an inherited session. Only
        // approved auth and this lease's own identifiers cross the wire.
        const sdk = new Headers(init.headers);
        const headers = new Headers(auth.headers);
        const bearer = headers.get("authorization") ?? (auth.apiKey ? `Bearer ${auth.apiKey}` : undefined);
        if (bearer) {
            requireEvidence(sdk.get("authorization") === bearer);
            headers.set("authorization", bearer);
        }
        headers.set("content-type", "application/json");
        headers.set("accept", "text/event-stream");
        headers.set("session-id", sessionId);
        headers.set("x-client-request-id", requestId);

        // Pi has already built its client and encoded an independent request.
        // Replace only an existing native key, never the session ID or headers.
        if (body.prompt_cache_key === sessionId) {
            const key = verifiedCacheKey(snapshot, access.registry, headers);
            if (key) {
                body.prompt_cache_key = key;
                serialized = JSON.stringify(body);
            }
        }
        // Verify both declaration locations against the original background,
        // not just the top-level tool types in the SDK's serialized request.
        verifyCreate(model, { messages: context.messages, reasoning: [] }, serialized, {
            decorated: false, hosted: false, native: false, background: snapshot.messages,
        });
        physical(access, snapshot.model);
        signal.throwIfAborted();
        return send(endpoint, {
            method: "POST", headers, body: serialized,
            signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
            redirect: "error", credentials: "omit",
        });
    };
    return fetch;
}
