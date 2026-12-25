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
        const id = ctx.sessionManager.getSessionId();
        try {
            owner = registerResponsesOwner(ctx.modelRegistry);
        } catch {
            // An incompatible runtime is reported by the normal layer install.
            // It must not prevent rule loading or native media exclusions.
        }

        const unregister = registerSessionResourceCleanup(sessionId => {
            if (sessionId !== undefined) {
                if (sessionId !== id) return;
                // Pi 1.11 invalidates the disposing runner *before* broadcasting
                // its string ID. This getter only asserts runner liveness and
                // returns the facade. A live namesake must ignore the broadcast.
                try {
                    void ctx.modelRegistry;
                    return;
                } catch {
                    // The runner has been invalidated. No further ctx or pi calls.
                }
            }
            detach?.();
            onSdkDispose?.();
        });
        detach = () => {
            unregister();
            owner?.dispose();
            owner = undefined;
            detach = undefined;
        };
        return start?.(ctx);
    });

    // Low-level retries emit agent_start again, without before_agent_start.
    pi.on("agent_start", (_event, ctx) => owner?.bind(ctx.signal));
    pi.on("agent_end", (_event, ctx) => owner?.end(ctx.signal));
    pi.on("session_before_compact", event => owner?.bind(event.signal));
    pi.on("session_before_tree", event => owner?.bind(event.signal));
    pi.on("session_shutdown", () => detach?.());
}
