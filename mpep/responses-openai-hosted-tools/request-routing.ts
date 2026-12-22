import type { Model, StreamOptions } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { installResponsesOverlay } from "../responses-ws/provider-overlay.ts";
import type { HostedToolsRules } from "./config.ts";
import { hasHostedTools, injectHostedTools } from "./payload.ts";
import type { VideoTools } from "./video-tools.ts";

/** One bridge per extension instance, shared by all of its physical provider routes. */
export interface HostedVideoBridge {
    wrapOptions<T extends StreamOptions>(model: Model<string>, options: T): T;
    dispose(): void;
}

/** Decorate both stream paths using the physical model that Pi routed this request to. */
export function installHostedToolsRouting(
    registry: ModelRegistry,
    providerId: string,
    getRules: () => HostedToolsRules,
    videoTools: Pick<VideoTools, "projectContext">,
    video: Pick<HostedVideoBridge, "wrapOptions"> | undefined,
    onVideoUnavailable: () => void,
) {
    const matches = (model: Model<string>) => hasHostedTools(getRules().forModel(model));
    // Projection runs immediately after this layer transforms the options. Do not
    // infer bridge readiness from configuration or from a previous request.
    const bridged = new WeakSet<StreamOptions>();
    return installResponsesOverlay(registry, providerId, "search", matches,
        <Options extends StreamOptions>(model: Model<string>, options: Options | undefined) => {
            // Auxiliary calls lack the agent hook. Cache warming replays it, but marks
            // the request with disableContinuation; neither may consume queued media.
            if (!options?.onPayload || options.disableContinuation === true) return options;
            const flags = getRules().forModel(model);
            if (!hasHostedTools(flags)) return options;
            const onPayload = options.onPayload;

            const withTools = (includeVideo: boolean): Options => ({
                ...options,
                onPayload: async (...args: Parameters<typeof onPayload>) => {
                    const [payload, requestedModel] = args;
                    const replacement = await onPayload(...args);
                    const finalized = replacement === undefined ? payload : replacement;
                    // A hook can replace the payload or outlive its session. Check the
                    // physical identity and read the generation-bound rules again.
                    if (requestedModel?.api !== model.api || requestedModel.provider !== model.provider ||
                        requestedModel.id !== model.id) return finalized;
                    const current = getRules().forModel(requestedModel);
                    return injectHostedTools(finalized, includeVideo ? current : { ...current, video_read: false });
                },
            });

            // Local attachment permission is not a model capability. The bridge
            // must validate the registered video ID for each native operation.
            if (!flags.video_read) return withTools(false);
            if (!video) {
                onVideoUnavailable();
            } else {
                const hostedOptions = withTools(true);
                try {
                    const wrapped = video.wrapOptions(model, hostedOptions);
                    // The bridge returns its input unchanged for calls outside the
                    // active run/session. This is an intentional skip, not a failure.
                    if (wrapped !== hostedOptions) {
                        bridged.add(wrapped);
                        return wrapped;
                    }
                } catch {
                    // Never retry a failed callback or replay a request already sent.
                    onVideoUnavailable();
                }
            }
            // Never advertise a new client-executed tool without its handler.
            return flags.web_search || flags.image_generation ? withTools(false) : options;
        },
        (model, context, options) => videoTools.projectContext(
            model, context, options, !!options && bridged.has(options),
        ),
    );
}
