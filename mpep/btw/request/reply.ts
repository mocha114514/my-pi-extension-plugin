import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SnapshotModel } from "./evidence.ts";
import { fingerprint, project, requireEvidence, requirePublicString } from "./transcript.ts";

interface OutputItem {
    type: string;
    role?: string;
    status?: string;
    content?: { type: string; text?: string }[];
    name?: string;
    call_id?: string;
}

export interface Reply {
    responseId?: string;
    completed?: string;
}

function ordinary(item: OutputItem): void {
    requireEvidence(["message", "reasoning", "function_call"].includes(item.type));
}

/** No frame log or streamed-text buffer. Only the creation identity and a
 * digest of the completed public output survive a provider callback. */
export function observeReply(reply: Reply, data: unknown): void {
    const event = data as { type: string; item: OutputItem; response: { id: string; status: string; output: OutputItem[] } };
    const { type, response } = event;
    if (type === "response.created") {
        requireEvidence(!reply.responseId && typeof response.id === "string" && response.id.trim());
        reply.responseId = response.id;
        return;
    }
    requireEvidence(reply.responseId && !reply.completed);
    requireEvidence(!["error", "response.error", "response.failed", "response.incomplete", "response.cancelled"].includes(type));
    if (type === "response.output_item.added" || type === "response.output_item.done") ordinary(event.item);
    if (type !== "response.completed") return;
    requireEvidence(response.id === reply.responseId && response.status === "completed" && Array.isArray(response.output));
    const visible = [];
    for (const item of response.output) {
        ordinary(item);
        if (item.type === "reasoning") continue;
        if (item.type === "function_call") {
            visible.push(["call", item.call_id, item.name]);
            continue;
        }
        requireEvidence(item.role === "assistant" && item.status === "completed" && Array.isArray(item.content));
        const parts = item.content.map(block => {
            requireEvidence(block.type === "output_text" && typeof block.text === "string");
            return block.text;
        });
        visible.push(["text", parts.join("")]);
    }
    reply.completed = fingerprint(visible);
}

export function sameReply(reply: Reply, model: SnapshotModel, message: AssistantMessage): boolean {
    return message.role === "assistant" && !!reply.responseId && message.responseId === reply.responseId &&
        message.api === model.api && message.provider === model.provider && message.model === model.id;
}

export function matchesOutput(reply: Reply, message: AssistantMessage): boolean {
    const visible = message.content.flatMap(block => {
        if (block.type === "thinking") return [];
        if (block.type === "text") return [["text", block.text]];
        return [["call", block.id.split("|")[0], block.name]];
    });
    return fingerprint(visible) === reply.completed;
}

/** A normal terminal message, never a delayed partial or a continuation. */
export function finalReply(reply: Reply, model: SnapshotModel, message: AssistantMessage) {
    requireEvidence(message.stopReason === "stop" && sameReply(reply, model, message) && matchesOutput(reply, message));
    const view = project([message], model);
    const final = view.messages[0];
    requireEvidence(final.role === "assistant");
    final.content = final.content.map(block => {
        requireEvidence(block.type === "text");
        requirePublicString(block.text);
        return { type: "text", text: block.text };
    });
    return { message: final, digest: fingerprint(view) };
}
