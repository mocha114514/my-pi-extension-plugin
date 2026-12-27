import {
    getCurrentSystemPrompt,
    type AssistantMessage,
    type Message,
    type SystemMessage,
    type TextContent,
    type ToolCall,
    type ToolResultMessage,
    type UserMessage,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext } from "@earendil-works/pi-coding-agent";

function visible(value: object): boolean {
    return !("display" in value && value.display === false)
        && !("hidden" in value && value.hidden)
        && !("internal" in value && value.internal)
        && !("excludeFromContext" in value && value.excludeFromContext);
}

// Keep only prose, never opaque block metadata. Also reject inline media and
// explicit credentials pasted into otherwise visible text (including tool output).
const inlineData = /data:[^\s,]*;base64,|-----BEGIN [\w ]*PRIVATE KEY-----/i;
const credential = /\bbearer\s+\S+|\bsk-[\w-]{6,}|\b\w+:\/\/[^\s/]+@|(?:api[-_]?key|authorization|password|secret|token|cookie)\s*["']?\s*[:=]\s*\S/i;

function prose(value: unknown): value is string {
    return typeof value === "string" && !!value.trim() && !inlineData.test(value) && !credential.test(value);
}

function copyText(block: TextContent): TextContent[] {
    if (!visible(block)) return [];
    const text = Object.getOwnPropertyDescriptor(block, "text")?.value;
    return prose(text) ? [{ type: "text", text }] : [];
}

function textBlocks(blocks: ToolResultMessage["content"]): TextContent[] {
    return blocks.flatMap(block => block.type === "text" ? copyText(block) : []);
}

function copyContent(content: UserMessage["content"]): string | TextContent[] {
    if (typeof content === "string") return prose(content) ? content : "";
    return textBlocks(content);
}

function systemText(message: SystemMessage): SystemMessage {
    // Pi also renders a textual tool inventory in its named `tools` section.
    // A rejected replacement must clear, not expose, the previous section.
    const sections = Object.entries(message.sections ?? {}).map(([name, value]) => [
        name, name !== "tools" && prose(value) ? value : null,
    ]);
    const { content, timestamp } = message;
    return {
        role: "system",
        content: copyContent(content),
        sections: Object.fromEntries(sections),
        timestamp,
    };
}

/** Accept a whole batch or none of it. A parallel batch can finish out of order;
 * wait for the end of the result run so a late duplicate still invalidates it. */
function completedTurn(
    assistant: AssistantMessage,
    results: ToolResultMessage[],
    position: number,
): Message[] | undefined {
    const { stopReason, api, provider, model, timestamp } = assistant;
    if (!visible(assistant) || (stopReason !== "stop" && stopReason !== "toolUse")) return;

    const pending = new Map<string, ToolCall>();
    const content: AssistantMessage["content"] = [];
    for (const block of assistant.content) {
        if (block.type === "text") {
            content.push(...copyText(block));
        } else if (block.type === "toolCall") {
            if (!visible(block) || !block.id || pending.has(block.id) || !prose(block.name)) return;
            // Only the call/result relationship is needed. Arguments may carry
            // credentials or media, and provider IDs can refer to private state.
            const call: ToolCall = {
                type: "toolCall",
                id: `call_btw_${position}_${pending.size}`,
                name: block.name,
                arguments: {},
            };
            pending.set(block.id, call);
            content.push(call);
        }
    }
    if (!content.length || (stopReason === "toolUse" && !pending.size)) return;
    if (pending.size !== results.length) return;

    const turn: Message[] = [{
        role: "assistant", content, api, provider, model, stopReason, timestamp,
        // Required by Pi, but the main session's accounting is not conversation data.
        usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    }];
    for (const result of results) {
        const call = pending.get(result.toolCallId);
        if (!call || call.name !== result.toolName || !visible(result)) return;
        pending.delete(result.toolCallId);
        turn.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: textBlocks(result.content),
            // A tool can report a failure and still fully answer its call.
            isError: result.isError,
            timestamp: result.timestamp,
        });
    }
    return turn;
}

/** Snapshot the active leaf once. Project BEFORE clipping: an edit after the
 * last completed turn can replace or omit something inside that turn. */
export function captureBranch(manager: ExtensionContext["sessionManager"]): Message[] {
    const { messages } = manager.buildSessionProjection();
    const history: Message[] = [];
    const questions: UserMessage[] = [];
    let boundary = -1;

    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (message.role === "branchSummary" || message.role === "compactionSummary") {
            // Let Pi render summaries, but never convert extension records to user input.
            if (visible(message) && prose(message.summary)) history.push(...convertToLlm([message]));
        } else if (message.role === "user") {
            if (!visible(message)) continue;
            const content = copyContent(message.content);
            if (content.length) questions.push({ role: "user", content, timestamp: message.timestamp });
        } else if (message.role === "toolResult") {
            // An orphan cannot answer a pending user or complete an interrupted batch.
            questions.length = 0;
        } else if (message.role === "assistant") {
            const results: ToolResultMessage[] = [];
            for (let j = i + 1; j < messages.length; j++) {
                const next = messages[j];
                if (next.role === "system" || next.role === "custom") continue;
                if (next.role !== "toolResult") break;
                results.push(next);
                i = j;
            }
            const turn = completedTurn(message, results, history.length);
            if (turn) {
                history.push(...questions, ...turn);
                boundary = i;
            }
            // A failed batch must not poison subsequent independent turns.
            questions.length = 0;
        }
    }

    if (boundary < 0) return [];
    // System patches are chronological, unlike retroactive context edits. Stop
    // at the answer or last matching result, not at the next request's prompt.
    const systems: SystemMessage[] = [];
    for (const message of messages.slice(0, boundary + 1)) {
        if (message.role === "system" && visible(message)) systems.push(systemText(message));
    }
    const prompt = getCurrentSystemPrompt(systems);
    if (prompt) history.unshift({ role: "system", content: prompt, timestamp: systems[0].timestamp });
    return history;
}
