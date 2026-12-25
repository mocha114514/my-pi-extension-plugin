import type { DeleteApprovalRequest } from "../../../shared/delete-approval.ts";

/** Only execution-start events establish ancestry. A provider ID is a lookup
 * key within one turn, never an identity to carry over to the next turn. */
export class DirectApprovalCall {
	readonly id: string;
	readonly parent?: DirectApprovalCall;
	ended = false;

	constructor(id: string, parent?: DirectApprovalCall) {
		this.id = id;
		this.parent = parent;
	}

	get retired(): boolean {
		for (let call: DirectApprovalCall | undefined = this; call; call = call.parent) {
			if (call.ended) return true;
		}
		return false;
	}
}

export type DirectRetirement = DirectApprovalCall | "boundary";

/** One RPC client, one current direct-call tree. Relay requests never enter it. */
export class DirectApprovalLifetime {
	private readonly calls = new Map<string, DirectApprovalCall>();
	private closed = false;
	private observedStarts = false;

	resetClient(): void {
		this.observedStarts = false;
		this.beginTurn();
	}

	get hasOpenTree(): boolean {
		return !this.closed && this.calls.size > 0;
	}

	beginTurn(): void {
		this.calls.clear();
		this.closed = false;
	}

	closeTurn(): void {
		// Late tool ends can still identify their own outstanding writes until
		// a new turn starts. Nothing can acquire a new grant in the closed turn.
		this.closed = true;
	}

	start(id: string, parentId: unknown): void {
		if (!id || this.closed) return;
		this.observedStarts = true;
		if (this.calls.has(id)) return;
		const parent = typeof parentId === "string" ? this.calls.get(parentId) : undefined;
		if (parentId !== undefined && (!parent || parent.retired)) return;
		this.calls.set(id, new DirectApprovalCall(id, parent));
	}

	end(id: string, parentId: unknown): DirectApprovalCall | false | undefined {
		if (!this.observedStarts) return undefined;
		const call = this.calls.get(id);
		// Pi includes the immediate parent on both nested events. In particular,
		// a late top-level end cannot retire a nested reuse of the same ID.
		if (!call || call.parent?.id !== parentId) return false;
		call.ended = true;
		return call;
	}

	/** A host without execution-start events keeps its existing direct prompt
	 * handling. Once observed, Pi always sends a start before the select, even
	 * for a nested invocation queued behind another tool. */
	resolve(request: DeleteApprovalRequest): DirectApprovalCall | false | undefined {
		if (this.closed) return false;
		if (!this.observedStarts) return undefined;
		const call = this.calls.get(request.toolCallId);
		if (!call || call.retired || call.parent?.id !== request.parentToolCallId) return false;
		return call;
	}
}
