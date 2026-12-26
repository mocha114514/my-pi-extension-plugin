import type { AssistantMessage, FetchFunction, StreamOptions } from "@earendil-works/pi-ai";
import type {
    ExtensionAPI, ExtensionContext, MessageUpdateEvent, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { RequestOverlay } from "../../shared/request-overlay.ts";
import { captureMainEffort } from "../request/evidence.ts";
import { ResponsesSnapshots, sessionAccess, type SnapshotAccess, type SnapshotScope } from "../request/snapshot.ts";
import { requireEvidence, type Transcript } from "../request/transcript.ts";

interface FinalAnswer {
    itemId: string;
    outputIndex: number;
    part?: number;
    pendingDeltas: number;
    done?: boolean;
    slot?: { index: number; partial: WeakRef<AssistantMessage>; block: WeakRef<object> };
}

interface Attempt {
    ticket: symbol;
    signal: AbortSignal;
    payloads: WeakSet<object>;
    prepared?: boolean;
    checked?: boolean;
    closing?: boolean;
    finished?: boolean;
    responseId?: string;
    finalAnswer?: FinalAnswer;
    fragment?: string;
    published?: SnapshotAccess["published"];
}

/** Pi 1.11 marks the whole partial as stopped when it creates a final_answer
 * slot. Only the attested provider stream sees that phase before text_end.
 * Count its deltas, but never take text from a frame ahead of publication. */
function observePhase(attempt: Attempt, data: unknown) {
    const event = data as {
        type: string; response: { id: string };
        output_index: number; content_index: number; item_id: string;
        item: { type: string; id: string; role: string; phase?: string };
    };
    const { type, item, output_index: output } = event;
    if (type === "response.created") attempt.responseId = event.response.id;
    const answer = attempt.finalAnswer;
    if (type === "response.output_item.added" && item.type === "message" && item.phase === "final_answer") {
        requireEvidence(!answer && item.role === "assistant" && typeof item.id === "string" && item.id.trim());
        requireEvidence(Number.isSafeInteger(output) && output >= 0);
        attempt.finalAnswer = { itemId: item.id, outputIndex: output, pendingDeltas: 0 };
    } else if (answer && type === "response.output_text.delta") {
        requireEvidence(!answer.done && output === answer.outputIndex && event.item_id === answer.itemId);
        const part = event.content_index;
        requireEvidence(Number.isSafeInteger(part) && part >= 0 && (answer.part === undefined || answer.part === part));
        answer.part = part;
        answer.pendingDeltas++;
    } else if (answer && type === "response.output_item.done" && output === answer.outputIndex) {
        requireEvidence(!answer.done && item.type === "message" && item.role === "assistant" && item.id === answer.itemId);
        answer.done = true;
    }
}

/** Never retain Pi's mutable partial: it can advance while a listener is
 * awaiting another event. Keep only the public text slot and reply identity.
 * The request layer checks the same response and validates the text on open. */
function publish(attempt: Attempt, message: AssistantMessage, text: string, stopReason: "pending" | "toolUse") {
    // Whitespace can be a delta of its own. Keep it for the next comparison,
    // but never offer a blank assistant or guess from an advanced partial.
    attempt.fragment = text;
    attempt.published = undefined;
    const blocks = message.content.filter(block => block.type === "text");
    if (blocks.length !== 1 || blocks[0].text !== text) return;
    const { role, api, provider, model, responseId, timestamp, usage } = message;
    attempt.published = {
        text,
        message: { role, api, provider, model, responseId, timestamp, stopReason, usage, content: [{ type: "text", text }] },
    };
}

/** One live main attempt per runner. The registry dispatcher may also see
 * another runner, cache warming and summary requests on this same runtime. */
export function observeMain(pi: ExtensionAPI, ctx: ExtensionContext) {
    const source = new ResponsesSnapshots();
    const { sessionManager: manager, modelRegistry: registry } = ctx;
    let active: Attempt | undefined;

    // Build a transient scope rather than retaining a model with auth headers.
    function scope(signal: AbortSignal): SnapshotScope {
        const model = ctx.model;
        requireEvidence(model?.api === "openai-responses");
        return { manager, registry, api: pi, model, signal };
    }

    function invalidate() {
        active = undefined;
        source.invalidate();
    }

    // A failed witness only costs the current sample. Never catch, retry or
    // replace a failure from a downstream extension, provider or fetch.
    function observe(attempt: Attempt, read: () => boolean) {
        if (attempt !== active) return;
        try {
            if (read()) return;
        } catch { /* No diagnostic may contain payload or provider data. */ }
        if (attempt === active) invalidate();
    }

    const overlay: RequestOverlay = {
        matches: model => !!active && !active.prepared && model.api === "openai-responses",
        apply(model, context, options, original) {
            const attempt = active;
            if (!attempt || !options?.onPayload || !original?.onPayload || original.disableContinuation ||
                original.signal !== attempt.signal || attempt.signal.aborted || attempt.prepared) return { context, options };
            try {
                if (ctx.signal !== attempt.signal || original.sessionId !== manager.getSessionId()) return { context, options };
                attempt.prepared = true;
                const effort = captureMainEffort(model, original, options);
                const prior = options.onPayload;
                const call = options.fetch ?? globalThis.fetch;
                const onPayload: StreamOptions["onPayload"] = (payload, route) => {
                    // before_provider_request has no request ID. Only admit the
                    // very object entering this invocation's Pi hook chain.
                    if (active === attempt && payload && typeof payload === "object") attempt.payloads.add(payload);
                    return prior.call(options, payload, route);
                };
                const fetch: FetchFunction = (input, init) => {
                    observe(attempt, () => !!attempt.checked && typeof init?.body === "string" && !!init.method &&
                        source.observePost(attempt.ticket, {
                            model, context, signal: attempt.signal, fetch: call, init,
                            url: String(input), method: init.method, body: init.body,
                            effort, decorated: prior !== original.onPayload,
                        }));
                    return call(input, init);
                };
                const onProviderStreamEvent: StreamOptions["onProviderStreamEvent"] = (data, route) => {
                    observe(attempt, () => {
                        if (!source.providerEvent(attempt.ticket, route, data)) return false;
                        observePhase(attempt, data);
                        return true;
                    });
                    return options.onProviderStreamEvent?.(data, route);
                };
                return { context, options: { ...options, onPayload, fetch, onProviderStreamEvent } };
            } catch {
                invalidate();
                return { context, options };
            }
        },
    };

    return {
        overlay, invalidate,
        begin(messages: Transcript) {
            invalidate();
            const signal = ctx.signal;
            if (!signal || ctx.model?.api !== "openai-responses") return;
            const ticket = source.begin(scope(signal), messages);
            if (ticket) active = { ticket, signal, payloads: new WeakSet() };
        },
        before(payload: unknown) {
            const attempt = active;
            if (!attempt || !payload || typeof payload !== "object" || !attempt.payloads.delete(payload)) return;
            observe(attempt, () => {
                attempt.checked = source.beforeProvider(attempt.ticket, payload);
                return attempt.checked;
            });
        },
        update({ message, assistantMessageEvent: event }: MessageUpdateEvent) {
            const attempt = active;
            if (!attempt || attempt.closing || attempt.finished || message.role !== "assistant") return;
            if (attempt.signal.aborted || ctx.signal !== attempt.signal) return;
            if (event.type !== "text_start" && event.type !== "text_delta" && event.type !== "text_end") return;

            const answer = message.stopReason === "stop" ? attempt.finalAnswer : undefined;
            if (!answer && (message.stopReason !== "pending" || event.type === "text_start")) return;
            const block = message.content[event.contentIndex];
            requireEvidence(block?.type === "text" && message.content === event.partial.content);
            if (answer) {
                requireEvidence(attempt.responseId && message.responseId === attempt.responseId &&
                    event.partial.responseId === attempt.responseId);
            }
            if (event.type === "text_start") {
                // Pi's contentIndex is not the provider's output_index. Pin the
                // actual text_start objects without retaining the live reply.
                requireEvidence(answer && !answer.slot);
                answer.slot = {
                    index: event.contentIndex,
                    partial: new WeakRef(event.partial),
                    block: new WeakRef(block),
                };
                // Never join an earlier commentary slot to the new one. The
                // single-text check in publish does not constrain committed turns.
                attempt.fragment = undefined;
                attempt.published = undefined;
                return;
            }
            if (answer) {
                const { slot } = answer;
                requireEvidence(slot && slot.index === event.contentIndex && slot.partial.deref() === event.partial &&
                    slot.block.deref() === block);
                if (event.type === "text_delta") {
                    requireEvidence(answer.pendingDeltas > 0);
                    answer.pendingDeltas--;
                } else {
                    requireEvidence(answer.done && answer.pendingDeltas === 0);
                    attempt.finalAnswer = undefined;
                }
            }
            const text = event.type === "text_end" ? event.content : (attempt.fragment ?? "") + event.delta;
            // Only this detached render witness is pending until message_end.
            publish(attempt, message, text, "pending");
        },
        end(message: AssistantMessage) {
            if (!active) return;
            active.finalAnswer = undefined;
            active.fragment = undefined;
            active.published = undefined;
            if (message.stopReason === "stop") active.closing = true;
            else if (message.stopReason === "toolUse") {
                // The tool issuer is persisted before execution. Its visible
                // text may be complete now; never copy the call or arguments.
                const text = message.content.find(block => block.type === "text");
                if (text) publish(active, message, text.text, "toolUse");
            } else invalidate();
        },
        finish(event: TurnEndEvent) {
            if (!active) return;
            if (!active.closing || !source.finish(active.ticket, scope(active.signal), event)) return invalidate();
            active.closing = false;
            active.finished = true;
        },
        settle() {
            if (!active?.finished || active.signal.aborted) invalidate();
        },
        open() {
            const attempt = active;
            const hasText = !!attempt?.fragment?.trim();
            if (!attempt || attempt.closing || (hasText && !attempt.published)) {
                return { ok: false, reason: "unavailable" } as const;
            }
            const current = scope(attempt.signal);
            return source.open(attempt.ticket, current, {
                ...sessionAccess(current, ctx), published: hasText ? attempt.published : undefined,
            });
        },
        dispose() {
            active = undefined;
            source.dispose();
        },
    };
}
