import { join } from "node:path";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { onResponsesSession } from "../shared/responses-owner.ts";
import { loadWsRules, type WsRules } from "./config.ts";
import { WsCooldown } from "./cooldown.ts";
import { createWsFetch } from "./fetch-adapter.ts";
import { installResponsesOverlay, type Installation } from "./provider-overlay.ts";
import { bindRetryRoutes } from "./retry-route.ts";
import { ResponsesWsPool } from "./ws-client.ts";

const RESPONSES_API = "openai-responses";

/** A model's private transport flag never changes its native API identity. */
export function shouldUseWs(model: Model<Api>, rules: WsRules): boolean {
    return model.api === RESPONSES_API && rules.enabled(model.provider, model.id);
}

export default function responsesWsExtension(pi: ExtensionAPI): void {
    if (!isPluginEnabled("responses-ws")) return onResponsesSession(pi);

    const retries = bindRetryRoutes(pi);
    let disposeSession: (() => void) | undefined;
    let reconcile: (() => void) | undefined;
    let sameSession: ((next: ExtensionContext) => boolean) | undefined;
    onResponsesSession(pi, async ctx => {
        // Pi 1.11 re-emits session_start when binding a UI. Keep both the pool
        // and layer revision: a request may still be awaiting header preparation.
        if (sameSession?.(ctx)) {
            reconcile?.();
            return;
        }
        disposeSession?.();
        const { sessionManager: manager, modelRegistry: registry } = ctx;
        const sessionId = manager.getSessionId();
        const file = manager.getSessionFile();
        const header = manager.getHeader();
        const pool = new ResponsesWsPool();
        const cooldown = new WsCooldown();
        const overlays = new Map<string, Extract<Installation, { status: "installed" }>>();
        const warnings = new Map<string, string>();
        let active = true;
        // SDK disposal may invalidate pi and ctx before invoking resource cleanup.
        // Detaching the instance dispatcher uses neither of those stale APIs.
        const dispose = () => {
            if (!active) return;
            active = false;
            retries.reset();
            sameSession = undefined;
            reconcile = undefined;
            for (const installation of overlays.values()) installation.dispose();
            overlays.clear();
            pool.dispose();
        };
        disposeSession = dispose;

        let rules: WsRules;
        try {
            // Only read transport flags; Pi still resolves endpoints, credentials and headers.
            rules = await loadWsRules(join(getAgentDir(), "models.json"));
        } catch (error) {
            if (!active) return;
            ctx.ui.notify(t("responsesWs.configFailed", {
                error: error instanceof Error ? error.message : "Invalid transport configuration",
            }), "error");
            return;
        }
        if (!active) return;
        const matches = (model: Model<Api>) => shouldUseWs(model, rules);
        // This predicate outlives the turn, but not the actual WS installation.
        // A UI rebind of the same live runner retains the existing installation.
        const current = () => active && sameSession?.(ctx) === true;
        const withTransport = <Options extends StreamOptions>(model: Model<Api>, options: Options | undefined) => {
            if (!active || options?.transport === "sse" || !matches(model)) return options;

            const hookAbort = new AbortController();
            const transportSignal = options?.signal
                ? AbortSignal.any([options.signal, hookAbort.signal])
                : hookAbort.signal;
            const onResponse = options?.onResponse;
            const run = options?.onPayload && !options.disableContinuation ? options.signal : undefined;
            const retry = run && options ? retries.prepare(
                manager, model, options, current, ctx.mode === "tui" || ctx.mode === "rpc" ? cooldown : undefined,
            ) : undefined;
            return {
                ...options,
                // Release an unread lease on hook failure without treating it as a caller abort.
                onResponse: onResponse && (async (...args: Parameters<typeof onResponse>) => {
                    try {
                        await onResponse(...args);
                    } catch (error) {
                        hookAbort.abort();
                        throw error;
                    }
                }),
                fetch: createWsFetch(pool, {
                    provider: model.provider,
                    // Prompt-cache policy does not govern transport reuse.
                    sessionId: options?.sessionId ?? sessionId,
                    env: options?.env,
                    signal: transportSignal,
                    timeoutMs: options?.timeoutMs,
                    websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
                }, options?.fetch, () => {
                    if (!header || !run || run !== ctx.signal) return;
                    return { registry, manager, header, model, signal: run, current };
                }, retry),
            } as Options;
        };

        // The registry is runner-local. Pi replaces the header on an in-place
        // reset (even with the same ID and no file), but not on tree navigation.
        // Reuse only a loaded session's rules. A real reload runs shutdown first.
        if (header) {
            sameSession = next => next.modelRegistry === registry &&
                next.sessionManager === manager && manager.getHeader() === header &&
                manager.getSessionId() === sessionId && manager.getSessionFile() === file;
        }
        reconcile = () => {
            for (const providerId of rules.providers) {
                const previous = overlays.get(providerId);
                if (previous?.isCurrent()) continue;
                previous?.dispose();
                overlays.delete(providerId);
                const report = (status: string, text: string, level: "warning" | "error") => {
                    if (warnings.get(providerId) === status) return;
                    warnings.set(providerId, status);
                    ctx.ui.notify(text, level);
                };
                try {
                    const result = installResponsesOverlay(registry, providerId, "ws", matches, withTransport);
                    if (result.status === "installed") {
                        warnings.delete(providerId);
                        overlays.set(providerId, result);
                    } else if (result.status === "conflict") {
                        report(result.status, t("responsesWs.conflict", { provider: providerId }), "warning");
                    } else {
                        report(result.status, t("responsesWs.noModel", { provider: providerId }), "warning");
                    }
                } catch {
                    report("failed", t("responsesWs.installFailed", { provider: providerId }), "error");
                }
            }
        };
        reconcile();
    }, () => disposeSession?.());

    // A login or a catalog refresh can make a previously missing route usable.
    pi.on("before_agent_start", () => reconcile?.());
    pi.on("session_shutdown", () => {
        disposeSession?.();
        disposeSession = undefined;
    });
}
