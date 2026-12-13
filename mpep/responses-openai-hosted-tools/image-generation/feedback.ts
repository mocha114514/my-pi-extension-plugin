import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "@earendil-works/pi-coding-agent";

type Owner = Pick<ExtensionContext["sessionManager"], "getSessionId" | "getSessionFile">;
interface Context {
    sessionManager: Owner;
    signal: AbortSignal | undefined;
}

interface Chain {
    id: string;
    file: string | undefined;
    reportedPaths: Set<string>;
    requestedContinuation: boolean;
    pending: Map<AbortSignal | undefined, { key: string; paths: readonly string[] }>;
}

function responseKey(message: AssistantMessage): string {
    // Pi can replace the assistant object during message_end. Its physical route,
    // response ID and timestamp survive replacement; object identity need not.
    return JSON.stringify([message.api, message.provider, message.model, message.responseId, message.timestamp]);
}

/** A receipt is a live write acknowledgement, not a property of replayed assistant messages. */
export class ImageFeedback {
    private chains = new WeakMap<Owner, Chain>();

    private current(owner: Owner): Chain | undefined {
        const chain = this.chains.get(owner);
        if (!chain) return;
        if (chain.id === owner.getSessionId() && chain.file === owner.getSessionFile()) return chain;
        this.chains.delete(owner);
    }

    stage(message: AssistantMessage, paths: readonly string[], { sessionManager: owner, signal }: Context): void {
        if (!paths.length || !message.responseId || signal?.aborted) return;
        let chain = this.current(owner);
        if (!chain) {
            chain = {
                id: owner.getSessionId(),
                file: owner.getSessionFile(),
                reportedPaths: new Set(),
                requestedContinuation: false,
                pending: new Map(),
            };
            this.chains.set(owner, chain);
        }
        // Pi finishes one assistant turn at a time per run. Tool results may
        // intervene before its boundary, but cannot start another assistant turn.
        // A replay must not displace a newer batch waiting for its boundary.
        if (paths.some(path => !chain.reportedPaths.has(path))) {
            chain.pending.set(signal, { key: responseKey(message), paths });
        }
    }

    finish(event: TurnEndEvent, { sessionManager: owner, signal }: Context): TurnEndEventResult | undefined {
        const chain = this.current(owner);
        const batch = chain?.pending.get(signal);
        if (!chain || !batch) return;
        // A late duplicate of a previous boundary must not consume a new batch.
        const { message } = event;
        if (message.role !== "assistant" || responseKey(message) !== batch.key) return;
        chain.pending.delete(signal);
        if (signal?.aborted || event.outcome !== "completed" ||
            (message.stopReason !== "stop" && message.stopReason !== "toolUse")) return;

        // Each successful write owns a unique path. A fresh response ID alone
        // neither proves a new write nor grants a new continuation budget.
        const paths = [...new Set(batch.paths)].filter(path => !chain.reportedPaths.has(path));
        if (!paths.length) return;
        for (const path of paths) chain.reportedPaths.add(path);

        const requestContinuation = !chain.requestedContinuation;
        chain.requestedContinuation = true;
        return {
            entries: [
                ...event.entries,
                {
                    type: "custom_message",
                    customType: "mpep-image-generation-result",
                    display: false,
                    content: ["Image generation succeeded. Saved locally:", ...paths].join("\n"),
                },
            ],
            // Pi coalesces the first request with any natural next turn. Later
            // receipts must leave other extensions' continuation decisions intact.
            ...(requestContinuation ? { continue: true } : {}),
        };
    }

    /** agent_end may precede an automatic retry; only discard the finished run's pending writes. */
    endRun({ sessionManager, signal }: Context): void {
        this.current(sessionManager)?.pending.delete(signal);
    }

    /** A delivered user input (including a queued one) starts a new chain, not a new response ID. */
    newInput(owner: Owner): void {
        this.chains.delete(owner);
    }

    clear(): void {
        this.chains = new WeakMap();
    }
}
