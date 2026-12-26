interface CallIdentity {
	toolCallId: string;
	toolName: string;
	parentToolCallId?: string;
}

interface NestedActivity {
	identity: CallIdentity;
	active: number;
	unclaimed: number;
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
	// Detached calls can span turns. Keep only identity fields and counts, never
	// the event (which carries arguments), a previous turn or its branches.
	private readonly nested = new Map<string, NestedActivity[]>();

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

	private startNested(identity: CallIdentity): boolean {
		const group = this.nested.get(identity.toolCallId) ?? [];
		const outstanding = group.some(item => item.unclaimed > 0);
		const item = group.find(item => matches(item.identity, identity));
		if (item) {
			item.active++;
			item.unclaimed++;
		} else {
			group.push({ identity, active: 1, unclaimed: 1 });
			this.nested.set(identity.toolCallId, group);
		}
		return outstanding;
	}

	start(event: CallIdentity, run: AbortSignal | undefined): void {
		const { toolCallId, toolName, parentToolCallId } = event;
		const identity = { toolCallId, toolName, parentToolCallId };
		const nested = parentToolCallId !== undefined;
		const outstanding = nested && this.startNested(identity);

		const turn = this.turn;
		if (!turn || turn.run !== run) return;
		const parent = nested ? turn.starts.get(parentToolCallId)?.branch : turn.lifetime.signal;
		if (!parent || parent.aborted || outstanding || turn.starts.has(toolCallId)) {
			// Never adopt an orphan, or choose between overlapping starts by order.
			turn.starts.set(toolCallId, null);
			return;
		}
		turn.starts.set(toolCallId, { identity, parent });
	}

	/** Observe ordinary ancestors too: their return may end a whole approval subtree. */
	claim(event: CallIdentity & { input: object }, run: AbortSignal | undefined): AbortSignal | undefined {
		const { toolCallId, input } = event;
		if (event.parentToolCallId !== undefined) {
			const item = this.nested.get(toolCallId)?.find(item => matches(item.identity, event));
			if (!item?.active || !item.unclaimed) return;
			item.unclaimed--;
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

	/** Pi awaits tool_call before ending execution, but validation and earlier
	 * hooks can skip our claim entirely. An end cannot identify which overlapping
	 * start was skipped. Only the last end proves no more claims can arrive. */
	end(event: CallIdentity): void {
		if (event.parentToolCallId === undefined) return;
		const group = this.nested.get(event.toolCallId);
		const item = group?.find(item => matches(item.identity, event));
		if (!group || !item?.active) return;
		item.active--;
		if (group.some(item => item.active > 0)) return;

		this.nested.delete(event.toolCallId);
		// Only discard an unused start. Never retire a branch or erase an
		// ambiguity marker here; cancellation still requires the exact result.
		const start = this.turn?.starts.get(event.toolCallId);
		if (start && !start.branch && matches(start.identity, event)) this.turn?.starts.delete(event.toolCallId);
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
