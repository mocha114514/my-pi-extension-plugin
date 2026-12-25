import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { verifiedCitationSource, type MpepWebSearchTextContent } from "./citations.ts";
import { restoreImageGeneration } from "./image-generation/index.ts";

type Messages = ContextWithSystemEvent["messages"];

/** Only remove our presentation metadata. Never match URLs or paths in actual provider text. */
function restoreAssistant(message: AssistantMessage): AssistantMessage {
    const original = restoreImageGeneration(message);
    let changed = false;
    const content = original.content.map(block => {
        if (block.type !== "text" || !("mpepWebSearch" in block)) return block;
        changed = true;
        const cited = block as MpepWebSearchTextContent;
        const source = verifiedCitationSource(cited);
        const { mpepWebSearch, textSignature, ...current } = cited;
        // Never associate an edit with the provider's original item ID or phase.
        return source === undefined ? current : { ...current, text: source, textSignature };
    });
    return changed ? { ...original, content } : original;
}

function restoreMessages(messages: Messages): Messages {
    let copy: Messages | undefined;
    messages.forEach((message, index) => {
        if (message.role !== "assistant") return;
        const restored = restoreAssistant(message);
        if (restored !== message) (copy ??= messages.slice())[index] = restored;
    });
    return copy ?? messages;
}

/**
 * Pi 1.11 passes the collected array itself to generateBranchSummary, not a
 * later reassignment of preparation.entriesToSummarize. Replace its slots only:
 * the entries in those slots still belong to SessionManager. An edit supplies
 * its own content, so clean it separately without undoing omissions or edits.
 */
function restoreBranch(entries: SessionEntry[]): void {
    const assistants = new Map<string, AssistantMessage>();
    entries.forEach((entry, index) => {
        if (entry.type === "message" && entry.message.role === "assistant") {
            assistants.set(entry.id, entry.message);
            const message = restoreAssistant(entry.message);
            if (message !== entry.message) entries[index] = { ...entry, message };
        } else if (entry.type === "context_edit" && Array.isArray(entry.replacement?.content)) {
            const target = assistants.get(entry.targetId);
            if (!target) return;
            const content = entry.replacement.content as AssistantMessage["content"];
            const restored = restoreAssistant({ ...target, content });
            if (restored.content !== content) entries[index] = { ...entry, replacement: { content: restored.content } };
        }
    });
}

export function installDisplayProjection(pi: ExtensionAPI): void {
    // Ordinary context hooks can fold the system/tool timeline. Summaries bypass
    // both context hooks and instead serialize their own preparation arrays.
    pi.on("context_with_system", event => {
        const messages = restoreMessages(event.messages);
        if (messages !== event.messages) return { messages };
    });
    pi.on("session_before_compact", ({ preparation }) => {
        preparation.messagesToSummarize = restoreMessages(preparation.messagesToSummarize);
        preparation.turnPrefixMessages = restoreMessages(preparation.turnPrefixMessages);
    });
    pi.on("session_before_tree", ({ preparation }) => {
        if (preparation.userWantsSummary) restoreBranch(preparation.entriesToSummarize);
    });
}
