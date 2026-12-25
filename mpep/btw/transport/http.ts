import { randomUUID } from "node:crypto";
import type { FetchFunction, TranscriptContext } from "@earendil-works/pi-ai";
import { verifyCreate } from "../request/evidence.ts";
import type { Snapshot } from "../request/snapshot.ts";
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
    access: Access, route: Snapshot["model"], auth: Awaited<ReturnType<typeof authenticate>>,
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
        const endpoint = model.baseUrl.replace(/\/$/, "") + "/responses";
        requireEvidence(String(input) === endpoint && init?.method === "POST" && typeof init.body === "string");
        const serialized = init.body;
        const body = JSON.parse(serialized);
        requireEvidence(body.tool_choice === "none" && body.include === undefined);
        requireEvidence(body.prompt_cache_key === undefined || body.prompt_cache_key === sessionId);
        requireEvidence(body.tools === undefined || body.tools.every((tool: { type: string }) => tool.type === "function"));
        verifyCreate(model, { messages: context.messages, reasoning: [] }, serialized, {
            decorated: false, hosted: false, native: false,
        });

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
        physical(access, route);
        signal.throwIfAborted();
        return send(endpoint, {
            method: "POST", headers, body: serialized,
            signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
            redirect: "error", credentials: "omit",
        });
    };
    return fetch;
}
