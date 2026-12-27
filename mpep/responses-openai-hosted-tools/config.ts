import type { Provider } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { isReviewedModelCatalogVersion } from "../shared/model-catalog-compat.ts";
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
    readonly hasVideoModels: boolean;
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
        hasVideoModels: video.providers.size > 0,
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

// Pi's composed chat models omit extension fields. Read only the video flag
// from the config that Pi used to install this physical provider.
interface VideoEntry {
    [key]?: { video_read?: unknown };
}

interface LoadedProvider {
    models?: (VideoEntry & { id: string; type?: string })[];
    modelOverrides?: Record<string, VideoEntry>;
}

function videoDisabled(config: LoadedProvider, id: string): boolean {
    const override = config.modelOverrides?.[id]?.[key]?.video_read;
    if (override !== undefined) return override === false;

    // Absent flags, non-chat siblings and conflicting entries are not explicit denials.
    const entries = config.models?.filter(model => model.id === id && (model.type ?? "chat") === "chat");
    return !!entries?.length && entries.every(model => model[key]?.video_read === false);
}

interface CatalogRuntime {
    config: {
        getError(): string | undefined;
        getProvider(provider: string): LoadedProvider | undefined;
    };
    compositionErrors: ReadonlyMap<string, unknown>;
}

/** A selector refresh can revoke a strict opt-in, never grant or restore one. */
export function bindVideoRules(ctx: ExtensionContext, path: string, loaded: HostedToolsRules) {
    const unchanged = { rules: loaded, dispose: undefined };
    if (ctx.mode !== "tui" || !isReviewedModelCatalogVersion(VERSION) || !loaded.hasVideoModels) return unchanged;

    const runtime: unknown = Reflect.get(ctx.modelRegistry, "runtime");
    if (!runtime || typeof runtime !== "object" || Reflect.get(runtime, "modelsPath") !== path ||
        typeof Reflect.get(runtime, "recomposeProvider") !== "function" ||
        !(Reflect.get(runtime, "compositionErrors") instanceof Map)) return unchanged;
    const catalog = runtime as CatalogRuntime;
    if (typeof catalog.config?.getProvider !== "function" || typeof catalog.config.getError !== "function") return unchanged;

    // A scoped refresh replaces the entire config, but installs only the requested
    // providers. Ignore the pre-binding snapshot, which can also predate a /reload.
    const initial = new WeakSet([catalog.config]);
    const revoked = new Map<string, Set<string>>();
    const dispose = wrapMethod<object, [string], Provider | undefined>(runtime, "recomposeProvider", (next, provider) => {
        const physical = next(provider);
        const { config } = catalog;
        if (!physical || physical.id !== provider || !loaded.providers.has(provider) || initial.has(config) ||
            config.getError() || catalog.compositionErrors.has(provider)) return physical;

        const current = config.getProvider(provider);
        if (!current) return physical;
        const ids = revoked.get(provider) ?? new Set<string>();
        for (const model of physical.getModels()) {
            if (model.provider === provider && loaded.forModel(model).video_read && videoDisabled(current, model.id)) {
                ids.add(model.id);
            }
        }
        if (ids.size) revoked.set(provider, ids);
        return physical;
    });

    // The attachment tool, live read checkpoints and final serialization all
    // consult this same predicate. Leave search and image policy at their loaded values.
    const rules: HostedToolsRules = {
        ...loaded,
        forModel(model) {
            const flags = loaded.forModel(model);
            return model && flags.video_read && revoked.get(model.provider)?.has(model.id)
                ? { ...flags, video_read: false } : flags;
        },
    };
    return { rules, dispose };
}
