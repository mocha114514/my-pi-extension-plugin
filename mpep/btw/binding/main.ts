import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BtwCapture } from "../core/contracts.ts";
import { createSideSession } from "../transport/side-session.ts";
import { captureBranch } from "./branch.ts";

/** The host owns the panel. The binding supplies an on-demand reader and
 * revokes its entire generation on a committed branch or session change. */
export interface BtwCaptureTarget {
    bind(ctx: ExtensionContext, capture: BtwCapture): void;
    reset(): void;
    dispose(): void;
}

function safely(action: () => void) {
    try { action(); } catch { /* A stale UI must not interrupt Pi's lifecycle. */ }
}

/** A UI rebind is not a session change. No main turn or provider hooks are
 * needed: only the panel can request a new copy of the effective branch. */
export function bindBtwCapture(pi: ExtensionAPI, target: BtwCaptureTarget): () => void {
    let owner: ReturnType<typeof createOwner> | undefined;
    let runner: { ctx: ExtensionContext; id: string } | undefined;
    let retired = false;

    function createOwner(ctx: ExtensionContext) {
        const { sessionManager: manager, modelRegistry: registry } = ctx;
        const id = manager.getSessionId();
        const header = manager.getHeader();
        const file = manager.getSessionFile();
        const revoked = new AbortController();
        let trusted = ctx.isProjectTrusted();

        // A leaf changes on ordinary appends and compaction. Only session_tree
        // distinguishes committed navigation from those harmless changes.
        const same = (current: ExtensionContext) => current.sessionManager === manager &&
            current.modelRegistry === registry && manager.getSessionId() === id &&
            manager.getHeader() === header && manager.getSessionFile() === file;

        function isCurrent(): boolean {
            const current = runner?.ctx;
            if (revoked.signal.aborted || !current) return false;
            try {
                if (same(current)) {
                    if (current.isProjectTrusted()) {
                        trusted = true;
                        return true;
                    }
                    // No main request will re-arm this panel. Give it a fresh,
                    // dormant reader so trust recovery cannot revive old leases.
                    if (trusted) {
                        reset();
                        start(current);
                    }
                    return false;
                }
            } catch { /* The runner can be invalidated before SDK cleanup. */ }
            reset();
            return false;
        }

        const capture: BtwCapture = signal => {
            if (signal.aborted || !isCurrent()) return;
            try {
                const background = captureBranch(manager);
                if (!background.length || signal.aborted || !isCurrent() || !runner) return;
                return createSideSession(runner.ctx, background, isCurrent, revoked.signal);
            } catch {
                // An unavailable projection must not disturb an existing chat.
                return undefined;
            }
        };
        return { same, capture, revoked };
    }

    function release() {
        const previous = owner;
        owner = undefined;
        previous?.revoked.abort();
    }

    function reset() {
        release();
        safely(() => target.reset());
    }

    function start(ctx: ExtensionContext) {
        if (retired) return;
        try {
            runner = { ctx, id: ctx.sessionManager.getSessionId() };
            if (owner && (!owner.same(ctx) || !ctx.isProjectTrusted())) reset();
            owner ??= createOwner(ctx);
        } catch {
            reset();
        }
        const capture = owner?.capture ?? (() => undefined);
        safely(() => target.bind(ctx, capture));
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
    ];
    return dispose;
}
