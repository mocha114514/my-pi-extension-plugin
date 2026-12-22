import { join } from "node:path";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { CitationCollector, type MpepWebSearchTextContent } from "./citations.ts";
import {
    emptyHostedToolsRules,
    loadHostedToolsRules,
    type HostedToolsModel,
    type HostedToolsRules,
} from "./config.ts";
import { ImageFeedback } from "./image-generation/feedback.ts";
import { ImageGenerationCollector, restoreImageGeneration } from "./image-generation/index.ts";
import { installHostedToolsRouting, type HostedVideoBridge } from "./request-routing.ts";
import { installVideoTools } from "./video-tools.ts";

export default async function responsesOpenAIHostedToolsExtension(pi: ExtensionAPI): Promise<void> {
    if (!isPluginEnabled("responses-openai-hosted-tools")) return;

    const inactiveRules = emptyHostedToolsRules();
    let rules: HostedToolsRules = inactiveRules;
    // Projection and local tool authorization must share the same request and reply.
    const videoTools = installVideoTools(pi, () => rules);
    let video: HostedVideoBridge | undefined;
    let videoWarningShown = false;
    let sessionId: string | undefined;
    let generation = 0;
    const collectors = new Map<string, CitationCollector>();
    const images = new ImageGenerationCollector();
    const imageFeedback = new ImageFeedback();
    type Installed = Extract<ReturnType<typeof installHostedToolsRouting>, { status: "installed" }>;
    const routing = new Map<string, Installed>();
    const warned = new Set<string>();
    let unregisterCleanup: (() => void) | undefined;

    const clearPendingResults = () => {
        for (const collector of collectors.values()) collector.clear();
        collectors.clear();
        images.clear();
    };

    const clearSessionResults = () => {
        clearPendingResults();
        imageFeedback.clear();
    };

    const reset = () => {
        unregisterCleanup?.();
        unregisterCleanup = undefined;
        generation++;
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

    pi.on("session_start", async (_event, ctx) => {
        reset();
        const startupGeneration = generation;
        const owner = ctx.sessionManager.getSessionId();
        // SDK disposal need not emit session_shutdown. Detach without calling
        // the now-stale extension API, including during an asynchronous load.
        unregisterCleanup = registerSessionResourceCleanup(id => {
            if (id !== undefined && id !== owner) return;
            reset();
            video?.dispose();
        });
        try {
            const loaded = await loadHostedToolsRules(join(getAgentDir(), "models.json"));
            // A newer startup or shutdown can supersede the asynchronous read.
            if (startupGeneration !== generation) return;
            rules = loaded;
            sessionId = ctx.sessionManager.getSessionId();
        } catch (error) {
            if (startupGeneration !== generation) return;
            ctx.ui.notify(t("responsesHostedTools.configFailed", {
                error: error instanceof Error ? error.message : "Invalid hosted tools configuration",
            }), "error");
        }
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

    // Replacing even one assistant message in `context` makes Pi fold all system
    // and tool updates into the head. Remove local image links and restore citations
    // on the full transcript, even after a model change or a configuration reload.
    pi.on("context_with_system", (event) => {
        let changed = false;
        const messages = event.messages.map((message) => {
            if (message.role !== "assistant") return message;
            const original = restoreImageGeneration(message);
            let restored = original !== message;
            const content = original.content.map((block) => {
                if (block.type !== "text") return block;
                const { mpepWebSearch, ...text } = block as MpepWebSearchTextContent;
                if (typeof mpepWebSearch?.sourceText !== "string") return block;
                restored = true;
                return { ...text, text: mpepWebSearch.sourceText };
            });
            if (!restored) return message;
            changed = true;
            // Keep textSignature paired with the original provider text. Only the request
            // transcript changes; displayed and persisted citations stay intact.
            return { ...original, content };
        });
        return changed ? { messages } : undefined;
    });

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
        if (flags.web_search) {
            const collector = collectors.get(collectorKey(message.provider, message.model));
            current = collector?.apply(current) ?? current;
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
    pi.on("turn_end", (event, ctx) => imageFeedback.finish(event, ctx));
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
        });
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
