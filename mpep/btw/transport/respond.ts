import { isContextOverflow } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import type { BtwRequest, BtwResult } from "../core/contracts.ts";
import { cacheDisabled, type Snapshot } from "../request/snapshot.ts";
import { requireEvidence } from "../request/transcript.ts";
import { authenticate, physical, type Access } from "./access.ts";
import { sideContext } from "./context.ts";
import { checkedFetch } from "./http.ts";
import { privateWebSocket } from "./websocket.ts";

interface Item {
    type: string;
    role?: string;
    status?: string;
    content?: { type: string; text?: string; refusal?: string }[];
}

function displayable(text: unknown): asserts text is string {
    requireEvidence(typeof text === "string" && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text));
}

function checkItem(item: Item): void {
    requireEvidence(item.type === "reasoning" || (item.type === "message" && item.role === "assistant"));
}

// Some providers send the last part only at completion. Only the public
// message fields of a successful terminal response can become an exchange.
function completedText(output: Item[]): string {
    requireEvidence(Array.isArray(output));
    const parts: string[] = [];
    for (const item of output) {
        checkItem(item);
        if (item.type === "reasoning") continue;
        requireEvidence(item.status === "completed" && Array.isArray(item.content));
        for (const block of item.content) {
            const text = block.type === "output_text" ? block.text : block.type === "refusal" ? block.refusal : undefined;
            displayable(text);
            parts.push(text);
        }
    }
    const text = parts.join("");
    requireEvidence(text.trim());
    return text;
}

/** Deliberately call the stateless Pi adapter, never an AgentSession,
 * ModelRuntime stream, extension dispatcher, tool executor or main WS overlay.
 * Both paths feed SSE into Pi; the private WS adapter provides that conversion. */
export async function respond(
    access: Access, snapshot: Snapshot, sessionId: string, request: BtwRequest, signal: AbortSignal,
): Promise<BtwResult> {
    const { transport } = snapshot;
    requireEvidence(transport === "http" || transport === "websocket");
    const context = sideContext(snapshot, request);
    const auth = await authenticate(access, snapshot.model, signal);
    signal.throwIfAborted();
    const channel = transport === "http"
        ? { send: globalThis.fetch, dispose: undefined }
        : privateWebSocket(access, snapshot.model, sessionId, signal);
    try {
        const fetch = checkedFetch(access, snapshot, auth, context, sessionId, signal, channel.send);
        let final: string | undefined;
        let overflow = false;
        const stream = streamSimple(auth.model, context, {
            apiKey: auth.apiKey, headers: auth.headers, signal, sessionId,
            cacheRetention: cacheDisabled(snapshot) ? "none" : "short",
            transport: "sse", disableContinuation: true,
            toolChoice: "none", maxRetries: 0,
            fetch,
            onResponse: response => { overflow = response.status === 413; },
            onProviderStreamEvent(data) {
                signal.throwIfAborted();
                const event = data as { type: string; item: Item; response: { status: string; output: Item[] } };
                if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
                    checkItem(event.item);
                }
                if (event.type === "response.completed") {
                    requireEvidence(final === undefined && event.response.status === "completed");
                    final = completedText(event.response.output);
                }
            },
        });
        for await (const event of stream) {
            signal.throwIfAborted();
            if (event.type !== "text_delta" || !event.delta) continue;
            requireEvidence(access.isProjectTrusted() === true && access.registry.hasConfiguredAuth(auth.model));
            displayable(event.delta);
            request.onDelta(event.delta);
        }
        const message = await stream.result();
        signal.throwIfAborted();
        physical(access, snapshot.model);
        if (overflow || isContextOverflow(message, auth.model.contextWindow)) return { kind: "too-long" };
        if (message.stopReason !== "stop" || !final) return { kind: "failed" };
        return { kind: "done", text: final };
    } finally {
        // Receiving the headers does not finish a streaming answer.
        channel.dispose?.();
    }
}
