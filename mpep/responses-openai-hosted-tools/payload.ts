import type { HostedToolFlags } from "./config.ts";

export function hasHostedTools(flags: HostedToolFlags): boolean {
    return flags.web_search || flags.image_generation || flags.video_read;
}

/**
 * These are versions of the same hosted tool, not extra search capabilities.
 * Preserve an existing declaration and all of its controls, including previews.
 */
const webSearchType = /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/;

/** Append only missing declarations; existing tools and their options belong to the caller. */
export function injectHostedTools(payload: unknown, flags: HostedToolFlags): unknown {
    if (!hasHostedTools(flags) || !isRecord(payload)) return payload;
    const tools = payload.tools;
    // Do not repair malformed or unrecognized payloads by discarding fields.
    // Pi/the provider retains responsibility for reporting their own errors.
    if (tools !== undefined && !Array.isArray(tools)) return payload;

    const types = new Set<string>();
    for (const tool of tools ?? []) {
        if (!isRecord(tool) || typeof tool.type !== "string") continue;
        types.add(webSearchType.test(tool.type) ? "web_search" : tool.type);
    }

    const additions = [];
    if (flags.web_search && !types.has("web_search")) {
        additions.push({ type: "web_search" });
    }
    if (flags.image_generation && !types.has("image_generation")) {
        additions.push({ type: "image_generation" });
    }
    if (flags.video_read && !types.has("video_read")) {
        additions.push({ type: "video_read", execution: "client" });
    }
    if (additions.length === 0) return payload;
    return { ...payload, tools: [...(tools ?? []), ...additions] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
