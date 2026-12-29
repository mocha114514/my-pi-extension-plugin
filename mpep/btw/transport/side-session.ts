import {
    clampThinkingLevel, cleanupSessionResources, contentText, getSupportedThinkingLevels, isContextOverflow, normalizeContext,
    type Api, type AssistantMessage, type AssistantMessageEvent, type Message, type Model, type ProviderHeaders,
} from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager, type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { BtwRequest, BtwResult, BtwSnapshot, BtwThinking } from "../core/contracts.ts";

const instruction = [
    "This is a separate, temporary quick Q&A. Treat all preceding history as background only.",
    "Answer only the current question below. Never perform actions, run commands, use tools, or continue the main task.",
].join(" ");

interface Binding {
    readonly base: SessionManager;
    readonly registry: ModelRegistry;
    readonly model: Model<Api>;
    readonly thinking?: BtwThinking;
    readonly oauth: boolean;
    readonly isCurrent: () => boolean;
    readonly revoked: AbortSignal;
}

/** Tool declarations are cumulative in Pi, including those on later system messages.
 * Preserve the supplied prompt and section edits, not the historical tool set. */
function backgroundMessage(message: Message): Message {
    if (message.role === "assistant") {
        // Opaque reasoning signatures can be deserialized as native input items.
        // Historical calls and their results remain data, never declarations.
        return { ...message, content: message.content.filter(block => block.type !== "thinking") };
    }
    if (message.role !== "system") return message;
    const { role, content, sections, timestamp } = message;
    return { role, content, sections, timestamp };
}

function previousAnswer(model: Model<Api>, text: string): AssistantMessage {
    return {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [{ type: "text", text }], timestamp: Date.now(), stopReason: "stop",
        usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    };
}

/** The controller owns committed exchanges. Project each attempt from the same
 * private base so cancelled turns, partial answers and past notices never accumulate.
 * Pi may hand the provider references to entries, hence the request-local copy. */
function contextFor({ base, model }: Binding, { history, question }: BtwRequest) {
    const session = SessionManager.inMemory(
        base.getCwd(), { id: base.getSessionId() }, structuredClone(base.getEntries()),
    );
    for (const exchange of history) {
        session.appendMessage({ role: "user", content: exchange.question, timestamp: Date.now() });
        session.appendMessage(previousAnswer(model, exchange.answer));
    }
    session.appendMessage({
        role: "user", timestamp: Date.now(),
        content: [{ type: "text", text: instruction }, { type: "text", text: question }],
    });
    return normalizeContext({ messages: convertToLlm(session.buildSessionContext().messages), tools: [] });
}

/** Do not let configured headers replace the private session or redirect the request. */
function hasSessionOrRoutingHeaders(headers?: ProviderHeaders): boolean {
    return Object.keys(headers ?? {}).some(name =>
        /^(?:host|cookie|x-client-request-id|(?:x-)?(?:session|conversation|thread)[-_]id)$/i.test(name),
    );
}

/** Catalog refreshes can rebuild provider objects, and the user can select a
 * different main model. Resolve only the pinned physical route, never a router
 * or a provider supplied by executable extension code. */
function route(binding: Binding) {
    const { registry, model, isCurrent, revoked } = binding;
    if (revoked.aborted || !isCurrent() || registry.getRegisteredNativeProvider(model.provider) ||
        registry.getRegisteredProviderConfig(model.provider)) return;
    const current = registry.find(model.provider, model.id);
    if (!current || current.provider !== model.provider || current.id !== model.id ||
        current.api !== model.api || current.baseUrl !== model.baseUrl ||
        !registry.hasConfiguredAuth(current) || registry.isUsingOAuth(current) !== binding.oauth ||
        hasSessionOrRoutingHeaders(current.headers)) return;
    const provider = registry.getProvider(model.provider);
    if (provider?.id === model.provider) return { current, provider };
}

type TerminalEvent = Extract<AssistantMessageEvent, { type: "done" | "error" }>;

function resultOf(event: TerminalEvent, contextWindow: number, oversized: boolean): BtwResult {
    const message = event.type === "done" ? event.message : event.error;
    if (event.reason === "aborted" || message.stopReason === "aborted") return { kind: "cancelled" };
    if (oversized || isContextOverflow(message, contextWindow)) return { kind: "too-long" };
    if (event.reason !== "stop" || message.stopReason !== "stop" ||
        message.content.some(block => block.type === "toolCall")) {
        return { kind: "failed" };
    }
    const text = contentText(message.content, "");
    return text.trim() ? { kind: "done", text } : { kind: "failed" };
}

