import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    type ExtensionAPI,
    type ExtensionContext,
    type SessionEntry,
    type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { registerCitationSource } from "../shared/citation-source.ts";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { onResponsesSession } from "../shared/responses-owner.ts";
import { CitationCollector } from "./citations.ts";
import {
    bindVideoRules,
    emptyHostedToolsRules,
    loadHostedToolsRules,
    type HostedToolsModel,
    type HostedToolsRules,
} from "./config.ts";
import { ImageFeedback } from "./image-generation/feedback.ts";
import { ImageGenerationCollector } from "./image-generation/index.ts";
import { installDisplayProjection } from "./display-projection.ts";
import { installHostedToolsRouting, type HostedVideoBridge } from "./request-routing.ts";
import { installVideoTools } from "./video-tools.ts";

type CitationReceipt = (entry: SessionEntry, slot: number, metadata: object) => boolean;

// Pi copies message_end replacements onto the original assistant in place.
// Only newly repaired blocks can earn a receipt, and only at their real commit.
function stageCitations(before: AssistantMessage, after: AssistantMessage, signal: AbortSignal | undefined) {
    const { api, provider, model, responseId, timestamp, content } = after;
    if (!signal || !responseId || api !== "openai-responses" || after.stopReason !== "stop") return;
    const issued = content.flatMap((block, slot) => {
        if (block === before.content[slot] || block.type !== "text") return [];
        const metadata = Object.getOwnPropertyDescriptor(block, "mpepWebSearch")?.value;
        return metadata?.version === 2 ? [{ block, slot, metadata }] : [];
    });
    return (event: TurnEndEvent, ctx: ExtensionContext, receipts: WeakMap<object, CitationReceipt>) => {
        const message = event.message;
        if (ctx.signal !== signal || signal.aborted || event.outcome !== "completed" || event.toolResults.length ||
            message.role !== "assistant" || message.content !== content) return;
        const entry = ctx.sessionManager.getEntry(event.messageEntryId);
        if (entry?.type !== "message" || entry.message !== message) return;
        const { id, parentId } = entry;
        for (const item of issued) {
            if (content[item.slot] !== item.block) continue;
            receipts.set(item.block, (row, slot, metadata) => row === entry && row.id === id && row.parentId === parentId &&
                entry.message === message && message.content === content && slot === item.slot && metadata === item.metadata &&
                message.responseId === responseId && message.timestamp === timestamp && message.stopReason === "stop" &&
                message.api === api && message.provider === provider && message.model === model);
        }
    };
}

