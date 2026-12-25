import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Unicast by runner, not by session ID or a potentially shared event bus.
// Neither the registry nor any UI, question or approval data is a payload.
export type AttentionKind = "question" | "withdraw" | "approval";
type Listener = (kind: AttentionKind, token: object) => void;
const SLOT = Symbol.for("mpep.human-attention.v1");
const shared = globalThis as typeof globalThis & { [SLOT]?: WeakMap<object, Listener> };
const listeners = shared[SLOT] ??= new WeakMap<object, Listener>();

export function listenForAttention(runner: object, listener: Listener): () => void {
	listeners.set(runner, listener);
	return () => {
		if (listeners.get(runner) === listener) listeners.delete(runner);
	};
}

export function reportAttention(ctx: ExtensionContext, kind: AttentionKind, token: object): void {
	try {
		if (kind !== "withdraw" && (ctx.mode !== "tui" || !ctx.hasUI)) return;
		listeners.get(ctx.modelRegistry)?.(kind, token);
	} catch {
		// A stale UI or a notification failure must never affect delivery or permission.
	}
}
