import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { ApprovalDetailsIncompleteError, type WorkerApprovalDetail } from "../worker/approvals/broker.ts";
import type { ChristinaWorkerManager } from "../worker/manager.ts";

export interface ApprovalPage {
	detail: WorkerApprovalDetail;
	offset: number;
	end: number;
}

interface Candidate {
	worker: ChristinaWorkerManager;
	pages: ApprovalPage[];
	text: string;
	details: unknown;
	signal?: AbortSignal;
}

interface Batch {
	turnIndex: number;
	calls: Map<string, { candidate?: Candidate } | null>;
}

/** Pi can execute a whole assistant batch sequentially. Returning from execute(),
 * or even tool_execution_end, is not a prior batch. Only the final, successful
 * tool result can credit a page. This proves delivery, never human consent. */
export class ApprovalDeliveries {
	private batch?: Batch;
	// A retained writer may predate batch confirmation. Never import its old
	// executor-only credit into a newly bound foreground. Keep no request text.
	private confirmed = new WeakMap<ChristinaWorkerManager, Map<string, number>>();

	start(turnIndex: number): void {
		this.batch = { turnIndex, calls: new Map() };
	}

	discard(): void {
		this.batch = undefined;
	}

	retire(): void {
		this.discard();
		this.confirmed = new WeakMap();
	}

	/** Reserve before the lease can yield. A late executor cannot join another
	 * turn, even if Pi reuses its index and the provider reuses the call ID. */
	reserve(callId: string) {
		const batch = this.batch;
		if (!batch || !callId) return;
		if (batch.calls.has(callId)) {
			batch.calls.set(callId, null);
			return;
		}
		const slot: { candidate?: Candidate } = {};
		batch.calls.set(callId, slot);
		return (candidate: Candidate) => {
			if (this.batch === batch) slot.candidate = candidate;
		};
	}

	read(worker: ChristinaWorkerManager, id: string, signal?: AbortSignal): WorkerApprovalDetail | undefined {
		const detail = worker.readApprovalDetail(id, signal);
		if (!detail) return;
		const through = this.confirmed.get(worker)?.get(id) ?? 0;
		return { ...detail, deliveredThrough: Math.min(through, detail.deliveredThrough) };
	}

	requireComplete(worker: ChristinaWorkerManager, id: string, signal?: AbortSignal): void {
		const detail = this.read(worker, id, signal);
		if (!detail) {
			const delivery = worker.listApprovalDeliveries?.().find(item => item.requestId === id);
			if (delivery?.delivery === "submission_unknown") {
				throw new Error(`Submission of approval request ${id} is unconfirmed; do not resend it.`);
			}
			if (delivery?.delivery === "submitting") {
				throw new Error(`A decision for approval request ${id} is already being submitted.`);
			}
			throw new Error(`Unknown or expired approval request: ${id}`);
		}
		if (detail.deliveredThrough !== detail.text.length) {
			throw new ApprovalDetailsIncompleteError(id, detail.deliveredThrough);
		}
	}

	finish(event: Pick<TurnEndEvent, "turnIndex" | "outcome" | "toolResults">): void {
		const batch = this.batch;
		this.discard();
		if (!batch?.calls.size || event.turnIndex !== batch.turnIndex || event.outcome !== "completed") return;
		const results = new Map<string, TurnEndEvent["toolResults"][number] | null>();
		for (const result of event.toolResults) {
			const id = result.toolCallId;
			if (batch.calls.has(id)) results.set(id, results.has(id) ? null : result);
		}
		for (const [id, slot] of batch.calls) {
			const candidate = slot?.candidate;
			const result = results.get(id);
			if (!candidate || candidate.signal?.aborted || !result) continue;
			// Pi retains the details object for an unchanged result. Compare the
			// text separately: a result hook can also edit a block in place.
			if (
				result.role !== "toolResult" || result.toolName !== "christina_approval" ||
				result.isError !== false || result.details !== candidate.details ||
				!Array.isArray(result.content) || result.content.length !== 1 ||
				result.content[0]?.type !== "text" || result.content[0].text !== candidate.text
			) continue;

			const { worker, pages } = candidate;
			let prefix = this.confirmed.get(worker);
			if (!prefix) {
				prefix = new Map();
				this.confirmed.set(worker, prefix);
			}
			// Only the current request set needs progress. Bound stale IDs even
			// for a long-lived worker receiving detail-only lookups.
			if (prefix.size >= 32) {
				const pending = new Set(worker.listApprovals().map(item => item.requestId));
				for (const key of prefix.keys()) if (!pending.has(key)) prefix.delete(key);
			}
			for (const { detail, offset, end } of pages) {
				const requestId = detail.approval.requestId;
				const previous = prefix.get(requestId) ?? 0;
				// The original broker closure rechecks the exact entry, process,
				// generation and contiguous prefix at this final boundary.
				if (offset <= previous && detail.recordDelivery(offset, end)) {
					prefix.set(requestId, Math.max(previous, end));
				}
			}
		}
	}
}
