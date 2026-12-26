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
	/** Absent on legacy v1 notifications. This is an in-process identity, not wire data. */
	readonly owner?: { readonly runner: object; readonly header: object | null };
}

type CompactionContext = Partial<Pick<ExtensionContext, "sessionManager" | "modelRegistry">>;

/** Pi 1.11 creates a registry facade per runner, even for a shared model runtime.
 * A manager can also be repointed to another archive with the very same ID. */
export function compactionIdentity(ctx: ExtensionContext) {
	const manager = ctx.sessionManager;
	return {
		sessionManager: manager,
		sessionId: manager.getSessionId(),
		owner: { runner: ctx.modelRegistry ?? manager, header: manager.getHeader?.() ?? null },
	};
}

/** Direct SDK disposal invalidates context getters and the bus without a shutdown event. */
export function compactionRunner(ctx: CompactionContext): object | undefined {
	try {
		return ctx.modelRegistry ?? ctx.sessionManager;
	} catch {
		return undefined;
	}
}

/** Compare the binding, not the request generation. A terminal event must also
 * carry the original request object; equal bindings alone never authorize it. */
export function matchesCompaction(request: CompactionRequest | undefined, ctx: CompactionContext | undefined): boolean {
	if (!request || !ctx) return false;
	const runner = compactionRunner(ctx);
	if (!runner || (request.owner && request.owner.runner !== runner)) return false;
	const manager = ctx.sessionManager;
	return request.sessionManager === manager && request.sessionId === manager.getSessionId() &&
		(!request.owner || request.owner.header === (manager.getHeader?.() ?? null));
}

// Pi may load a separate copy of this module per extension. Only the legacy
// read-only indicator is aggregate; never use that boolean to route a notice.
export const PENDING_SLOT = Symbol.for("mpep.compact-forewarn.pending");
const PENDING_RUNNERS = Symbol.for("mpep.compact-forewarn.pending-runners.v1");
type ReserveSupplement = (request: CompactionRequest, assistant: object) => ((text: string) => void) | undefined;
const SUPPLEMENTS = Symbol.for("mpep.compact-forewarn.supplements.v1");
const shared = globalThis as typeof globalThis & {
	[SUPPLEMENTS]?: WeakMap<object, ReserveSupplement>;
	[PENDING_SLOT]?: boolean;
	[PENDING_RUNNERS]?: { byRunner: WeakMap<object, CompactionRequest>; count: number };
};
const pending = shared[PENDING_RUNNERS] ??= { byRunner: new WeakMap<object, CompactionRequest>(), count: 0 };

/** Optional runner-local handoff, separate from both the explicit tool and
 * its public observers. The original turn object never enters a bus event. */
export function bindNativeSupplement(ctx: ExtensionContext, reserve: ReserveSupplement): () => void {
	const runner = ctx.modelRegistry ?? ctx.sessionManager;
	const bindings = shared[SUPPLEMENTS] ??= new WeakMap<object, ReserveSupplement>();
	bindings.set(runner, reserve);
	return () => {
		if (bindings.get(runner) === reserve) bindings.delete(runner);
	};
}

export function reserveNativeSupplement(request: CompactionRequest, assistant: object) {
	if (request.owner) return shared[SUPPLEMENTS]?.get(request.owner.runner)?.(request, assistant);
}

export function publishCompaction(request: ReturnType<typeof compactionIdentity>): () => void {
	const { runner } = request.owner;
	if (!pending.byRunner.has(runner)) pending.count++;
	pending.byRunner.set(runner, request);
	shared[PENDING_SLOT] = true;
	return () => {
		if (pending.byRunner.get(runner) !== request) return;
		pending.byRunner.delete(runner);
		shared[PENDING_SLOT] = --pending.count > 0;
	};
}

export function hasPendingCompaction(ctx: ExtensionContext): boolean {
	const runner = compactionRunner(ctx);
	return !!runner && matchesCompaction(pending.byRunner.get(runner), ctx);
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
