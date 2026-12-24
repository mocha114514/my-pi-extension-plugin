import type { AnyModel, Model, Provider, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "./method-wrappers.ts";

export type RequestOptionsOverlay = <Options extends StreamOptions>(
    model: Model<string>, options: Options | undefined,
) => Options | undefined;

/** Project only the request copy, after physical routing and before adapter serialization. */
export type RequestContextOverlay = (
    model: Model<string>, context: TranscriptContext, options: StreamOptions | undefined,
) => TranscriptContext;

type Feature = "ws" | "search";
interface Layer {
    matches(model: Model<string>): boolean;
    transform: RequestOptionsOverlay;
    project?: RequestContextOverlay;
}

type Layers = Map<Feature, Layer>;
export type Installation =
    | { status: "installed"; isCurrent(): boolean; dispose(): void }
    | { status: "conflict" | "no-model" };

interface PreparedRequest {
    provider: Provider;
    model: AnyModel;
    options: StreamOptions;
}

/** Runs after all provider-specific layers, irrespective of plugin registration order.
 * Use the original options to identify the owner: an earlier layer may compose AbortSignals.
 */
export interface RequestOverlay {
    matches(model: Model<string>): boolean;
    apply<T extends StreamOptions>(
        model: Model<string>, context: TranscriptContext, options: T | undefined, original: T | undefined,
    ): { context: TranscriptContext; options: T | undefined };
}

interface Dispatch {
    runtime: object;
    overlays: Set<RequestOverlay>;
    providers: Map<string, Layers>;
    dispose(): void;
}

// Pi imports extensions independently. Share the dispatcher, not a
// provider snapshot. More than one registry facade can refer to the same runtime.
const key = Symbol.for("mpep.request-dispatch.v2");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<object, Dispatch> };
const dispatchers = shared[key] ??= new WeakMap();

function externallyOwned(registry: ModelRegistry, id: string): boolean {
    return !!(registry.getRegisteredNativeProvider(id) || registry.getRegisteredProviderConfig(id));
}

/**
 * Pi 1.11's registry exposes the *composed* provider, never its raw base.
 * Registering that object back into Pi captures the previous models.json, auth
 * and virtual routes. Instead decorate only the result of request preparation,
 * after physical routing and auth. The catalog, registration and refresh paths
 * keep their original objects, including default-model and API capabilities.
 *
 * This is the only version-specific seam: ModelRegistry.runtime and the instance
 * method ModelRuntime.prepareRequest (not the prototype). Fail the installation
 * rather than guessing another hook or falling back to native registration.
 */
function runtimeOf(registry: ModelRegistry): object {
    const runtime: unknown = Reflect.get(registry, "runtime");
    if (!runtime || typeof runtime !== "object" || typeof Reflect.get(runtime, "prepareRequest") !== "function") {
        throw new Error("Pi 1.11 request preparation is unavailable.");
    }
    return runtime;
}

function installDispatcher(runtime: object, registry: ModelRegistry): Dispatch {
    const providers = new Map<string, Layers>();
    const overlays = new Set<RequestOverlay>();
    const dispose = wrapMethod<object, [AnyModel, unknown?], Promise<PreparedRequest>>(
        runtime, "prepareRequest", async (next, ...args) => {
            const prepared = await next(...args);
            const { model, provider } = prepared;
            if (model.type && model.type !== "chat") return prepared;
            // WS and hosted tools are Responses-only, even if a provider serves multiple APIs.
            const layers = model.api === "openai-responses" ? providers.get(model.provider) : undefined;
            const matched = [...overlays].filter(overlay => overlay.matches(model));
            if ((!layers && !matched.length) || externallyOwned(registry, model.provider)) return prepared;
            // A selected model can outlive a catalog refresh. Never apply stale
            // transport or media permissions to an ID no longer on this API.
            if (provider !== registry.getProvider(model.provider) ||
                !provider.getModels().some(item => item.id === model.id && item.api === model.api)) return prepared;
            return { ...prepared, provider: forRequest(provider, layers, matched) };
        },
    );
    return { runtime, providers, overlays, dispose };
}

