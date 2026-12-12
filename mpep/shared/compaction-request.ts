import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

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
