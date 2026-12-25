import type {
    AnyModel, Model, ModelsRequestTransforms, Provider, StreamOptions, TranscriptContext,
} from "@earendil-works/pi-ai";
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
    revision: number;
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

interface Owner {
    token: symbol;
    references: number;
}

interface Dispatch {
    runtime: object;
    owners: Map<ModelRegistry, Owner>;
    shared: boolean;
    // A null claim is retired or ambiguous. Never fall back to a different owner.
    claims: WeakMap<object, symbol | null>;
    overlays: Set<RequestOverlay>;
    providers: Map<string, Map<symbol, Layers>>;
    revision: number;
    dispose?: () => void;
}

// Pi imports extensions independently. Share the dispatcher, not a
// provider snapshot. More than one registry facade can refer to the same runtime.
const key = Symbol.for("mpep.request-dispatch.v3");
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

function claim(dispatch: Dispatch, key: object, token: symbol): void {
    const previous = dispatch.claims.get(key);
    dispatch.claims.set(key, previous === undefined || previous === token ? token : null);
}

/** Capture identity before Pi strips transformHeaders and any layer composes signals. */
function requestOwner(dispatch: Dispatch, request?: StreamOptions & ModelsRequestTransforms) {
    const signal = request?.signal;
    const hook = request?.transformHeaders;
    const initial = signal && dispatch.claims.get(signal);
    // Pi 1.11 creates a fresh header transform per SDK request. Cache warming
    // shallow-copies it but replaces the run signal. Learn only from a bound
    // main request, never from a session ID or the single-owner fallback.
    if (initial && hook && request.onPayload && !request.disableContinuation) claim(dispatch, hook, initial);

    return (original?: StreamOptions) => {
        if (signal && signal !== original?.signal) return;
        const current = original?.signal && dispatch.claims.get(original.signal);
        if (current === null) return;
        if (hook && original?.disableContinuation) {
            const replay = dispatch.claims.get(hook);
            if (replay === null || (current && replay && current !== replay)) return;
            if (replay) return replay;
        }
        if (current) return current;
        // Once shared, a late anonymous request must not inherit the survivor's rules.
        if (!dispatch.shared) return dispatch.owners.values().next().value?.token;
    };
}

function installDispatcher(dispatch: Dispatch): () => void {
    const { runtime, providers, overlays } = dispatch;
    return wrapMethod<object, [AnyModel, (StreamOptions & ModelsRequestTransforms)?], Promise<PreparedRequest>>(
        runtime, "prepareRequest", async (next, ...args) => {
            const ownerOf = requestOwner(dispatch, args[1]);
            const revision = dispatch.revision;
            const prepared = await next(...args);
            const { model, provider } = prepared;
            if (model.type && model.type !== "chat") return prepared;
            // WS and hosted tools are Responses-only, even if a provider serves multiple APIs.
            const routes = model.api === "openai-responses" ? providers.get(model.provider) : undefined;
            const matched = [...overlays].filter(overlay => overlay.matches(model));
            // Catalog ownership is runtime-wide. Do not retain the first runner's registry.
            const registry = dispatch.owners.keys().next().value;
            if ((!routes && !matched.length) || !registry || externallyOwned(registry, model.provider)) return prepared;
            // A selected model can outlive a catalog refresh. Never apply stale
            // transport or media permissions to an ID no longer on this API.
            if (provider !== registry.getProvider(model.provider) ||
                !provider.getModels().some(item => item.id === model.id && item.api === model.api)) return prepared;
            const layersFor = (original?: StreamOptions) => {
                const owner = ownerOf(original);
                return owner && routes?.get(owner);
            };
            return { ...prepared, provider: forRequest(provider, layersFor, revision, matched) };
        },
    );
}

function forRequest(
    base: Provider,
    layersFor: (original?: StreamOptions) => Layers | undefined,
    revision: number,
    overlays: RequestOverlay[],
): Provider {
    function project<T extends StreamOptions>(model: Model<string>, context: TranscriptContext, options?: T) {
        const original = options;
        // Look up live layers once. A provider prepared before teardown may
        // neither call a removed layer nor pick up its replacement.
        for (const layer of layersFor(original)?.values() ?? []) {
            if (layer.revision > revision) continue;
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

// One registry facade per Pi runner, shared by that runner's extensions. An
// inactive feature still counts as an owner but must not patch prepareRequest.
function retain(registry: ModelRegistry, install: boolean) {
    const runtime = runtimeOf(registry);
    let dispatch = dispatchers.get(runtime);
    if (!dispatch) {
        dispatch = {
            runtime, owners: new Map(), shared: false, claims: new WeakMap(),
            providers: new Map(), overlays: new Set(), revision: 0,
        };
        dispatchers.set(runtime, dispatch);
    }
    if (install) dispatch.dispose ??= installDispatcher(dispatch);
    let owner = dispatch.owners.get(registry);
    if (!owner) {
        owner = { token: Symbol(), references: 0 };
        dispatch.owners.set(registry, owner);
        if (dispatch.owners.size > 1) dispatch.shared = true;
    }
    owner.references++;
    return { dispatch, owner };
}

function release(dispatch: Dispatch, registry: ModelRegistry, owner: Owner): void {
    if (--owner.references === 0) dispatch.owners.delete(registry);
    if (dispatch.providers.size || dispatch.overlays.size) return;
    dispatch.dispose?.();
    dispatch.dispose = undefined;
    // Keep weak identity history for this runtime, not references to retired sessions.
}

/** Bind Pi lifecycle evidence independently of asynchronous rule loading. */
export function registerResponsesOwner(registry: ModelRegistry) {
    const { dispatch, owner } = retain(registry, false);
    let live = true;
    return {
        bind(signal: AbortSignal | undefined) {
            if (live && signal) claim(dispatch, signal, owner.token);
        },
        end(signal: AbortSignal | undefined) {
            if (live && signal && dispatch.claims.get(signal) === owner.token) dispatch.claims.set(signal, null);
        },
        dispose() {
            if (!live) return;
            live = false;
            release(dispatch, registry, owner);
        },
    };
}

/** Each extension owns its finalizer, even when several sessions share a runtime. */
export function installRequestOverlay(registry: ModelRegistry, overlay: RequestOverlay): () => void {
    const { dispatch, owner } = retain(registry, true);
    dispatch.overlays.add(overlay);
    let live = true;
    return () => {
        if (!live) return;
        live = false;
        dispatch.overlays.delete(overlay);
        release(dispatch, registry, owner);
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

    const { dispatch, owner } = retain(registry, true);
    let routes = dispatch.providers.get(providerId);
    if (!routes) dispatch.providers.set(providerId, routes = new Map());
    let layers = routes.get(owner.token);
    if (!layers) routes.set(owner.token, layers = new Map());
    if (layers.has(feature)) {
        release(dispatch, registry, owner);
        return { status: "conflict" };
    }
    const layer = { revision: ++dispatch.revision, matches, transform, project: projectContext };
    layers.set(feature, layer);
    return {
        status: "installed",
        isCurrent: () => layers.get(feature) === layer && !externallyOwned(registry, providerId),
        dispose() {
            if (layers.get(feature) !== layer) return;
            layers.delete(feature);
            if (!layers.size) routes.delete(owner.token);
            if (!routes.size) dispatch.providers.delete(providerId);
            release(dispatch, registry, owner);
        },
    };
}
