import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installRequestOverlay } from "../../shared/request-overlay.ts";
import type { BtwCapture } from "../core/contracts.ts";
import { createResponsesCapture } from "../transport/capture.ts";
import { observeMain } from "./observe.ts";

/** The caller owns the panel and its services. This binding alone subscribes
 * to Pi's lifecycle, revokes old captures and retires the request overlay. */
export interface BtwCaptureTarget {
    bind(ctx: ExtensionContext, capture: BtwCapture): void;
    reset(): void;
    dispose(): void;
}

function safely(action: () => void) {
    try { action(); } catch { /* Optional observation must not break a main turn or teardown. */ }
}

/** Call once from the enabled extension factory, after the context projectors.
 * Rebinding a UI is not a new extension factory. The returned disposer is also
 * suitable for an explicit disable; shutdown and SDK disposal invoke it too. */
export function bindBtwCapture(pi: ExtensionAPI, target: BtwCaptureTarget): () => void {
    type Observer = ReturnType<typeof observeMain>;
    let owner: ReturnType<typeof createOwner> | undefined;
    let runner: { ctx: ExtensionContext; id: string } | undefined;
    let retired = false;

    function createOwner(ctx: ExtensionContext) {
        const { sessionManager: manager, modelRegistry: registry } = ctx;
        const id = manager.getSessionId();
        const header = manager.getHeader();
        const file = manager.getSessionFile();
        const observer = observeMain(pi, ctx);
        // Branch authority outlives any individual agent run. In particular,
        // neither cancellation nor compaction cancels an already opened chat.
        const revoked = new AbortController();
        const same = (current: ExtensionContext) => current.sessionManager === manager &&
            current.modelRegistry === registry && manager.getSessionId() === id &&
            manager.getHeader() === header && manager.getSessionFile() === file;
        const trusted = () => {
            if (revoked.signal.aborted) return false;
            try {
                if (same(ctx) && ctx.isProjectTrusted()) return true;
            } catch { /* An invalidated runner cannot authorize a side request. */ }
            if (owner?.observer === observer) reset();
            return false;
        };
        const capture = createResponsesCapture({
            registry, revoked: revoked.signal, isProjectTrusted: trusted, open: observer.open,
        });
        const detach = installRequestOverlay(registry, observer.overlay);
        return {
            same, trusted, observer, capture,
            release() {
                observer.dispose();
                revoked.abort();
                safely(detach);
            },
        };
    }

    function release() {
        const previous = owner;
        owner = undefined;
        previous?.release();
    }

    function reset() {
        release();
        safely(() => target.reset());
    }

    function start(ctx: ExtensionContext) {
        if (retired) return;
        try {
            runner = { ctx, id: ctx.sessionManager.getSessionId() };
            if (owner && !owner.same(ctx)) reset();
            if (!ctx.isProjectTrusted()) {
                if (owner) reset();
            } else owner ??= createOwner(ctx);
        } catch {
            reset();
        }
        const capture = owner?.capture ?? (() => undefined);
        safely(() => target.bind(ctx, capture));
    }

    function observe(ctx: ExtensionContext, action: (observer: Observer) => void) {
        const current = owner;
        if (!current) return;
        try {
            if (current.same(ctx) && current.trusted()) action(current.observer);
        } catch {
            current.observer.invalidate();
        }
    }

    function dispose() {
        if (retired) return;
        retired = true;
        runner = undefined;
        release();
        for (const off of subscriptions) safely(off);
        safely(() => target.dispose());
    }

    const subscriptions = [
        // SDK-only disposal can follow a loss of trust or a failed install,
        // so this registration belongs to the runner, not the branch lease.
        registerSessionResourceCleanup(sessionId => {
            if (sessionId !== undefined) {
                if (!runner || sessionId !== runner.id) return;
                // Cleanup is broadcast by ID. A live namesake must ignore it.
                try { void runner.ctx.modelRegistry; return; } catch { /* stale */ }
            }
            dispose();
        }),
        pi.on("session_start", (_, ctx) => start(ctx)),
        pi.on("session_tree", (event, ctx) => {
            if (retired || event.newLeafId === event.oldLeafId) return;
            reset();
            start(ctx);
        }),
        pi.on("session_shutdown", dispose),
        pi.on("agent_start", (_, ctx) => observe(ctx, main => main.invalidate())),
        pi.on("turn_start", (_, ctx) => observe(ctx, main => main.invalidate())),
        pi.on("session_compact", (_, ctx) => observe(ctx, main => main.invalidate())),
        pi.on("context_with_system", (event, ctx) => {
            if (!owner) start(ctx);
            observe(ctx, main => main.begin(event.messages));
        }),
        pi.on("before_provider_request", (event, ctx) => observe(ctx, main => main.before(event.payload))),
        pi.on("message_update", (event, ctx) => observe(ctx, main => main.update(event))),
        pi.on("message_end", ({ message }, ctx) => {
            if (message.role === "assistant") observe(ctx, main => main.end(message));
        }),
        pi.on("turn_end", (event, ctx) => observe(ctx, main => main.finish(event))),
        pi.on("agent_end", (_, ctx) => observe(ctx, main => main.settle())),
    ];
    return dispose;
}
