import type {
	ExtensionContext, SessionCompactEvent, SessionEntry, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { formatWakeupBatchJson, type ChristinaWorkerNoticeEvent as Notice } from "../protocol.ts";
import type { FleetSession } from "./fleet-session.ts";
import { wakeupReview } from "./wakeup-validity.ts";

type Manager = ExtensionContext["sessionManager"];
type Batch = { issuedAt: string; notices: Notice[] };
type Origin = (fleet: FleetSession, manager: Manager) => boolean;
type Turn = Pick<TurnEndEvent, "turnIndex" | "message" | "messageEntryId" | "outcome">;
type Compact = Pick<SessionCompactEvent, "reason" | "willRetry" | "compactionEntry">;

/** Pi omits the failed assistant and any paired results before retrying.
 * A summary, a matching ID or a message absent from context is not proof.
 * Inspect only this attempt's tail, stopping at another response or cut. */
function omitted(manager: Manager, response: SessionEntry, checkpoint: SessionEntry): boolean {
	let found = false;
	let entry = checkpoint.parentId ? manager.getEntry(checkpoint.parentId) : undefined;
	while (entry && entry !== response) {
		if (entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant")) return false;
		if (entry.type === "context_edit" && entry.targetId === response.id) {
			if (entry.replacement !== null) return false;
			found = true;
		}
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
	return found && entry === response;
}

/** One foreground only. The shared steering FIFO still settles normally;
 * keep a short-lived witness for the approval subset of a cleared ticket. */
export class ApprovalProjection {
	private origins = new WeakMap<Notice, Origin>();
	private turnIndex?: number;
	private projected: Batch[] = [];
	private truncated?: Turn["message"];
	private response?: { entry: SessionEntry; message: Turn["message"] };
	private retry?: { checkpoint: SessionEntry; batches: Batch[] };

	/** Capture the original request's liveness check at enqueue time. A new
	 * request with the same ID must not inherit an old notification. */
	track(fleet: FleetSession, manager: Manager, notices: Notice[]): void {
		for (const notice of notices) {
			if (notice.eventType !== "worker_awaiting_deletion_approval" || this.origins.has(notice)) continue;
			try {
				const { workerId, requestId } = notice;
				const worker = fleet.roster.getWorker(workerId);
				const current = worker.readApprovalDetail(requestId)?.isCurrent;
				const eventId = fleet.noticeEventId(notice);
				const header = manager.getHeader();
				if (!current?.() || !eventId || !header) continue;
				this.origins.set(notice, (owner, session) => owner === fleet && session === manager &&
					session.getHeader() === header && notice.workerId === workerId && notice.requestId === requestId &&
					fleet.noticeEventId(notice) === eventId && fleet.roster.getWorker(workerId) === worker && current());
			} catch { /* Missing proof must not interrupt ordinary delivery. */ }
		}
	}

	private current(notice: Notice, fleet: FleetSession, manager: Manager): boolean {
		try {
			return notice.eventType === "worker_awaiting_deletion_approval" &&
				this.origins.get(notice)?.(fleet, manager) === true;
		} catch { return false; }
	}

	get ready(): boolean { return !!this.retry; }

	/** Share one unread snapshot with ordinary projection. Only cleared tickets
	 * actually included in the request qualify, never unverified appends. */
	project(fleet: FleetSession, manager: Manager, missing: Batch[], unverified: Batch[]): string[] | undefined {
		this.projected = [];
		const review = wakeupReview(fleet);
		const filter = ({ issuedAt, notices }: Batch) => {
			const live = notices.filter(notice => fleet.noticeEventId(notice) && review.live(notice));
			return live.length ? [{ issuedAt, notices: live }] : [];
		};
		const lost = missing.flatMap(filter);
		const batches = lost.concat(unverified.flatMap(filter));
		const recovered = this.recover(fleet, manager, batches, review.live);
		if (review.unavailable) return;

		const contents = batches.concat(recovered)
			.map(({ notices, issuedAt }) => formatWakeupBatchJson(notices, issuedAt));
		this.projected = lost.flatMap(({ issuedAt, notices }) => {
			const approvals = notices.filter(notice => this.current(notice, fleet, manager));
			return approvals.length ? [{ issuedAt, notices: approvals }] : [];
		}).concat(recovered);
		if (this.retry) {
			if (recovered.length) this.retry.batches = recovered;
			else this.retry = undefined;
		}
		return contents;
	}

	private recover(fleet: FleetSession, manager: Manager, existing: Batch[], live: (notice: Notice) => boolean): Batch[] {
		const retry = this.retry;
		if (!retry || manager.getEntry(retry.checkpoint.id) !== retry.checkpoint) return [];
		// The retry may follow passive entries or an omitted native error, but
		// never another completed response, another compaction or a sibling.
		let entry = manager.getLeafEntry();
		while (entry && entry !== retry.checkpoint) {
			if (entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant" &&
				entry.message.stopReason !== "error")) break;
			entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
		}
		if (entry !== retry.checkpoint) return [];

		const seen = new Set(existing.flatMap(batch => batch.notices.map(notice => fleet.noticeEventId(notice))));
		return retry.batches.flatMap(({ issuedAt, notices }) => {
			const remaining = notices.filter(notice => {
				if (!this.current(notice, fleet, manager)) return false;
				const id = fleet.noticeEventId(notice);
				if (!id || seen.has(id) || !live(notice)) return false;
				seen.add(id);
				return true;
			});
			return remaining.length ? [{ issuedAt, notices: remaining }] : [];
		});
	}

	startTurn(index?: number): void {
		this.turnIndex = index;
		this.projected = [];
		this.truncated = undefined;
		this.response = undefined;
	}

	messageEnd(message: Turn["message"]): void {
		if (message.role !== "assistant") return;
		// A native error retry rebuilds context without settling this run.
		if (message.stopReason !== "error") this.retry = undefined;
		this.truncated = message.stopReason === "length" && this.projected.length ? message : undefined;
		if (!this.truncated) this.projected = [];
	}

	turnEnd(event: Turn, manager: Manager): void {
		const message = this.truncated;
		this.truncated = undefined;
		if (!message || event.turnIndex !== this.turnIndex || event.outcome !== "completed" ||
			message !== event.message || message.role !== "assistant" || message.stopReason !== "length") return;
		const entry = manager.getEntry(event.messageEntryId);
		if (entry?.type === "message" && entry.message === message) this.response = { entry, message };
	}

	compacted(event: Compact, manager: Manager): void {
		const { response, projected } = this;
		this.clear();
		const checkpoint = event.compactionEntry;
		if (!response || event.reason !== "overflow" || !event.willRetry || checkpoint?.type !== "compaction") return;
		const { entry, message } = response;
		if (entry.type === "message" && entry.message === message && message.role === "assistant" &&
			message.stopReason === "length" && manager.getEntry(checkpoint.id) === checkpoint &&
			omitted(manager, entry, checkpoint)) {
			this.retry = { checkpoint, batches: projected };
		}
	}

	clear(detached = false): void {
		this.startTurn();
		this.retry = undefined;
		if (detached) this.origins = new WeakMap();
	}
}
