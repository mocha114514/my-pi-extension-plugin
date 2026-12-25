interface CallIdentity {
	toolCallId: string;
	toolName: string;
	parentToolCallId?: string;
}

interface Start {
	identity: CallIdentity;
	/** Captured at start, never looked up again by the time the hook arrives. */
	parent: AbortSignal;
	branch?: AbortSignal;
}

interface Turn {
	index: number;
	run: AbortSignal | undefined;
	lifetime: AbortController;
	starts: Map<string, Start | null>;
	results: WeakMap<object, { identity: CallIdentity; end: AbortController }>;
}

function matches(a: CallIdentity, b: CallIdentity): boolean {
	return a.toolCallId === b.toolCallId && a.toolName === b.toolName && a.parentToolCallId === b.parentToolCallId;
}

/** One ordinary runner only. This tracks cancellation, never authorization.
 * Pi 1.11 clones start.args during validation, but passes the same validated
 * object to tool_call and tool_result. A bare tool_execution_end cannot prove
 * which invocation finished, especially after a detached call outlives a turn.
 */
export class HumanApprovalLifetime {
	private turn?: Turn;
	private readonly seenInputs = new WeakSet<object>();
	// An earlier extension may still be holding a nested tool_call when a new
	// turn starts. Counts can disqualify a match, never establish one. Retain
	// neither arguments nor old branches for these outstanding starts.
	private readonly unclaimed = new Map<string, number>();

	begin(index: number, run: AbortSignal | undefined): void {
		const previous = this.turn;
		this.turn = {
			index, run,
			lifetime: new AbortController(),
			starts: new Map(),
			results: new WeakMap(),
		};
		previous?.lifetime.abort();
	}

	retire(run: AbortSignal | undefined, index?: number): void {
		const turn = this.turn;
		if (!turn || turn.run !== run || (index !== undefined && turn.index !== index)) return;
		this.turn = undefined;
		turn.lifetime.abort();
	}

	start(event: CallIdentity, run: AbortSignal | undefined): void {
		const { toolCallId, toolName, parentToolCallId } = event;
		const nested = parentToolCallId !== undefined;
		const outstanding = nested ? this.unclaimed.get(toolCallId) ?? 0 : 0;
		if (nested) this.unclaimed.set(toolCallId, outstanding + 1);

		const turn = this.turn;
		if (!turn || turn.run !== run) return;
		const parent = nested ? turn.starts.get(parentToolCallId)?.branch : turn.lifetime.signal;
		if (!parent || parent.aborted || outstanding || turn.starts.has(toolCallId)) {
			// Never adopt an orphan, or choose between overlapping starts by order.
			turn.starts.set(toolCallId, null);
			return;
		}
		turn.starts.set(toolCallId, { identity: { toolCallId, toolName, parentToolCallId }, parent });
	}

	/** Observe ordinary ancestors too: their return may end a whole approval subtree. */
	claim(event: CallIdentity & { input: object }, run: AbortSignal | undefined): AbortSignal | undefined {
		const { toolCallId, input } = event;
		if (event.parentToolCallId !== undefined) {
			const count = this.unclaimed.get(toolCallId) ?? 0;
			if (count > 1) this.unclaimed.set(toolCallId, count - 1);
			else this.unclaimed.delete(toolCallId);
		}
		const turn = this.turn;
		if (!turn || turn.run !== run || !input || typeof input !== "object") return;
		const start = turn.starts.get(toolCallId);
		if (!start || start.branch || !matches(start.identity, event)) return;
		if (this.seenInputs.has(input)) {
			turn.results.delete(input);
			return;
		}
		this.seenInputs.add(input);
		const end = new AbortController();
		turn.results.set(input, { identity: start.identity, end });
		// Composition propagates retirement through arbitrary depth, not sideways.
		start.branch = AbortSignal.any([start.parent, end.signal]);
		return start.branch;
	}

	finish(event: CallIdentity & { input: object }, run: AbortSignal | undefined): void {
		const turn = this.turn;
		if (!turn || turn.run !== run) return;
		const binding = turn.results.get(event.input);
		if (!binding || !matches(binding.identity, event)) return;
		turn.results.delete(event.input);
		binding.end.abort();
	}
}
