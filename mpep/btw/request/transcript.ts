import { createHash } from "node:crypto";
import type { Api, AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import { convertToLlm, type ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

export type Transcript = ContextWithSystemEvent["messages"];

export function fingerprint(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A witness is relative to public assistant items, not message indices: Pi
 * can emit several items per message and fold system updates differently. */
interface ReasoningWitness {
    before: number;
    signature: string;
    summary: string;
}

export interface Projection {
    messages: Message[];
    reasoning: ReasoningWitness[];
}

/** Never interpolate rejected data or provider diagnostics into a failure. */
export function requireEvidence(value: unknown): asserts value {
    if (!value) throw new Error("Unverified BTW context");
}

// Credentials and metadata are not prompt prose. Keep these checks on all
// structural keys and on values outside the explicit text slots below.
const embeddedData = /data:[^\s,]*;base64,/i;
const sensitiveName = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|password|secret|(?:access|refresh|session)[-_]?token|token|private[-_]?key|encrypted_content|thinkingSignature|thoughtSignature|audio_url|image_url|video_id|file_id)$/i;
const sensitiveText = /(?:\b(?:bearer|basic)\s+[\w+/.=-]+|\b(?:api[-_]?key|authorization|password|secret|token|cookie)\s*["']?\s*[:=]\s*\S|\bsk-[\w-]{6,}|-----BEGIN [\w ]*PRIVATE KEY-----|\w+:\/\/[^\s/]+@)/i;

function sensitive(value: string): boolean {
    return embeddedData.test(value) || sensitiveText.test(value);
}

export function requirePublicString(value: unknown): asserts value is string {
    requireEvidence(typeof value === "string" && value.trim() && !sensitive(value));
}

/** Copy only inert JSON data. In particular, structuredClone and JSON.stringify
 * alone can invoke getters or serializers owned by another extension. */
export function copyData(value: unknown): unknown {
    if (typeof value === "string") {
        requireEvidence(!sensitive(value));
        return value;
    }
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
    return copyFields(value, copyData);
}

// The caller selects how to copy immediate values only. Descriptors, keys,
// prototypes and dense array checks are identical for every kind of content.
function copyFields(value: unknown, copy: (item: unknown, key: string) => unknown): unknown {
    requireEvidence(value && typeof value === "object");
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    requireEvidence(array ? prototype === Array.prototype : prototype === Object.prototype || prototype === null);
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(value)) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        requireEvidence(field && "value" in field && key !== "__proto__" && key !== "toJSON");
        if (field.value === undefined) continue;
        requireEvidence(!sensitiveName.test(key) && !sensitive(key));
        if (array) requireEvidence(key === String(entries.length));
        entries.push([key, copy(field.value, key)]);
    }
    if (!array) return Object.fromEntries(entries);
    requireEvidence(entries.length === value.length);
    return entries.map(([, item]) => item);
}

// The branch, hook and POST must still agree on the exact text. Its wording
// is not evidence about credentials; embedded media is never plain prose.
function copyText(value: unknown): string {
    requireEvidence(typeof value === "string" && !embeddedData.test(value));
    return value;
}

function copyTextBlock(block: unknown): unknown {
    return copyFields(block, (value, key) => key === "text" ? copyText(value) : copyData(value));
}

// Only projected message fields reach here, never tool schemas or arguments.
// Pi renders section values and summary strings as part of the effective prompt.
function copyPromptField(key: string, value: unknown): unknown {
    if (key === "content") return Array.isArray(value) ? copyFields(value, copyTextBlock) : copyText(value);
    if (key === "summary") return copyText(value);
    if (key === "sections" && value !== null) {
        requireEvidence(!Array.isArray(value));
        return copyFields(value, section => section === null ? null : copyText(section));
    }
    return copyData(value);
}

function keysOnly(value: object, allowed: string[]): void {
    requireEvidence(Object.keys(value).every(key => allowed.includes(key)));
}

function validateText(block: { type: string; text?: string; textSignature?: string }, signed: boolean): void {
    requireEvidence(block.type === "text" && typeof block.text === "string");
    keysOnly(block, signed ? ["type", "text", "textSignature"] : ["type", "text"]);
    if (block.textSignature === undefined) return;
    const signature = block.textSignature;
    requireEvidence(typeof signature === "string");
    if (/^[\w-]{1,64}$/.test(signature)) return;
    const parsed = JSON.parse(signature);
    keysOnly(parsed, ["v", "id", "phase"]);
    requireEvidence(parsed.v === 1 && typeof parsed.id === "string" && /^[\w-]{1,64}$/.test(parsed.id));
    requireEvidence(parsed.phase === undefined || parsed.phase === "commentary" || parsed.phase === "final_answer");
}

/** Pi's Responses encoder drops exactly these assistant turns. A tool
 * result with isError, a pending reply or a length limit is not a gap. */
export function omittedReply(message: Transcript[number]): boolean {
    if (Object.getOwnPropertyDescriptor(message, "role")?.value !== "assistant") return false;
    const reason = Object.getOwnPropertyDescriptor(message, "stopReason")?.value;
    return reason === "aborted" || reason === "error";
}

// Pi synthesizes "No result provided" for orphaned calls. Validate real pairs
// before encoding instead of treating that placeholder (or its text) as proof.
function validate(messages: Message[], lastUser: number): void {
    const pending = new Map<string, string>();
    const used = new Set<string>();
    let conversation = false;
    for (const [index, message] of messages.entries()) {
        requireEvidence(Number.isFinite(message.timestamp));
        if (message.role === "toolResult") {
            requireEvidence(pending.has(message.toolCallId) && pending.get(message.toolCallId) === message.toolName);
            requireEvidence(typeof message.isError === "boolean" && Array.isArray(message.content));
            pending.delete(message.toolCallId);
            for (const block of message.content) validateText(block, false);
            continue;
        }
        // Check the boundary before skipping a failed reply. A result on the
        // other side must never complete an earlier, unfinished tool call.
        requireEvidence(!pending.size);
        if (omittedReply(message)) {
            requireEvidence(index < lastUser && Array.isArray(message.content) && !message.content.length);
            continue;
        }
        if (message.role === "system") {
            for (const tool of message.toolsAdded ?? []) {
                keysOnly(tool, ["name", "description", "parameters", "constrainedSampling"]);
                requireEvidence(typeof tool.name === "string" && tool.name && typeof tool.description === "string");
                requireEvidence(tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters));
            }
            for (const tool of message.toolsRemoved ?? []) {
                keysOnly(tool, ["name"]);
                requirePublicString(tool.name);
            }
            for (const value of Object.values(message.sections ?? {})) requireEvidence(value === null || typeof value === "string");
        } else {
            conversation = true;
        }
        if (message.role !== "assistant") {
            if (typeof message.content !== "string") {
                requireEvidence(Array.isArray(message.content));
                for (const block of message.content) validateText(block, false);
            }
            continue;
        }
        requireEvidence(message.stopReason === "stop" || message.stopReason === "toolUse");
        requireEvidence(Array.isArray(message.content) && message.content.length > 0);
        requirePublicString(message.api);
        requirePublicString(message.provider);
        requirePublicString(message.model);
        for (const block of message.content) {
            if (block.type !== "toolCall") {
                validateText(block, true);
                continue;
            }
            keysOnly(block, ["type", "id", "name", "arguments", "namespace"]);
            requireEvidence(typeof block.id === "string" && block.id && typeof block.name === "string" && block.name);
            requireEvidence(block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments));
            const [id] = block.id.split("|");
            requireEvidence(id && !used.has(id));
            used.add(id);
            pending.set(block.id, block.name);
        }
    }
    requireEvidence(conversation && !pending.size);
}

