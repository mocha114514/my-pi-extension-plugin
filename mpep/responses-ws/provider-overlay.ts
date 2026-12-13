import type { Model, Provider, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";

export type ResponsesOptionsOverlay = <Options extends StreamOptions>(
    model: Model<string>, options: Options | undefined,
) => Options | undefined;

/** Project only the request copy, after physical routing and before adapter serialization. */
export type ResponsesContextOverlay = (
    model: Model<string>, context: TranscriptContext, options: StreamOptions | undefined,
) => TranscriptContext;

type Feature = "ws" | "search";
interface Overlay {
    provider: Provider;
    features: Map<Feature, ResponsesOptionsOverlay>;
    projections: Map<Feature, ResponsesContextOverlay>;
}

type Installation =
    | { status: "installed"; isCurrent(): boolean; dispose(): void }
    | { status: "conflict" | "no-model" };

// Pi can import this module separately for each extension. Only wrappers created by
// MPEP may share these slots, and each registry has independent registrations.
const key = Symbol.for("mpep.responses.provider-overlays.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<ModelRegistry, Map<string, Overlay>> };
const overlays = shared[key] ??= new WeakMap();

// Pi 1.10's getProvider() can include a fixed set of virtual models. A native
// provider must not retain those entries: Pi adds the currently registered
// routes back on top of it. Project each live read using Pi's virtual API tag.
function physicalCatalog<T extends { api: string }>(read: () => readonly T[]): () => readonly T[] {
    const isPhysical = (model: T) => model.api !== "pi-virtual";
    return () => {
        const models = read();
        return models.every(isPhysical) ? models : models.filter(isPhysical);
    };
}

function wrapProvider(base: Provider, features: Overlay["features"], projections: Overlay["projections"]): Provider {
    const contextFor: ResponsesContextOverlay = (model, context, options) => {
        for (const project of projections.values()) context = project(model, context, options);
        return context;
    };
    const optionsFor = <Options extends StreamOptions>(model: Model<string>, options: Options | undefined) => {
        for (const transform of features.values()) options = transform(model, options);
        return options;
    };
    return {
        ...base,
        id: base.id,
        name: base.name,
        baseUrl: base.baseUrl,
        headers: base.headers,
        auth: base.auth,
        refreshModelsAuth: base.refreshModelsAuth,
        getModels: physicalCatalog(base.getModels.bind(base)),
        getAllModels: base.getAllModels && physicalCatalog(base.getAllModels.bind(base)),
        refreshModels: base.refreshModels?.bind(base),
        filterModels: base.filterModels?.bind(base),
        filterAllModels: base.filterAllModels?.bind(base),
        fetchDeferred: base.fetchDeferred?.bind(base),
        cancelDeferred: base.cancelDeferred?.bind(base),
        generateImages: base.generateImages?.bind(base),
        classify: base.classify?.bind(base),
        stream: (model, context, options) =>
            base.stream(model, contextFor(model, context, options), optionsFor(model, options)),
        streamSimple: (model, context, options) =>
            base.streamSimple(model, contextFor(model, context, options), optionsFor(model, options)),
    };
}

/** Share a native provider wrapper without replacing or modifying external registrations. */
export function installResponsesOverlay(
    pi: ExtensionAPI,
    registry: ModelRegistry,
    providerId: string,
    feature: Feature,
    matches: (model: Model<string>) => boolean,
    transform: ResponsesOptionsOverlay,
    projectContext?: ResponsesContextOverlay,
): Installation {
    let entries = overlays.get(registry);
    if (!entries) overlays.set(registry, entries = new Map());
    let entry = entries.get(providerId);
    const native = registry.getRegisteredNativeProvider(providerId);
    if (entry && entry.provider !== native) {
        entries.delete(providerId);
        entry = undefined;
    }
    if (registry.getRegisteredProviderConfig(providerId) || (native && !entry) || entry?.features.has(feature)) {
        return { status: "conflict" };
    }
    const current = registry.getProvider(providerId);
    if (!current?.getModels().some(matches)) return { status: "no-model" };

    if (!entry) {
        const features: Overlay["features"] = new Map();
        const projections: Overlay["projections"] = new Map();
        const provider = wrapProvider(current, features, projections);
        try {
            pi.registerProvider(provider);
            if (registry.getRegisteredNativeProvider(providerId) !== provider) {
                throw new Error("Responses provider wrapper was not registered");
            }
        } catch (error) {
            if (registry.getRegisteredNativeProvider(providerId) === provider) pi.unregisterProvider(providerId);
            throw error;
        }
        entry = { provider, features, projections };
        entries.set(providerId, entry);
    }
    const { provider, features, projections } = entry;
    features.set(feature, transform);
    if (projectContext) projections.set(feature, projectContext);
    const isCurrent = () => registry.getRegisteredNativeProvider(providerId) === provider;
    return {
        status: "installed",
        isCurrent,
        dispose() {
            if (features.get(feature) !== transform) return;
            features.delete(feature);
            projections.delete(feature);
            if (features.size > 0) return;
            if (entries.get(providerId)?.provider === provider) entries.delete(providerId);
            if (isCurrent()) pi.unregisterProvider(providerId);
        },
    };
}
