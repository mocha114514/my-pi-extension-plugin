import { isDeepStrictEqual } from "node:util";
import { createWsFetch } from "../../responses-ws/fetch-adapter.ts";
import { isResponseEvent } from "../../responses-ws/response-lifecycle.ts";
import { ResponsesWsPool, type ResponsesWsPoolOptions, type WsLease, type WsWrite } from "../../responses-ws/ws-client.ts";
import type { Snapshot } from "../request/snapshot.ts";
import { fingerprint, requireEvidence } from "../request/transcript.ts";
import { physical, type Access } from "./access.ts";
import type { CheckedPost } from "./http.ts";

/** The tree passed here is private JSON decoded from the verified POST. Do
 * not pass the adapter's mutable object (or any of its children) to the SDK. */
function freezeFrame(value: unknown): void {
    if (!value || typeof value !== "object") return;
    for (const child of Object.values(value)) freezeFrame(child);
    Object.freeze(value);
}

/** Bind the first created event to this physical write, before the adapter
 * converts it to SSE and loses object identity. Pi indexes text by slot alone;
 * a delta for a different item in the same slot must never reach its parser. */
function ownedEvents(events: WsLease["events"], write: WsWrite): WsLease["events"] {
    let id: string | undefined;
    const items = new Map<number, string>();
    return {
        [Symbol.asyncIterator]() { return this; },
        return: events.return?.bind(events),
        async next() {
            const result = await events.next();
            if (result.done || result.value.type !== "message") return result;
            const event = result.value.message;
            if (!isResponseEvent(event.type)) return result;
            if (event.type === "response.created") {
                requireEvidence(!id && write.received.has(event));
                id = event.response.id;
                requireEvidence(typeof id === "string" && id.trim());
            }
            requireEvidence(id);
            if ("response_id" in event) requireEvidence(event.response_id === id);
            if ("response" in event) requireEvidence(event.response.id === id);
            if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
                // Some providers omit added. Pin the first observed identity
                // even when it comes from done, then check the terminal array.
                const key = event.item.id;
                const prior = items.get(event.output_index);
                requireEvidence(key && (!prior || (event.type === "response.output_item.done" && prior === key)));
                items.set(event.output_index, key);
            } else if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
                requireEvidence(event.item_id && items.get(event.output_index) === event.item_id);
            } else if (event.type === "response.completed") {
                for (const [index, key] of items) requireEvidence(event.response.output[index]?.id === key);
            }
            return result;
        },
    };
}

/** One manual question owns one pool, including the connecting socket. Never
 * park it between requests: the session ID survives, the request ID does not. */
export function privateWebSocket(access: Access, route: Snapshot["model"], sessionId: string, signal: AbortSignal) {
    // The pool types this override from its frozen defaults (literal 5).
    // SDK 6 explicitly tests maxRetries === 0 to disable reconnect entirely.
    const reconnect = { maxRetries: 0 };
    const pool = new ResponsesWsPool({ reconnect: reconnect as ResponsesWsPoolOptions["reconnect"] });
    const close = () => pool.dispose();
    signal.addEventListener("abort", close, { once: true });
    const context = { provider: route.provider, sessionId, signal };
    let acquired = false;

    async function send(endpoint: string, post: CheckedPost) {
        requireEvidence(post.headers.get("session-id") === sessionId);
        const { stream, background, ...fields } = JSON.parse(post.body);
        const expected = { ...fields, type: "response.create" };
        freezeFrame(expected);
        const digest = fingerprint(expected);
        const adapter = createWsFetch({
            async acquire(url, headers, owner, stop) {
                requireEvidence(!acquired && owner === context && url.href === endpoint);
                acquired = true;
                requireEvidence(isDeepStrictEqual([...headers], [...post.headers]));
                physical(access, route);
                signal.throwIfAborted();
                const lease = await pool.acquire(url, headers, context, stop);
                const write: WsWrite = { received: new WeakSet() };
                let sent = false;
                return {
                    ...lease,
                    events: ownedEvents(lease.events, write),
                    send(payload) {
                        // Last synchronous gate before the pool's ready-state
                        // check and SDK serialization. Match the entire create,
                        // including ordered declarations, input and tool_choice.
                        requireEvidence(!sent);
                        sent = true;
                        requireEvidence(isDeepStrictEqual(payload, expected));
                        physical(access, route);
                        signal.throwIfAborted();
                        stop?.throwIfAborted();
                        lease.send(expected, write);
                        // A successful SDK return alone is not a physical send.
                        requireEvidence(write.digest === digest);
                    },
                    release: () => lease.release(false, false),
                };
            },
        }, context, async () => {
            // Even a provably unsent WS request needs a new manual question.
            throw new Error("BTW WebSocket unavailable");
        });
        return adapter(endpoint, post);
    }

    return {
        send,
        dispose() {
            signal.removeEventListener("abort", close);
            close();
        },
    };
}
