import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Pi 1.11 emits session_compact for normal compactions, but a boundary draft
 * only advances the branch. Observe committed entries, never preview IDs. Each
 * consumer has its own cursor; a reload or tree switch is a baseline, not a new
 * compaction. Between requests only walk the suffix added since the last check.
 */
export class CompactionCursor {
	private leaf: string | null = null;

	bind(ctx: ExtensionContext): void {
		this.leaf = ctx.sessionManager.getLeafId();
	}

	take(ctx: ExtensionContext): string | undefined {
		const manager = ctx.sessionManager;
		const previous = this.leaf;
		this.leaf = manager.getLeafId();
		let id = this.leaf;
		while (id && id !== previous) {
			const entry = manager.getEntry(id);
			if (!entry) break;
			// The event's ID can belong to an older entry with identical summary text.
			if (entry.type === "compaction") return entry.id;
			id = entry.parentId;
		}
		return undefined;
	}
}

/** Notification observers cannot claim a Christina continuation. A hold starts
 * before settlement, even for an unrequested native length recovery. Only the
 * matching resume prompt may inherit its clock across two separate Pi runs. */
export const COMPACTION_HANDOFF = "mpep:compaction-handoff:v1";
export type CompactionHandoff = { request: CompactionRequest } & (
	| { kind: "hold" | "cancelled" | "continued" }
	| { kind: "resume"; text: string }
);

/** In-process only. The request object's identity distinguishes requests even
 * when the same archive is rebound to the same session manager. */
export const COMPACTION_REQUEST = "mpep:compaction-request:v1";

export interface CompactionRequest {
	readonly sessionManager: ExtensionContext["sessionManager"];
	readonly sessionId: string;
}

export interface CompactionClaim {
	/** Available exactly once, synchronously during this request's resume event. */
	take(): string | undefined;
	cancel(): void;
}

export type CompactionSignal = { request: CompactionRequest } & (
	| { kind: "accepted"; claim(onlyDeferredFollowUps: () => boolean): CompactionClaim | undefined }
	| { kind: "resume" }
	| { kind: "cancelled"; reason: "aborted" | "failed" | "continued" }
);
