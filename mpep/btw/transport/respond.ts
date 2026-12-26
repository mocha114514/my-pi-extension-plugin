import { isContextOverflow } from "@earendil-works/pi-ai";
import { streamSimple } from "../responses-sdk.ts";
import type { BtwRequest, BtwResult } from "../core/contracts.ts";
import { cacheDisabled, type Snapshot } from "../request/snapshot.ts";
import { requireEvidence } from "../request/transcript.ts";
import { authenticate, physical, type Access } from "./access.ts";
import { sideContext } from "./context.ts";
import { checkedFetch } from "./http.ts";
import { privateWebSocket } from "./websocket.ts";

interface ProviderEvent {
    type: string;
    response_id?: string;
    response?: { id?: string; status?: string; output?: Item[] };
    output_index?: number;
    item_id?: string;
    item?: Item;
    content_index?: number;
    delta?: string;
}

interface Item {
    id?: string;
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

interface HttpSlot {
    id?: string;
    type?: string;
    open: boolean;
    shown: Map<number, string>;
    final: string[];
}

function consistentId(...ids: (string | undefined)[]): string | undefined {
    let known: string | undefined;
    for (const id of ids) {
        if (typeof id !== "string" || !id) continue;
        requireEvidence(known === undefined || known === id);
        known = id;
    }
    return known;
}

function knownIndex(index?: number): index is number {
    return typeof index === "number" && Number.isSafeInteger(index) && index >= 0;
}

/** One HTTP request only. Missing IDs neither establish nor erase ownership. */
class HttpEvidence {
    private responseId?: string;
    private readonly slots = new Map<number, HttpSlot>();
    private readonly owners = new Map<string, number>();

    bind(index: number, item?: Item, itemId?: string): HttpSlot {
        let slot = this.slots.get(index);
        if (!slot) {
            slot = { open: false, shown: new Map(), final: [] };
            this.slots.set(index, slot);
        }
        if (item?.type) {
            requireEvidence(!slot.type || slot.type === item.type);
            slot.type = item.type;
        }
        const id = consistentId(slot.id, item?.id, itemId);
        if (id && !slot.id) {
            const owner = this.owners.get(id);
            requireEvidence(owner === undefined || owner === index);
            this.owners.set(id, index);
            slot.id = id;
        }
        return slot;
    }

    observe(event: ProviderEvent): void {
        this.responseId = consistentId(this.responseId, event.response?.id, event.response_id);
        if (event.type !== "response.completed" && Array.isArray(event.response?.output)) {
            for (const [index, item] of event.response.output.entries()) this.bind(index, item);
        }
        const { output_index: index, content_index: part, delta } = event;
        if (!knownIndex(index)) return;
        const slot = this.bind(index, event.item, event.item_id);

        // Pi forwards these deltas only between message added and done. Its
        // text_delta.contentIndex is a flattened SDK block, not a wire part.
        if (event.type === "response.output_item.added") {
            slot.open = event.item?.type === "message";
        } else if (event.type === "response.output_item.done") {
            slot.open = false;
        } else if (slot.open && (event.type === "response.output_text.delta" || event.type === "response.refusal.delta")) {
            if (delta && knownIndex(part)) slot.shown.set(part, (slot.shown.get(part) ?? "") + delta);
        }
    }

    // Compare after Pi drains the stream, including any late visible deltas.
    verify(): void {
        for (const { shown, final } of this.slots.values()) {
            for (const [part, prefix] of shown) requireEvidence(final[part]?.startsWith(prefix));
        }
    }
}

// Some providers send the last part only at completion. Only the public
// message fields of a successful terminal response can become an exchange.
function completedText(output: Item[] | undefined, http?: HttpEvidence): string {
    requireEvidence(Array.isArray(output));
    const parts: string[] = [];
    for (const [index, item] of output.entries()) {
        checkItem(item);
        const slot = http?.bind(index, item);
        if (item.type === "reasoning") continue;
        requireEvidence(item.status === "completed" && Array.isArray(item.content));
        for (const block of item.content) {
            const text = block.type === "output_text" ? block.text : block.type === "refusal" ? block.refusal : undefined;
            displayable(text);
            slot?.final.push(text);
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
        const http = transport === "http" ? new HttpEvidence() : undefined;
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
                const event = data as ProviderEvent;
                if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
                    requireEvidence(event.item);
                    checkItem(event.item);
                }
                http?.observe(event);
                if (event.type === "response.completed") {
                    requireEvidence(final === undefined && event.response?.status === "completed");
                    final = completedText(event.response.output, http);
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
        http?.verify();
        return { kind: "done", text: final };
    } finally {
        // Receiving the headers does not finish a streaming answer.
        channel.dispose?.();
    }
}
