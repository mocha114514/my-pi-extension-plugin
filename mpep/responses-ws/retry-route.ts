import { createHash } from "node:crypto";
import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai";
import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Chain {
    key: string;
    wsRemaining: number;
}

interface Turn {
    signal: AbortSignal;
    incoming?: { edit: string; chain: Chain };
    parent?: string | null;
    chain?: Chain;
}

export interface RetryRoute {
    begin(request: Request, body: string | undefined): {
        sse: boolean;
        interrupted(): void;
    } | undefined;
}

/** One live main turn per runner. A provider retry reuses its adapter; an Agent
 * retry has a new adapter and signal, and must prove continuity on the branch. */
export function bindRetryRoutes(pi: ExtensionAPI) {
    let active: Turn | undefined;
    let pending: { failed: string; chain: Chain } | undefined;

    function reset() {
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
                if (chain?.wsRemaining === 0) turn.chain = chain;
                return {
                    sse: chain?.wsRemaining === 0,
                    interrupted() {
                        if (turn !== active || turn.signal.aborted || !current()) return;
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
