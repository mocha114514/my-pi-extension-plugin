import { createModelRulesReader } from "../shared/model-flags.ts";

export interface HostedToolsModel {
    api: string;
    provider: string;
    id: string;
}

export interface HostedToolFlags {
    readonly web_search: boolean;
    readonly image_generation: boolean;
    readonly video_read: boolean;
}

export interface HostedToolsRules {
    readonly providers: ReadonlySet<string>;
    readonly videoProviders: ReadonlySet<string>;
    forModel(model: HostedToolsModel | undefined): HostedToolFlags;
}

const key = "openai-hosted-tools";
const disabled: HostedToolFlags = Object.freeze({
    web_search: false,
    image_generation: false,
    video_read: false,
});

const reader = createModelRulesReader<HostedToolsRules>("model hosted tool rules", (read) => {
    const search = read(key, "web_search");
    const images = read(key, "image_generation");
    const video = read(key, "video_read");
    const providers = new Set([...search.providers, ...images.providers, ...video.providers]);

    return Object.freeze({
        providers,
        videoProviders: video.providers,
        // Resolve the physical model, never a virtual route, display name, or ID prefix.
        forModel(model: HostedToolsModel | undefined): HostedToolFlags {
            if (model?.api !== "openai-responses") return disabled;
            const { provider, id } = model;
            return {
                web_search: search.enabled(provider, id),
                image_generation: images.enabled(provider, id),
                video_read: video.enabled(provider, id),
            };
        },
    });
});

export const loadHostedToolsRules = reader.load;
export const parseHostedToolsRules = reader.parse;
export const emptyHostedToolsRules = reader.empty;
