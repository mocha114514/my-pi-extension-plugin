import {
    getCurrentTools, type Model, type StreamOptions, type SystemMessage, type Tool, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { HostedToolsModel, HostedToolsRules } from "./config.ts";

const generic = "read_video";
const attach = "attach_video";

// In codemode 'only', Pi lists direct tools as generated samples and then
// omits the corresponding function declarations. Touch only those exact blocks
// in the codemode section, never mentions in prompts, user text or tool results.
function sampleFor(name: string): RegExp {
    return new RegExp(
        "^### `" + name + "`\\n(?:(?!^### `)[\\s\\S])*?^codemode tool declaration:\\n```ts\\n" +
        "declare const tools: \\{ " + name + "\\([\\s\\S]*?^```$",
        "m",
    );
}
const samples = { [generic]: sampleFor(generic), [attach]: sampleFor(attach) };

/** Remove both sides of every historical delta, not just the adapter's top-level tools. */
function hide(message: SystemMessage, name: typeof generic | typeof attach): SystemMessage {
    const { toolsAdded, toolsRemoved, sections } = message;
    const code = sections?.codemode;
    const filtered = code?.includes(name) ? code.replace(samples[name], "") : code;
    const changes = toolsAdded?.some(tool => tool.name === name) || toolsRemoved?.some(tool => tool.name === name);
    if (!changes && filtered === code) return message;

    const copy = { ...message };
    if (changes) {
        const added = toolsAdded?.filter(tool => tool.name !== name);
        const removed = toolsRemoved?.filter(tool => tool.name !== name);
        if (added?.length) copy.toolsAdded = added;
        else delete copy.toolsAdded;
        if (removed?.length) copy.toolsRemoved = removed;
        else delete copy.toolsRemoved;
    }
    if (filtered !== code) copy.sections = { ...sections, codemode: filtered?.trim() ? filtered : null };
    return copy;
}

interface RequestTools {
    readActive: boolean;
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
        if (code !== undefined) return code?.match(samples[attach])?.[0];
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
    hasUnavailableRoute: (registry: ModelRegistry) => boolean = () => false,
) {
    let request: RequestTools | undefined;
    let reply: { model: HostedToolsModel; calls: Set<string> } | undefined;
    const reset = () => {
        request = undefined;
        reply = undefined;
    };
    const native = (model: HostedToolsModel) => getRules().forModel(model).video_read === true;
    const attachmentActive = () => request?.attachment !== undefined && pi.getActiveTools().includes(attach);
    const canAttach = () => !!request?.projected && attachmentActive();

    pi.on("context_with_system", ({ messages }, ctx) => {
        reset();
        // Replay Pi's deltas before intersecting them with the live loadout. A
        // historical tool may have been removed by a user or a child allowlist.
        const declared = getCurrentTools(messages);
        const active = declared.some(t => t.name === attach || t.name === generic) ? pi.getActiveTools() : [];
        const attachment = active.includes(attach) ? declared.find(t => t.name === attach) : undefined;
        // A foreign provider will never pass through our dispatcher. Hide the
        // generic declaration here as well as at dispatch for native models.
        // A virtual selection cannot identify a conflicting physical route.
        const selected = ctx.model;
        const suppressGeneric = selected && (native(selected) ||
            (selected.api === "pi-virtual" && hasUnavailableRoute(ctx.modelRegistry)));
        const readActive = !suppressGeneric && active.includes(generic) && declared.some(t => t.name === generic);
        request = { readActive, attachment, sample: attachment && currentSample(messages) };
        let changed = false;
        const projected = messages.map(message => {
            if (message.role !== "system") return message;
            const withoutAttach = hide(message, attach);
            const result = readActive ? withoutAttach : hide(withoutAttach, generic);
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
        if (request) request.projected = undefined;
        const available = bridgeReady && attachmentActive() ? request : undefined;
        const messages = context.messages.map(message => message.role === "system"
            ? hide(hide(message, generic), attach)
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
        const name = event.toolName;
        if (name !== generic && name !== attach) return;
        const model = modelForCall(event.parentToolCallId ?? event.toolCallId);
        const active = name === attach ? canAttach() : request?.readActive && pi.getActiveTools().includes(generic);
        if (!model || !active || native(model) !== (name === attach)) {
            return { block: true, reason: `${name} is not available for this model or tool selection.` };
        }
        // Returning nothing leaves every other Pi permission hook in effect.
    });

    pi.on("model_select", reset);
    pi.on("agent_end", reset);
    pi.on("session_shutdown", reset);
    return { projectContext, canAttach, modelForCall, reset };
}

export type VideoTools = ReturnType<typeof installVideoTools>;