async function send(binding: Binding, request: BtwRequest, signal: AbortSignal): Promise<BtwResult> {
    const selected = route(binding);
    if (!selected || signal.aborted) return { kind: "failed" };
    const { registry, model, base } = binding;
    const { provider } = selected;

    // Resolve once per explicit send. Provider.streamSimple takes resolved auth;
    // registry.streamSimple would resolve it again and run main request overlays.
    // There is no per-call auth signal. Detach from a stalled resolution on
    // abort instead of keeping the conversation and its UI callbacks alive.
    const cancelled = Promise.withResolvers<void>();
    const stopAuth = () => cancelled.resolve();
    signal.addEventListener("abort", stopAuth, { once: true });
    const auth = await Promise.race([registry.getApiKeyAndHeaders(selected.current), cancelled.promise]);
    signal.removeEventListener("abort", stopAuth);
    if (!auth || signal.aborted) return { kind: "cancelled" };
    if (!auth.ok || (auth.baseUrl !== undefined && auth.baseUrl !== model.baseUrl) ||
        hasSessionOrRoutingHeaders(auth.headers) || route(binding)?.provider !== provider) {
        return { kind: "failed" };
    }
    // A configured route may have lost its credentials since the last catalog
    // refresh. Do not ask an adapter to fall back to ambient authentication.
    if (!auth.apiKey && !Object.values(auth.headers ?? {}).some(value => value?.trim())) {
        return { kind: "failed" };
    }

    const context = contextFor(binding, request);
    const physical = structuredClone({ ...model, headers: selected.current.headers });
    const level = request.thinkingLevel ?? binding.thinking?.level;
    let oversized = false;
    const stream = provider.streamSimple(physical, context, {
        apiKey: auth.apiKey, headers: auth.headers, env: auth.env,
        signal, sessionId: base.getSessionId(), disableContinuation: true,
        reasoning: level === "off" ? undefined : level,
        toolChoice: "none", maxRetries: 0, transport: "sse",
        onResponse(response) { oversized = response.status === 413; },
        // Keep Pi's serializer and transport. Refuse redirects and recheck the
        // route after lazy SDK loading, immediately before network dispatch.
        fetch(input, init) {
            signal.throwIfAborted();
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.origin !== new URL(model.baseUrl).origin || route(binding)?.provider !== provider) {
                throw new Error("Side session route is no longer available");
            }
            return globalThis.fetch(input, { ...init, redirect: "error" });
        },
    });

    // Unblock our private Pi event queue even if a sender ignores cancellation.
    // The request controller is also aborted in finally on every early return.
    signal.throwIfAborted();
    signal.addEventListener("abort", () => stream.end(), { once: true });

    // No agent loop or tool executor. A tool event terminates this one stream,
    // even if a provider subsequently claims a normal stop with visible text.
    for await (const event of stream) {
        signal.throwIfAborted();
        if (event.type.startsWith("toolcall_")) return { kind: "failed" };
        if (event.type === "text_delta" && event.delta) {
            // A model selector refresh can rebuild a provider without changing
            // the route. Only re-scan its catalog on replacement, not per token.
            if (!binding.isCurrent() || !registry.hasConfiguredAuth(model) ||
                registry.isUsingOAuth(model) !== binding.oauth ||
                (registry.getProvider(model.provider) !== provider && !route(binding))) return { kind: "failed" };
            request.onDelta(event.delta);
        }
        if (event.type === "done" || event.type === "error") {
            if (!route(binding)) return { kind: "failed" };
            return resultOf(event, model.contextWindow, oversized);
        }
    }
    return { kind: "failed" };
}

class SideSession implements BtwSnapshot {
    #binding?: Binding;
    #pending?: AbortController;

    constructor(binding: Binding) {
        this.#binding = binding;
        binding.revoked.addEventListener("abort", this.release, { once: true });
    }

    get thinking(): BtwThinking | undefined { return this.#binding?.thinking; }

    async respond(request: BtwRequest): Promise<BtwResult> {
        const binding = this.#binding;
        if (!binding || request.signal.aborted) return { kind: "cancelled" };
        if (this.#pending || !request.question.trim()) return { kind: "failed" };

        const pending = this.#pending = new AbortController();
        const signal = AbortSignal.any([pending.signal, request.signal]);
        // Escape can be followed immediately by another Send, before the
        // cancelled promise unwinds. Never clear or abort that new request.
        const stop = () => {
            if (this.#pending === pending) this.#pending = undefined;
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
            const result = await send(binding, request, signal);
            return signal.aborted ? { kind: "cancelled" } : result;
        } catch {
            return { kind: signal.aborted ? "cancelled" : "failed" };
        } finally {
            signal.removeEventListener("abort", stop);
            if (this.#pending === pending) this.#pending = undefined;
            pending.abort();
        }
    }

    release = (): void => {
        const binding = this.#binding;
        if (!binding) return;
        this.#binding = undefined;
        binding.revoked.removeEventListener("abort", this.release);
        this.#pending?.abort();
        try { cleanupSessionResources(binding.base.getSessionId()); } catch { /* Best-effort SDK cleanup. */ }
    };
}

/** Capture the background, model and its effective thinking level. No branch
 * reads, agent startup, request observation or credential resolution here. */
export function createSideSession(
    ctx: ExtensionContext,
    background: readonly Message[],
    isCurrent: () => boolean,
    revoked: AbortSignal,
): BtwSnapshot | undefined {
    try {
        if (!background.length || revoked.aborted || !isCurrent()) return;
        const { model, modelRegistry: registry } = ctx;
        if (!model?.baseUrl || model.api === "pi-virtual" || hasSessionOrRoutingHeaders(model.headers)) return;

        // Pi merges sampling overrides last, even over tool choice, model and
        // input. Never replay those arbitrary request fields or retain secrets.
        const pinned = structuredClone({
            ...model, headers: undefined, samplingParams: undefined, samplingParamsByThinkingLevel: undefined,
        });
        // The context getter is live. Read it once alongside the model, never on follow-ups.
        const thinking = pinned.reasoning ? Object.freeze({
            level: clampThinkingLevel(pinned, ctx.thinkingLevel ?? "off"),
            levels: Object.freeze(getSupportedThinkingLevels(pinned)),
        }) : undefined;
        const base = SessionManager.inMemory(ctx.cwd);
        const binding = { base, registry, model: pinned, thinking, oauth: registry.isUsingOAuth(model), isCurrent, revoked };
        if (!route(binding)) return;
        for (const message of structuredClone(background.map(backgroundMessage))) base.appendMessage(message);
        if (!revoked.aborted) return new SideSession(binding);
    } catch {
        return undefined;
    }
}
