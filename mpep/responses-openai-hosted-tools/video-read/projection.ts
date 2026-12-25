import { isDeepStrictEqual } from "node:util";
import { parseToolCallArguments } from "@earendil-works/pi-ai";

type Item = Record<string, unknown>;

// Pi 1.11 shortens signed message IDs longer than 64 UTF-16 units. The host
// aliases pi-ai's root for extensions, not its internal hash module.
function messageId(id: string): string {
    if (id.length <= 64) return id;
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < id.length; i++) {
        const code = id.charCodeAt(i);
        a = Math.imul(a ^ code, 2654435761);
        b = Math.imul(b ^ code, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return `msg_${(b >>> 0).toString(36)}${(a >>> 0).toString(36)}`;
}

/** Pi strips lone surrogates from text and grammar input, not JSON arguments. */
function wireText(text: string): string {
    return text.replace(/[\uD800-\uDFFF]/gu, "");
}

function matchesArguments(original: unknown, projected: unknown): boolean {
    if ((original !== undefined && typeof original !== "string") || typeof projected !== "string") return false;
    // The adapter repairs some malformed strings and projects invalid or empty
    // arguments as {}. Only the original goes through that tolerant parser:
    // a malformed replacement from a request hook must not become a match.
    const expected = JSON.stringify(parseToolCallArguments(original).arguments);
    if (projected === expected) return true;
    try {
        return isDeepStrictEqual(JSON.parse(projected), JSON.parse(expected));
    } catch {
        return false;
    }
}

function matchesMessage(original: Item, projected: Item): boolean {
    if (typeof original.id !== "string" || projected.id !== messageId(original.id) ||
        projected.role !== "assistant" || projected.status !== "completed" ||
        !Array.isArray(original.content) || !Array.isArray(projected.content) || projected.content.length !== 1) return false;

    // processResponsesStream joins text and refusals before the transcript is
    // signed. Display projection has already restored citation sourceText;
    // Pi emits one output_text with no annotations, regardless of part count.
    const text = original.content.map(part => part?.type === "output_text" ? part.text : part?.refusal).join("");
    const phase = original.phase === "commentary" || original.phase === "final_answer" ? original.phase : undefined;
    const part = projected.content[0];
    return projected.phase === phase && part?.type === "output_text" && part.text === wireText(text) &&
        Array.isArray(part.annotations) && part.annotations.length === 0;
}

/** Check the visible span before replacing it with the original stateless response. */
export function matchesProjection(original: Item, projected: Item): boolean {
    if (projected.type !== original.type) return false;
    // Reasoning signatures may be backfilled from the terminal snapshot.
    if (original.type === "reasoning") return projected.id === original.id;
    if (original.type === "message") return matchesMessage(original, projected);
    if (projected.call_id !== original.call_id || projected.name !== original.name ||
        projected.namespace !== original.namespace) return false;
    if (original.type === "function_call") return matchesArguments(original.arguments, projected.arguments);
    return original.type === "custom_tool_call" && typeof original.input === "string" &&
        projected.input === wireText(original.input);
}