export default async function responsesOpenAIHostedToolsExtension(pi: ExtensionAPI): Promise<void> {
    if (!isPluginEnabled("responses-openai-hosted-tools")) {
        onResponsesSession(pi);
        // Disabling collection must not turn stored UI annotations into model input.
        installDisplayProjection(pi);
        return;
    }

    const inactiveRules = emptyHostedToolsRules();
    let rules: HostedToolsRules = inactiveRules;
    let unbindVideoRules: (() => void) | undefined;
    let video: HostedVideoBridge | undefined;
    let videoWarningShown = false;
    let sessionId: string | undefined;
    let generation = 0;
    let sameSession: ((next: ExtensionContext) => boolean) | undefined;
    const collectors = new Map<string, CitationCollector>();
    let receipts = new WeakMap<object, CitationReceipt>();
    let pendingCitation: ReturnType<typeof stageCitations>;
    let unbindCitations: (() => void) | undefined;
    const images = new ImageGenerationCollector();
    const imageFeedback = new ImageFeedback();
    type Installed = Extract<ReturnType<typeof installHostedToolsRouting>, { status: "installed" }>;
    const routing = new Map<string, Installed>();
    const warned = new Set<string>();
    const videoTools = installVideoTools(pi, () => rules);

    const clearPendingResults = () => {
        pendingCitation = undefined;
        for (const collector of collectors.values()) collector.clear();
        collectors.clear();
        images.clear();
    };

    const clearSessionResults = () => {
        clearPendingResults();
        receipts = new WeakMap();
        imageFeedback.clear();
    };

    const reset = () => {
        unbindCitations?.();
        unbindCitations = undefined;
        unbindVideoRules?.();
        unbindVideoRules = undefined;
        videoTools.resetSession();
        generation++;
        sameSession = undefined;
        rules = inactiveRules;
        sessionId = undefined;
        clearSessionResults();
        for (const installation of routing.values()) installation.dispose();
        routing.clear();
        warned.clear();
        videoWarningShown = false;
    };

    const syncSession = (ctx: ExtensionContext) => {
        const currentId = ctx.sessionManager.getSessionId();
        if (sessionId === currentId) return;
        clearSessionResults();
        sessionId = currentId;
    };

    const collectorKey = (provider: string, model: string) =>
        JSON.stringify([provider, model]);

    onResponsesSession(pi, async ctx => {
        // Pi 1.11 binds the new UI before repeating session_start. Context.ui is
        // a live getter; keep the active route, its request and unpublished results.
        if (sameSession?.(ctx)) return;
        reset();
        const startupGeneration = generation;
        const { sessionManager: manager, modelRegistry: registry } = ctx;
        const id = manager.getSessionId();
        const file = manager.getSessionFile();
        const header = manager.getHeader();
        const matches = (next: ExtensionContext) => next.modelRegistry === registry &&
            next.sessionManager === manager && manager.getHeader() === header &&
            manager.getSessionId() === id && manager.getSessionFile() === file;
        try {
            const path = join(getAgentDir(), "models.json");
            const loaded = await loadHostedToolsRules(path);
            // A newer startup or shutdown can supersede the asynchronous read.
            if (startupGeneration !== generation || !matches(ctx)) return;
            const binding = bindVideoRules(ctx, path, loaded);
            rules = binding.rules;
            unbindVideoRules = binding.dispose;
            sessionId = id;
        } catch (error) {
            if (startupGeneration !== generation) return;
            ctx.ui.notify(t("responsesHostedTools.configFailed", {
                error: error instanceof Error ? error.message : "Invalid hosted tools configuration",
            }), "error");
            return;
        }
        // Publish the loaded rules before routing. A missing route or bridge cannot
        // turn a configured native video model into a generic video fallback.
        videoTools.bindSession(registry);
        // An in-place reset can reuse both the ID and file. Only reuse a
        // successfully initialized binding with a concrete session header.
        if (header) {
            sameSession = matches;
            unbindCitations = registerCitationSource(registry, (owner, entry, slot, block, metadata) =>
                owner === manager && matches(ctx) && receipts.get(block)?.(entry, slot, metadata) === true);
        }
    }, () => {
        reset();
        video?.dispose();
    });

    pi.on("before_agent_start", (_event, ctx) => {
        // After other extensions register providers, but before Pi resolves a virtual route.
        const installedGeneration = generation;
        const onVideoUnavailable = () => {
            if (installedGeneration !== generation || videoWarningShown) return;
            videoWarningShown = true;
            ctx.ui.notify(t("responsesHostedTools.videoUnavailable"), "warning");
        };
        for (const providerId of rules.providers) {
            const previous = routing.get(providerId);
            if (previous?.isCurrent()) continue;
            previous?.dispose();
            routing.delete(providerId);
            try {
                const result = installHostedToolsRouting(
                    ctx.modelRegistry,
                    providerId,
                    () => generation === installedGeneration ? rules : inactiveRules,
                    videoTools,
                    video,
                    onVideoUnavailable,
                );
                if (result.status === "installed") routing.set(providerId, result);
                else if (result.status === "conflict" && !warned.has(providerId)) {
                    warned.add(providerId);
                    ctx.ui.notify(t("responsesHostedTools.conflict", { provider: providerId }), "warning");
                }
            } catch {
                ctx.ui.notify(t("responsesHostedTools.installFailed", { provider: providerId }), "error");
            }
        }
    });

    installDisplayProjection(pi);

    pi.on("provider_stream_event", (event, ctx) => {
        syncSession(ctx);
        if (!routing.get(event.provider)?.isCurrent()) return;
        const flags = rules.forModel({ api: event.api, provider: event.provider, id: event.model });

        // Both collectors observe the adapter's event without modifying it. Image-only
        // responses have no search events or text blocks to drive their publication.
        if (flags.image_generation) images.observe(event, ctx);
        if (!flags.web_search) return;
        const key = collectorKey(event.provider, event.model);
        let collector = collectors.get(key);
        if (!collector) {
            collector = new CitationCollector(t("responsesSearch.sources"));
            collectors.set(key, collector);
        }
        collector.observe(event.data);
    });

    pi.on("message_end", async (event, ctx) => {
        syncSession(ctx);
        const message = event.message;
        if (message.role === "user") imageFeedback.newInput(ctx.sessionManager);
        if (message.role !== "assistant") return;
        const flags = rules.forModel({ api: message.api, provider: message.provider, id: message.model });
        let current = message;
        pendingCitation = undefined;
        if (flags.web_search) {
            const collector = collectors.get(collectorKey(message.provider, message.model));
            current = collector?.apply(current) ?? current;
            if (current !== message && sameSession?.(ctx)) pendingCitation = stageCitations(message, current, ctx.signal);
        }
        if (flags.image_generation) {
            // Append successful images to the repaired message, including when some
            // writes failed. Never send a provider item or filesystem error to the UI.
            let failed: boolean;
            try {
                const result = await images.apply(current, ctx);
                if (result.savedPaths) imageFeedback.stage(current, result.savedPaths, ctx);
                current = result.message ?? current;
                failed = result.failed > 0;
            } catch {
                failed = true;
            }
            if (failed) ctx.ui.notify(t("responsesHostedTools.imageFailed"), "warning");
        }
        return current !== message ? { message: current } : undefined;
    });

    // Commit only after Pi has appended the assistant and all real tool results.
    pi.on("turn_end", (event, ctx) => {
        const confirm = pendingCitation;
        pendingCitation = undefined;
        if (confirm && sameSession?.(ctx)) confirm(event, ctx, receipts);
        return imageFeedback.finish(event, ctx);
    });
    pi.on("agent_end", (_event, ctx) => {
        clearPendingResults();
        imageFeedback.endRun(ctx);
    });
    pi.on("agent_settled", () => imageFeedback.clear());
    pi.on("session_tree", clearSessionResults);

    // Install after the rule loader so bridge session hooks see the new session's flags.
    // Register attach_video and its listeners once, not on each session_start.
    // Load only the factories here; the reader owns all on-demand media work.
    try {
        const [{ createVideoReadBridge }, { createMediaReader }] = await Promise.all([
            import("./video-read/index.ts"),
            import("../shared/media/index.ts"),
        ]);
        video = createVideoReadBridge(pi, {
            media: createMediaReader(getCacheDir()),
            enabled: (model: HostedToolsModel | undefined) => rules.forModel(model).video_read,
            videoTools,
        }, () => rules.hasVideoModels);
    } catch {
        // A video initialization failure must not block search or image generation.
        // Notify only on a real request for a model configured to use video.
    }

    pi.on("session_shutdown", (event) => {
        reset();
        // Session switches are cleaned up by the bridge itself. Only release the
        // instance on terminal teardown, never on new/resume/fork transitions.
        if (event.reason === "quit" || event.reason === "reload") return video?.dispose();
    });
}
