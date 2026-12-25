import {
    getCurrentTools, type Model, type StreamOptions, type SystemMessage, type Tool, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { registerNativeVideoPolicy } from "../shared/media/access.ts";
import type { HostedToolsModel, HostedToolsRules } from "./config.ts";

const attach = "attach_video";

// In codemode 'only', Pi lists direct tools as generated samples and then
// omits the corresponding function declarations. Touch only those exact blocks
// in the codemode section, never mentions in prompts, user text or tool results.
const attachmentSample = new RegExp(
    "^### `" + attach + "`\\n(?:(?!^### `)[\\s\\S])*?^codemode tool declaration:\\n```ts\\n" +
    "declare const tools: \\{ " + attach + "\\([\\s\\S]*?^```$",
    "m",
);

/** Remove both sides of every historical delta, not just the adapter's top-level tools. */
function hideAttachment(message: SystemMessage): SystemMessage {
    const { toolsAdded, toolsRemoved, sections } = message;
    const code = sections?.codemode;
    const filtered = code?.includes(attach) ? code.replace(attachmentSample, "") : code;
    const changes = toolsAdded?.some(tool => tool.name === attach) || toolsRemoved?.some(tool => tool.name === attach);
    if (!changes && filtered === code) return message;

    const copy = { ...message };
    if (changes) {
        const added = toolsAdded?.filter(tool => tool.name !== attach);
        const removed = toolsRemoved?.filter(tool => tool.name !== attach);
        if (added?.length) copy.toolsAdded = added;
        else delete copy.toolsAdded;
        if (removed?.length) copy.toolsRemoved = removed;
        else delete copy.toolsRemoved;
    }
    if (filtered !== code) copy.sections = { ...sections, codemode: filtered?.trim() ? filtered : null };
    return copy;
}

interface RequestTools {
    attachment?: Tool;
    projected?: HostedToolsModel;
    sample?: string;
}

/** A section update replaces the whole section. Do not revive an earlier sample. */
function currentSample(messages: ContextWithSystemEvent["messages"]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== "system") continue;
        const code = message.sections?.codemode;
        if (code !== undefined) return code?.match(attachmentSample)?.[0];
    }
}

/**
 * Install once per hosted-tools extension. Pi first supplies a request copy to
 * context_with_system (including non-Responses models), then the provider sees
 * the physical route. Only the current declaration crosses that boundary, not
 * the transcript, a global tool list, or provider/model guesses.
 */
export function installVideoTools(
    pi: ExtensionAPI,
    getRules: () => Pick<HostedToolsRules, "forModel">,
) {
    let request: RequestTools | undefined;
    let reply: { model: HostedToolsModel; calls: Set<string> } | undefined;
    let unregisterPolicy: (() => void) | undefined;

    const resetRequest = () => {
        request = undefined;
        reply = undefined;
    };
    const native = (model: HostedToolsModel) => getRules().forModel(model).video_read === true;
    const attachmentActive = () => request?.attachment !== undefined && pi.getActiveTools().includes(attach);
    const canAttach = () => !!request?.projected && attachmentActive();

    // The policy belongs to the session, not to an individual request or run.
    // The registry must still know the configured capability when attachment is disabled.
    function resetSession(): void {
        resetRequest();
        unregisterPolicy?.();
        unregisterPolicy = undefined;
    }

    function bindSession(registry: ModelRegistry): void {
        resetSession();
        unregisterPolicy = registerNativeVideoPolicy(registry, native);
    }

    pi.on("context_with_system", ({ messages }) => {
        resetRequest();
        // Replay Pi's deltas before intersecting them with the live loadout. A
        // historical tool may have been removed by a user or a child allowlist.
        const declared = getCurrentTools(messages).find(tool => tool.name === attach);
        const attachment = declared && pi.getActiveTools().includes(attach) ? declared : undefined;
        request = { attachment, sample: attachment && currentSample(messages) };
        let changed = false;
        const projected = messages.map(message => {
            if (message.role !== "system") return message;
            const result = hideAttachment(message);
            if (result !== message) changed = true;
            return result;
        });
        return changed ? { messages: projected } : undefined;
    });

    function projectContext(
        model: Model<string>, context: TranscriptContext, options: StreamOptions | undefined, bridgeReady: boolean,
    ): TranscriptContext {
        // Summaries and cache warmers must never acquire a live attachment tool.
        if (!options?.onPayload || options.disableContinuation || !native(model)) return context;
        // A skipped auxiliary request can filter its own copy, but it does not own the live grant.
        if (bridgeReady && request) request.projected = undefined;
        const available = bridgeReady && attachmentActive() ? request : undefined;
        const messages = context.messages.map(message => message.role === "system"
            ? hideAttachment(message)
            : message);
        // Preserve the exposure chosen by Pi. A codemode-only sample must not
        // become a direct function, even though the underlying tool is active.
        if (available?.sample) {
            const index = messages.findLastIndex(m => m.role === "system" && m.sections?.codemode !== undefined);
            const target = messages[index];
            if (target?.role === "system") {
                const sections = target.sections;
                const codemode = [sections?.codemode, available.sample].filter(Boolean).join("\n");
                messages[index] = { ...target, sections: { ...sections, codemode } };
                available.projected = model;
            }
        } else if (available?.attachment && messages[0]?.role === "system") {
            const head = messages[0];
            messages[0] = { ...head, toolsAdded: [...(head.toolsAdded ?? []), available.attachment] };
            available.projected = model;
        }
        return { ...context, messages };
    }

    // ctx.model can still be a virtual selection. Only the completed assistant
    // message identifies the physical model that actually issued these calls.
    pi.on("message_end", ({ message }) => {
        if (!request || message.role !== "assistant") return;
        const { api, provider, model: id } = message;
        const issued = request.projected;
        if (issued && (issued.api !== api || issued.provider !== provider || issued.id !== id)) {
            request.projected = undefined;
        }
        const calls = new Set(message.content.flatMap(block => block.type === "toolCall" ? [block.id] : []));
        reply = { model: { api, provider, id }, calls };
    });

    function modelForCall(toolCallId: string): HostedToolsModel | undefined {
        if (!reply) return;
        if (reply.calls.has(toolCallId)) return reply.model;
        // Pi assigns nested calls the parent id followed by one or more /n segments.
        for (const id of reply.calls) {
            if (toolCallId.startsWith(`${id}/`) && /^(?:\/\d+)+$/.test(toolCallId.slice(id.length))) return reply.model;
        }
    }

    pi.on("tool_call", event => {
        if (event.toolName !== attach) return;
        const model = modelForCall(event.parentToolCallId ?? event.toolCallId);
        if (!model || !canAttach() || !native(model)) {
            return { block: true, reason: `${attach} is not available for this model or tool selection.` };
        }
        // Returning nothing leaves every other Pi permission hook in effect.
    });

    pi.on("model_select", resetRequest);
    pi.on("agent_end", resetRequest);
    pi.on("session_shutdown", resetSession);
    return { projectContext, canAttach, modelForCall, bindSession, resetSession };
}

export type VideoTools = ReturnType<typeof installVideoTools>;
