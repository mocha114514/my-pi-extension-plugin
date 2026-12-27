import { createHash } from "node:crypto";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CooldownAttempt, WsCooldown } from "./cooldown.ts";

interface Chain {
    key: string;
    wsRemaining: number;
}

interface Turn {
    signal: AbortSignal;
    attempt?: CooldownAttempt;
    incoming?: { edit: string; chain: Chain };
    parent?: string | null;
    chain?: Chain;
}

export interface RetryRoute {
    begin(request: Request, body: string | undefined): {
        sse: boolean;
        cooldown?: CooldownAttempt;
        interrupted(): void;
    } | undefined;
}

/** One live main turn per runner. A provider retry reuses its adapter; an Agent
 * retry has a new adapter and signal, and must prove continuity on the branch. */
export function bindRetryRoutes(pi: ExtensionAPI) {
    let active: Turn | undefined;
    let pending: { failed: string; chain: Chain } | undefined;

    function reset() {
        active?.attempt?.release();
        active = undefined;
        pending = undefined;
    }

    pi.on("before_agent_start", reset);
    pi.on("agent_settled", reset);
    pi.on("session_before_tree", reset);
    pi.on("session_before_compact", reset);
    pi.on("model_select", reset);

    pi.on("turn_start", (_, ctx) => {
        const previous = pending;
        reset();
        const signal = ctx.signal;
        if (!signal || signal.aborted) return;
        active = { signal };
        if (!previous) return;

        // Pi 1.11 appends this omission after scheduling a retry. Require the
        // exact adjacent edit, not merely an equal prompt or a new agent_start.
        const leaf = ctx.sessionManager.getLeafEntry();
        if (leaf?.type === "context_edit" && leaf.replacement === null &&
            leaf.targetId === previous.failed && leaf.parentId === previous.failed) {
            active.incoming = { edit: leaf.id, chain: previous.chain };
        }
    });

    // message_end precedes tool execution. A terminal frame alone is not
    // enough: parsing, cancellation or a later provider error can still fail.
    pi.on("message_end", ({ message }, ctx) => {
        const turn = active;
        if (!turn?.attempt || turn.signal.aborted || turn.signal !== ctx.signal) return;
        if (message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "toolUse") &&
            message.rawStopReason === "completed" && message.responseId) turn.attempt.confirm(message.responseId);
    });

    pi.on("turn_end", (event, ctx) => {
        const turn = active;
        reset();
        if (!turn?.chain || turn.signal !== ctx.signal || turn.signal.aborted ||
            event.message.role !== "assistant" || event.message.stopReason !== "error" || event.toolResults.length) return;
        const leaf = ctx.sessionManager.getLeafEntry();
        if (leaf?.type === "message" && leaf.id === event.messageEntryId && leaf.parentId === turn.parent) {
            pending = { failed: leaf.id, chain: turn.chain };
        }
    });

    function prepare(
        manager: ExtensionContext["sessionManager"],
        model: Model<Api>,
        options: StreamOptions,
        current: () => boolean,
        cooldown?: WsCooldown,
    ): RetryRoute | undefined {
        const turn = active;
        if (!turn || turn.signal !== options.signal || turn.signal.aborted || !current()) return;
        if (options.sessionId !== manager.getSessionId() || turn.parent !== undefined) return;
        const parent = manager.getLeafId();
        turn.parent = parent;
        const providerRetries = options.maxRetries ?? 0;

        return {
            begin(request, body) {
                if (turn !== active || turn.signal.aborted || !current()) return;
                // Consume the carried state once. A failed preparation or a different
                // WS failure must not carry a previous interruption into another turn.
                const prior = turn.incoming?.edit === parent ? turn.incoming.chain : turn.chain;
                turn.attempt?.release();
                turn.attempt = undefined;
                turn.incoming = undefined;
                turn.chain = undefined;
                if (!body || manager.getLeafId() !== parent) return;

                // Hash only on a matching failure or subsequent attempt. Never
                // keep the POST, URL, or credentials in cross-attempt state.
                const identity = () => createHash("sha256")
                    .update(JSON.stringify([model.provider, model.id, request.url, [...request.headers]]))
                    .update(body)
                    .digest("hex");
                const chain = prior && prior.key === identity() ? prior : undefined;
                const switched = chain?.wsRemaining === 0;
                if (switched) turn.chain = chain;
                let attempt: CooldownAttempt | undefined;
                try {
                    attempt = cooldown?.begin(model.provider, model.id, request.url, switched);
                } catch { /* Missing cooldown evidence must not turn a WS create into a fallback. */ }
                turn.attempt = attempt;
                return {
                    sse: switched || !!attempt?.sse,
                    cooldown: attempt,
                    interrupted() {
                        if (turn !== active || turn.signal.aborted || !current()) return;
                        if (attempt?.probe) {
                            attempt.unavailable();
                            turn.chain = { key: identity(), wsRemaining: 0 };
                            return;
                        }
                        if (chain) {
                            turn.chain = { key: chain.key, wsRemaining: chain.wsRemaining - 1 };
                            return;
                        }
                        // Each Agent attempt gets its own provider budget. Split
                        // opportunities, never schedule a request or change Pi's policy.
                        const agent = SettingsManager.inMemory({ retry: pi.getSettings().retry }).getRetrySettings();
                        const total = (1 + (agent.enabled ? agent.maxRetries : 0)) * (1 + providerRetries);
                        if (Number.isSafeInteger(total) && total > 1) {
                            turn.chain = { key: identity(), wsRemaining: Math.ceil(total / 2) - 1 };
                        }
                    },
                };
            },
        };
    }

    return { prepare, reset };
}
