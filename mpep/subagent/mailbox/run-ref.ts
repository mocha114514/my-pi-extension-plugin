import { createHash, randomUUID } from "node:crypto";
import type { Instance, InstanceMeta } from "../pool.ts";
import type { InstanceLease } from "../storage/lease.ts";

/** A reference selects a dispatch. It grants no rights over a mailbox or writer. */
export function committedRunRef(sessionKey: string, meta: InstanceMeta): string | undefined {
	if (!meta.dispatchId) return undefined;
	const identity = ["subagent-run-v1", sessionKey, meta.id, meta.sessionId, meta.dispatchId];
	return `run_${createHash("sha256").update(JSON.stringify(identity)).digest("base64url")}`;
}

export function staleRun(): Error {
	return new Error("Missing, stale or unverifiable subagent runRef. Query subagent_list again, verify the task and use its current instance ID and runRef.");
}

interface Binding {
	lease: InstanceLease;
	startup?: Promise<void>;
	verify(): void;
}

interface TemporaryRef {
	value: string;
	lease: InstanceLease;
	startup?: Promise<void>;
	matches(): boolean;
}

// Timestamps and task text can disprove a match, never establish one. A legacy
// reference additionally requires the same object, exclusive lease and random nonce.
function capture(instance: Instance): () => boolean {
	const { id, sessionId, dispatchId, createdAt, runStartedAt, task } = instance.meta;
	return () => {
		const meta = instance.meta;
		return meta.id === id && meta.sessionId === sessionId && meta.dispatchId === dispatchId &&
			meta.createdAt === createdAt && meta.runStartedAt === runStartedAt && meta.task === task;
	};
}

/** One registry per pool. Only an actual query may mint a temporary reference. */
export class RunReferences {
	private readonly temporary = new WeakMap<Instance, TemporaryRef>();
	private readonly holdings = new WeakMap<Instance, object>();

	constructor(
		private readonly sessionKey: string,
		private readonly binding: (instance: Instance) => Binding | undefined,
	) {}

	/** Starting or draining a reservation retires its selector, not the admitted operation. */
	clearSelection(instance: Instance): void {
		this.temporary.delete(instance);
	}

	/** An observed loss also revokes every outstanding guard for this holding,
	 * even if a later probe sees the same lease object and metadata again. */
	forget(instance: Instance): void {
		this.clearSelection(instance);
		this.holdings.delete(instance);
	}

	query(instance: Instance): string | undefined {
		return this.resolve(instance, true);
	}

	private resolve(instance: Instance, issue: boolean): string | undefined {
		const binding = this.binding(instance);
		if (!binding) {
			this.forget(instance);
			return;
		}
		const { lease, startup } = binding;
		// During startup metadata still describes the previous task. Its token
		// must not be usable to abort or drop the new reservation.
		const stable = !startup && committedRunRef(this.sessionKey, instance.meta);
		if (stable) {
			this.clearSelection(instance);
			return stable;
		}
		const previous = this.temporary.get(instance);
		if (!previous && !issue) return;
		// Mutations verify the binding at admission below. Querying must prove
		// exclusive ownership before exposing even an already-issued local token.
		if (issue) {
			try { binding.verify(); }
			catch {
				this.forget(instance);
				return;
			}
		}
		if (previous && previous.lease === lease && previous.startup === startup && previous.matches()) return previous.value;
		if (previous) this.forget(instance);
		if (!issue) return;
		const value = `local_${randomUUID()}`;
		this.temporary.set(instance, { value, lease, startup, matches: capture(instance) });
		return value;
	}

	/** Pin the admitted target across awaits. A continuation may open its own
	 * startup reservation, so never re-resolve the name or mint a token here. */
	require(instance: Instance, supplied: string | undefined): () => void {
		if (!supplied || this.resolve(instance, false) !== supplied) throw staleRun();
		const original = this.binding(instance);
		if (!original) throw staleRun();
		const matches = capture(instance);
		const holding = this.holdings.get(instance) ?? {};
		this.holdings.set(instance, holding);
		const verify = () => {
			if (this.holdings.get(instance) !== holding) throw staleRun();
			const current = this.binding(instance);
			if (!current || current.lease !== original.lease || !matches()) {
				this.forget(instance);
				throw staleRun();
			}
			try { current.verify(); }
			catch (cause) {
				this.forget(instance);
				throw new Error(staleRun().message, { cause });
			}
		};
		verify();
		return verify;
	}
}
