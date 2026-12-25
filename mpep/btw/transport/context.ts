import { normalizeContext, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { BtwRequest } from "../core/contracts.ts";
import type { Snapshot } from "../request/snapshot.ts";
import { requireEvidence } from "../request/transcript.ts";

const instruction = [
    "This is a separate quick Q&A. Use the preceding conversation only as background.",
    "Answer the side question directly. Do not continue the main task, use tools, or take actions.",
].join(" ");

function answer({ api, provider, id }: Snapshot["model"], text: string): AssistantMessage {
    return {
        role: "assistant", api, provider, model: id, timestamp: Date.now(), stopReason: "stop",
        content: [{ type: "text", text }],
        usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    };
}

/** Pi may fold a later system message into the head. Put the instruction in
 * the first side user message instead, keeping the authorized prefix intact. */
export function sideContext(snapshot: Snapshot, request: BtwRequest) {
    const messages: Message[] = structuredClone([...snapshot.messages]);
    const question = (text: string) => {
        requireEvidence(typeof text === "string" && text.trim());
        const content = [{ type: "text" as const, text }];
        if (messages.length === snapshot.messages.length) content.unshift({ type: "text", text: instruction });
        messages.push({ role: "user", content, timestamp: Date.now() });
    };
    for (const exchange of request.history) {
        question(exchange.question);
        requireEvidence(typeof exchange.answer === "string" && exchange.answer.trim());
        messages.push(answer(snapshot.model, exchange.answer));
    }
    question(request.question);
    return normalizeContext({ messages });
}
