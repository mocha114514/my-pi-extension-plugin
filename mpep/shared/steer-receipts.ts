type SteerKey = string | symbol;
type Steer<T> = { ticket: object; value: T; missing: boolean; projected?: boolean };

/** Per-owner receipts for Pi's clearable FIFO. Pi preserves the details object
 * through message_start, but clones messages for context. An empty object is
 * enough to identify a batch without putting private state in the transcript. */
export class SteerReceipts<T> {
	private readonly entries = new Map<SteerKey, Steer<T>>();
	private preview?: { head: object; candidates: Steer<T>[]; started: boolean };

	get size(): number { return this.entries.size; }

	track(ticket: object, value: T, key: SteerKey = Symbol()): void {
		// A replacement belongs at the tail, even if its key was already tracked.
		this.entries.delete(key);
		this.entries.set(key, { ticket, value, missing: false });
	}

	delete(key: SteerKey): void {
		this.entries.delete(key);
	}

	startTurn(): void {
		if (this.preview) this.preview.started = true;
	}

	observeStart(message: object, ticket?: unknown): void {
		// An actual queue head (even another extension's) protects hidden steers
		// in one-at-a-time mode. Match the original message, not its type or text.
		if (this.preview?.head === message) this.preview = undefined;
		if (!ticket || !this.entries.size) return;
		// A new steer may arrive after clearQueue but before a boundary. Its
		// delivery proves only *older* unacknowledged batches were skipped.
		let matched = false;
		for (const [key, entry] of [...this.entries].reverse()) {
			if (entry.ticket === ticket) {
				this.entries.delete(key);
				matched = true;
			} else if (matched) {
				entry.missing = true;
			}
		}
	}

	observeQueue(pending: readonly { role: string }[]): void {
		this.preview = undefined;
		if (!this.entries.size) return;
		if (!pending.length) {
			for (const entry of this.entries.values()) entry.missing = true;
		} else if (pending[0].role === "user" || pending[0].role === "custom") {
			// Either head can hide later steers in one-at-a-time mode. A preview
			// is not delivery: the queue can still be cleared before Pi polls it,
			// and passive custom appends also appear after the queued messages.
			this.preview = { head: pending[0], candidates: [...this.entries.values()], started: false };
		}
	}

	// Pi rebuilds context on retry. Keep the original values so each attempt
	// can recheck eligibility instead of replaying a previously rendered batch.
	projectMissing(): T[] {
		// Pi drains the steering head and emits its message_start before the
		// next turn's context. If that exact head never started, no steer from
		// the snapshot survived. Passive history appends bypass extension hooks.
		if (this.preview?.started) {
			for (const entry of this.preview.candidates) entry.missing = true;
			this.preview = undefined;
		}
		const missing: T[] = [];
		for (const entry of this.entries.values()) {
			if (!entry.missing) continue;
			entry.projected = true;
			missing.push(entry.value);
		}
		return missing;
	}

	deferProjection(): void {
		for (const entry of this.entries.values()) entry.projected = false;
	}

	finishProjection(stopReason: string): void {
		if (stopReason === "error" || stopReason === "aborted") return this.deferProjection();
		// A later loss or replacement was not part of this assistant request.
		for (const [key, entry] of this.entries) {
			if (entry.projected) this.entries.delete(key);
		}
	}

	clear(): void {
		this.preview = undefined;
		this.entries.clear();
	}
}
