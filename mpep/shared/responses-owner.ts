import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerResponsesOwner } from "./request-overlay.ts";

/**
 * Both Responses extensions join the runner before reading any rules. Even a
 * disabled extension can identify a second session without installing a layer.
 */
export function onResponsesSession(
    pi: ExtensionAPI,
    start?: (ctx: ExtensionContext) => Promise<void>,
    onSdkDispose?: () => void,
): void {
    let owner: ReturnType<typeof registerResponsesOwner> | undefined;
    let detach: (() => void) | undefined;

    pi.on("session_start", (_event, ctx) => {
        detach?.();
        const manager = ctx.sessionManager;
        try {
            owner = registerResponsesOwner(ctx.modelRegistry);
        } catch {
            // An incompatible runtime is reported by the normal layer install.
            // It must not prevent rule loading or native media exclusions.
        }

        const unregister = registerSessionResourceCleanup(sessionId => {
            if (detach !== release) return;
            if (sessionId !== undefined) {
                // Pi 1.11 broadcasts the manager's current ID, not necessarily the
                // one at bind time. A live namesake still has a readable registry.
                if (sessionId !== manager.getSessionId()) return;
                try {
                    void ctx.modelRegistry;
                    return;
                } catch {
                    // The runner has been invalidated. No further ctx or pi calls.
                }
            }
            release();
            onSdkDispose?.();
        });
        function release() {
            unregister();
            owner?.dispose();
            owner = undefined;
            detach = undefined;
        }
        detach = release;
        return start?.(ctx);
    });

    // Low-level retries emit agent_start again, without before_agent_start.
    pi.on("agent_start", (_event, ctx) => owner?.bind(ctx.signal));
    pi.on("agent_end", (_event, ctx) => owner?.end(ctx.signal));
    pi.on("session_before_compact", event => owner?.bind(event.signal));
    pi.on("session_before_tree", event => owner?.bind(event.signal));
    pi.on("session_shutdown", () => detach?.());
}