function forRequest(base: Provider, layers: Layers | undefined, overlays: RequestOverlay[]): Provider {
    function project<T extends StreamOptions>(model: Model<string>, context: TranscriptContext, options?: T) {
        const original = options;
        for (const layer of layers?.values() ?? []) {
            if (model.api !== "openai-responses" || !layer.matches(model)) continue;
            options = layer.transform(model, options);
            // A skipped video bridge must not project an executable attachment.
            if (layer.project) context = layer.project(model, context, options);
        }
        // The outer payload wrapper sees the native continuation, never the reverse.
        for (const overlay of overlays) {
            if (overlay.matches(model)) ({ context, options } = overlay.apply(model, context, options, original));
        }
        return { context, options };
    }

    return {
        ...base,
        id: base.id,
        name: base.name,
        baseUrl: base.baseUrl,
        headers: base.headers,
        auth: base.auth,
        chatApis: base.chatApis,
        imageApis: base.imageApis,
        classifierApis: base.classifierApis,
        getDefaultModelId: base.getDefaultModelId?.bind(base),
        getModels: base.getModels.bind(base),
        getAllModels: base.getAllModels?.bind(base),
        refreshModelsAuth: base.refreshModelsAuth,
        refreshModels: base.refreshModels?.bind(base),
        filterModels: base.filterModels?.bind(base),
        filterAllModels: base.filterAllModels?.bind(base),
        fetchDeferred: base.fetchDeferred?.bind(base),
        cancelDeferred: base.cancelDeferred?.bind(base),
        generateImages: base.generateImages?.bind(base),
        classify: base.classify?.bind(base),
        stream(model, context, options) {
            const request = project(model, context, options);
            return base.stream(model, request.context, request.options);
        },
        streamSimple(model, context, options) {
            const request = project(model, context, options);
            return base.streamSimple(model, request.context, request.options);
        },
    };
}

function getDispatch(registry: ModelRegistry): Dispatch {
    const runtime = runtimeOf(registry);
    let dispatch = dispatchers.get(runtime);
    if (!dispatch) {
        dispatch = installDispatcher(runtime, registry);
        dispatchers.set(runtime, dispatch);
    }
    return dispatch;
}

function release(dispatch: Dispatch): void {
    if (dispatch.providers.size || dispatch.overlays.size) return;
    dispatchers.delete(dispatch.runtime);
    dispatch.dispose();
}

/** Each extension owns its finalizer, even when several sessions share a runtime. */
export function installRequestOverlay(registry: ModelRegistry, overlay: RequestOverlay): () => void {
    const dispatch = getDispatch(registry);
    dispatch.overlays.add(overlay);
    return () => {
        if (dispatch.overlays.delete(overlay)) release(dispatch);
    };
}

export function installResponsesLayer(
    registry: ModelRegistry,
    providerId: string,
    feature: Feature,
    matches: Layer["matches"],
    transform: RequestOptionsOverlay,
    projectContext?: RequestContextOverlay,
): Installation {
    if (externallyOwned(registry, providerId)) return { status: "conflict" };
    if (!registry.getProvider(providerId)?.getModels().some(matches)) return { status: "no-model" };

    const dispatch = getDispatch(registry);
    const { providers } = dispatch;
    let layers = providers.get(providerId);
    if (!layers) providers.set(providerId, layers = new Map());
    if (layers.has(feature)) return { status: "conflict" };
    const layer = { matches, transform, project: projectContext };
    layers.set(feature, layer);
    return {
        status: "installed",
        isCurrent: () => layers.get(feature) === layer && !externallyOwned(registry, providerId),
        dispose() {
            if (layers.get(feature) !== layer) return;
            layers.delete(feature);
            if (layers.size) return;
            providers.delete(providerId);
            release(dispatch);
        },
    };
}