// Preserve the existing messages and let Pi convert its own summary entries.
// Do not retain storage-only details, nested calls, response handles or errors.
const fields = {
    system: ["content", "sections", "toolsAdded", "toolsRemoved"],
    user: ["content"],
    // Only the portion Pi itself converts. No renderer state, drafts or details.
    custom: ["content"],
    assistant: ["content", "api", "provider", "model", "providerThinkingLevel", "stopReason"],
    toolResult: ["content", "toolCallId", "toolName", "isError"],
    compactionSummary: ["summary"],
    branchSummary: ["summary"],
};

export function project(source: Transcript, model: Pick<Model<Api>, "api" | "provider" | "id">): Projection {
    const reasoning: ReasoningWitness[] = [];
    let ordinal = 0;
    const data = source.map(message => {
        const role = Object.getOwnPropertyDescriptor(message, "role")?.value;
        requireEvidence(typeof role === "string" && Object.hasOwn(fields, role));
        const item: Record<string, unknown> = { role };
        // Keep the native role/content/timestamp order for summary-to-user conversions.
        for (const key of [...fields[role as keyof typeof fields], "timestamp"]) {
            const field = Object.getOwnPropertyDescriptor(message, key);
            if (!field) continue;
            requireEvidence("value" in field);
            if (role !== "assistant" || key !== "content") {
                if (field.value !== undefined) item[key] = copyPromptField(key, field.value);
                continue;
            }

            // Never pass hidden blocks to copyData, convertToLlm or Pi's encoder.
            // In particular, never rehydrate a provider item from its signature.
            const blocks = field.value;
            requireEvidence(Array.isArray(blocks));
            if (omittedReply(message)) {
                // Preserve the slot, reason and model for provenance comparisons,
                // without inspecting even one partial block or reasoning signature.
                item.content = [];
                continue;
            }
            const visible: unknown[] = [];
            for (let index = 0; index < blocks.length; index++) {
                const block = Object.getOwnPropertyDescriptor(blocks, index)?.value;
                const type = Object.getOwnPropertyDescriptor(block, "type")?.value;
                if (type !== "thinking") {
                    visible.push(type === "text" ? copyTextBlock(block) : copyData(block));
                    ordinal++;
                    continue;
                }
                keysOnly(block, ["type", "thinking", "thinkingSignature"]);
                const signature = Object.getOwnPropertyDescriptor(block, "thinkingSignature")?.value;
                const summary = Object.getOwnPropertyDescriptor(block, "thinking")?.value;
                requireEvidence(typeof signature === "string" && signature && typeof summary === "string");
                reasoning.push({ before: ordinal, signature: fingerprint(signature), summary: fingerprint(summary) });
            }
            // A signed item without its adjacent public message/call is ambiguous.
            requireEvidence(reasoning.at(-1)?.before !== ordinal);
            item.content = visible;
        }
        if (role === "assistant") {
            requireEvidence(item.api === model.api && item.provider === model.provider && item.model === model.id);
            // Usage is required by Pi but is not prompt data. Never copy accounting metadata.
            item.usage = emptyUsage();
        }
        if (role === "compactionSummary" || role === "branchSummary") requireEvidence(typeof item.summary === "string");
        return item;
    }) as Transcript;
    // Only a later, nonempty user turn can make a failure historical. Check
    // before conversion: Pi also renders summaries and custom entries as users.
    const lastUser = data.findLastIndex(message => message.role === "user" && (
        typeof message.content === "string" ? message.content.trim() :
            message.content.some(block => block.type === "text" && block.text.trim())
    ));
    const messages = convertToLlm(data);
    requireEvidence(messages.length === source.length);
    validate(messages, lastUser);
    return { messages, reasoning };
}

function emptyUsage(): AssistantMessage["usage"] {
    return {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

/** A render witness must cover the exact public text, not a partial tool or
 * thinking block. Only model-visible text is copied from the in-flight reply. */
export function publicTail(message: AssistantMessage, displayed: string): AssistantMessage {
    requireEvidence(copyText(displayed).trim());
    requireEvidence(Number.isFinite(message.timestamp));
    const visible = message.content.filter(block => Object.getOwnPropertyDescriptor(block, "type")?.value === "text");
    requireEvidence(visible.length === 1 && displayed === Object.getOwnPropertyDescriptor(visible[0], "text")?.value);
    return {
        role: "assistant", api: message.api, provider: message.provider, model: message.model,
        content: [{ type: "text", text: displayed }], timestamp: message.timestamp,
        stopReason: "stop", usage: emptyUsage(),
    };
}
