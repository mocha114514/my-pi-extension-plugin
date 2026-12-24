import type { InstanceMeta } from "../pool.ts";

/** Only the original pool may stop its clients and release their writer leases. */
export interface RetiredPool {
	reapInBackground(): Promise<boolean>;
	reapBeforeExit(): void;
}

export interface ReleasedRetiredLease {
	readonly sessionKey: string;
	readonly instanceId: string;
	readonly childSessionId: string;
	readonly mailbox: string;
}

type ReleaseListener = (release: ReleasedRetiredLease) => "done" | "retry" | "unrelated";
const retryDelay = 5_000;

/** One queue per host process. A slow stop must not delay another pool's attempt. */
class RetirementQueue {
	private readonly pending = new Map<RetiredPool, NodeJS.Timeout | undefined>();
	private readonly listeners = new Map<string, Set<ReleaseListener>>();
	private readonly projected = new Map<string, Map<string, string>>();
	private readonly releases = new Map<string, Map<string, ReleasedRetiredLease>>();
	private exiting = false;

	add(pool: RetiredPool): void {
		if (this.exiting) {
			pool.reapBeforeExit();
			return;
		}
		if (!this.pending.has(pool)) this.schedule(pool, 0);
	}

	private schedule(pool: RetiredPool, ms: number): void {
		this.pending.set(pool, setTimeout(() => void this.reap(pool), ms).unref());
	}

	private async reap(pool: RetiredPool): Promise<void> {
		if (this.exiting || !this.pending.has(pool)) return;
		this.pending.set(pool, undefined);
		try {
			// Keep ownership until the original reaper explicitly confirms completion.
			if (await pool.reapInBackground() === true) this.pending.delete(pool);
		} catch { /* Keep the actual handles for a later attempt. */ }
		if (!this.exiting && this.pending.has(pool)) this.schedule(pool, retryDelay);
	}

	observe(sessionKey: string, listener: ReleaseListener): () => void {
		let listeners = this.listeners.get(sessionKey);
		if (!listeners) this.listeners.set(sessionKey, listeners = new Set());
		listeners.add(listener);
		if (this.releases.has(sessionKey)) queueMicrotask(() => this.retryReleases(sessionKey));
		return () => {
			listeners.delete(listener);
			if (!listeners.size && this.listeners.get(sessionKey) === listeners) this.listeners.delete(sessionKey);
		};
	}

	publish(release: ReleasedRetiredLease): void {
		if (this.exiting) return;
		const { sessionKey, instanceId, childSessionId, mailbox } = release;
		let session = this.releases.get(sessionKey);
		if (!session) this.releases.set(sessionKey, session = new Map());
		const key = JSON.stringify([instanceId, childSessionId, mailbox]);
		if (session.has(key)) return;
		session.set(key, release);
		// Resolve the listener at delivery time: it may have been replaced or
		// removed during reload. Unobserved events remain available on reattach.
		queueMicrotask(() => this.deliverRelease(sessionKey, session, key, release));
	}

	private deliverRelease(
		sessionKey: string, session: Map<string, ReleasedRetiredLease>, key: string, release: ReleasedRetiredLease,
	): void {
		if (this.exiting || session.get(key) !== release) return;
		const listeners = this.listeners.get(sessionKey);
		let handled = false;
		for (const listener of [...listeners ?? []]) {
			if (!listeners?.has(listener) || session.get(key) !== release) continue;
			try {
				// Give every bound runner a chance to observe the release before consuming it.
				if (listener(release) === "done") handled = true;
			} catch { /* Retry the exact event on the next context or reattach. */ }
		}
		if (!handled || session.get(key) !== release) return;
		session.delete(key);
		if (!session.size && this.releases.get(sessionKey) === session) this.releases.delete(sessionKey);
	}

	retryReleases(sessionKey: string): void {
		const session = this.releases.get(sessionKey);
		if (!session) return;
		for (const [key, release] of session) this.deliverRelease(sessionKey, session, key, release);
	}

	hasProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
		return this.projected.get(sessionKey)?.get(childSessionId) === mailbox;
	}

	markProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
		let mailboxes = this.projected.get(sessionKey);
		if (!mailboxes) this.projected.set(sessionKey, mailboxes = new Map());
		if (mailboxes.get(childSessionId) === mailbox) return false;
		mailboxes.set(childSessionId, mailbox);
		return true;
	}

	forgetProjection(sessionKey: string, childSessionId: string): void {
		const mailboxes = this.projected.get(sessionKey);
		mailboxes?.delete(childSessionId);
		if (mailboxes && !mailboxes.size) this.projected.delete(sessionKey);
		const releases = this.releases.get(sessionKey);
		if (!releases) return;
		for (const [key, release] of releases) {
			if (release.childSessionId === childSessionId) releases.delete(key);
		}
		if (!releases.size) this.releases.delete(sessionKey);
	}

	/** No promise continuation is guaranteed to execute in a Node exit listener. */
	beforeExit(): void {
		if (this.exiting) return;
		this.exiting = true;
		this.listeners.clear();
		this.releases.clear();
		this.projected.clear();
		for (const [pool, timer] of this.pending) {
			clearTimeout(timer);
			try { pool.reapBeforeExit(); } catch { /* Other pools still need their exit fallback. */ }
		}
		this.pending.clear();
	}
}

const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
const host = globalThis as typeof globalThis & { [slot]?: RetirementQueue };

function queue(): RetirementQueue {
	// A reload must reuse the queue that owns the timers and in-flight reapers.
	const current = host[slot];
	if (current) return current;
	const created = new RetirementQueue();
	host[slot] = created;
	// Keep the exit fallback even if the extension is disposed or disabled.
	process.once("exit", () => host[slot]?.beforeExit());
	return created;
}

export function enqueueRetiredPool(pool: RetiredPool): void {
	queue().add(pool);
}

export function recoveryMailbox(meta: Pick<InstanceMeta, "dispatchId" | "runStartedAt" | "createdAt">): string {
	return meta.dispatchId ?? `legacy:${meta.runStartedAt ?? meta.createdAt}`;
}

export function reportRetiredLeaseRelease(sessionKey: string, meta: InstanceMeta): void {
	const mailbox = recoveryMailbox(meta);
	// A clean, already-read result cannot become unread just because its owner retired.
	// Do not retain idle releases from past sessions that have no listener anymore.
	if (meta.readMailbox === mailbox || (meta.unread === false && meta.status !== "running")) return;
	queue().publish({ sessionKey, instanceId: meta.id, childSessionId: meta.sessionId, mailbox });
}

export function onRetiredLeaseRelease(sessionKey: string, listener: ReleaseListener): () => void {
	return queue().observe(sessionKey, listener);
}

export function retryRetiredLeaseReleases(sessionKey: string): void {
	host[slot]?.retryReleases(sessionKey);
}

export function hasProjectedRecoveryReminder(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().hasProjected(sessionKey, childSessionId, mailbox);
}

export function markRecoveryReminderProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().markProjected(sessionKey, childSessionId, mailbox);
}

export function forgetRecoveryReminderProjection(sessionKey: string, childSessionId: string): void {
	host[slot]?.forgetProjection(sessionKey, childSessionId);
}

export function flushRetiredPoolsBeforeExit(): void {
	host[slot]?.beforeExit();
}
