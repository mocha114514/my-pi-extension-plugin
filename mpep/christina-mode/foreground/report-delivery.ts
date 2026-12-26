import { createHash } from "node:crypto";
import type { CustomMessageEntry, ExtensionContext, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import { formatWakeupBatchJson, type ChristinaNoticeEvent } from "../protocol.ts";
import type { DeliveryProof } from "../storage/report-handoff.ts";
import type { ReportScope } from "../worker/reports/ownership.ts";

export const NOTICE_TYPE = "mpep-christina-notice";

type Manager = ExtensionContext["sessionManager"];
type Receipt = { workerId: string; id: string };
type Batch = {
	issuedAt: string;
	notices: ChristinaNoticeEvent[];
	receipts: Map<ChristinaNoticeEvent, Receipt>;
	message?: { content: unknown };
};

function digest(id: string, entry: CustomMessageEntry): string {
	return createHash("sha256").update(JSON.stringify([
		id, entry.id, entry.parentId, entry.timestamp, entry.customType, entry.display, entry.content,
	])).digest("hex");
}

/** Pi 1.11 allocates the entry ID after message_end. Journal it before
 * the synchronous append, not when an extension merely enqueues a steer.
 * Only this manager instance and our own empty details tickets participate. */
export class ReportDelivery {
	private readonly batches = new WeakMap<object, Batch>();
	private readonly queued = new Map<string, object>();
	readonly dispose: () => void;

	constructor(private readonly manager: Manager, private readonly scope: ReportScope) {
		const delivery = this;
		this.dispose = wrapMethod<Manager, [SessionEntry], void>(manager, "_appendEntry", function (next, entry) {
			if (this !== manager || entry.type !== "custom_message" || entry.customType !== NOTICE_TYPE ||
				entry.display !== false || !entry.details || typeof entry.details !== "object") return next(entry);
			const batch = delivery.batches.get(entry.details);
			if (!batch || entry.content !== formatWakeupBatchJson(batch.notices, batch.issuedAt)) return next(entry);
			delivery.batches.delete(entry.details);
			delivery.append(next, entry, entry.details, batch);
		});
	}

	static supported(manager: Manager): boolean {
		return typeof Reflect.get(manager, "_appendEntry") === "function" && typeof manager.getEntry === "function" &&
			typeof Reflect.get(manager, "isPersisted") === "function" && typeof Reflect.get(manager, "flushed") === "boolean" &&
			(manager as SessionManager).isPersisted() === !!manager.getSessionFile();
	}

	track(
		ticket: object,
		issuedAt: string,
		notices: ChristinaNoticeEvent[],
		identify: (notice: ChristinaNoticeEvent) => string | undefined,
	) {
		const receipts = new Map<ChristinaNoticeEvent, Receipt>();
		for (const notice of notices) {
			const id = identify(notice);
			if (!id || notice.eventType === "roster_ready") continue;
			receipts.set(notice, { id, workerId: notice.workerId });
			this.queued.set(id, ticket);
		}
		if (receipts.size) this.batches.set(ticket, { issuedAt, notices, receipts });
	}

	/** Keep the exact post-review subset. A cleared steer may arrive after
	 * another attempt has taken its place; it no longer owns that receipt. */
	finalize(ticket: object, live: ChristinaNoticeEvent[], message: { content: unknown }): ChristinaNoticeEvent[] {
		const batch = this.batches.get(ticket);
		if (!batch) return live;
		batch.message = message;
		batch.notices = live.filter(notice => {
			const receipt = batch.receipts.get(notice);
			return !receipt || this.queued.get(receipt.id) === ticket;
		});
		return batch.notices;
	}

	forget(id: string) { this.queued.delete(id); }

	/** An absent entry can be retried only outside a live run/queue. Idle
	 * is never a delivery receipt. Retire the old ticket before rebatching. */
	waiting(id: string, idle: () => boolean): boolean {
		if (!this.queued.has(id)) return false;
		if (!idle()) return true;
		this.forget(id);
		return false;
	}

	/** Cold recovery uses one exact lookup, never a branch or text search.
	 * A new persistent session may still be buffering its setup entries. */
	confirm({ workerId, id }: Receipt, proof: DeliveryProof): boolean {
		if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})?$/.test(proof.entryId) ||
			!/^[a-f0-9]{64}$/.test(proof.digest)) throw new Error("Invalid delivery pointer.");
		const entry = this.manager.getEntry(proof.entryId);
		if (!entry || entry.id !== proof.entryId || entry.type !== "custom_message" ||
			entry.customType !== NOTICE_TYPE || entry.display !== false || digest(id, entry) !== proof.digest) return false;
		if (this.scope.current() && (this.manager as SessionManager).isPersisted() === !!this.scope.mainSessionFile &&
			(!this.scope.mainSessionFile || Reflect.get(this.manager, "flushed") === true)) {
			this.scope.inbox.acknowledgeEvent(workerId, id);
		}
		return true;
	}

	private append(next: (entry: SessionEntry) => void, entry: CustomMessageEntry, ticket: object, batch: Batch) {
		const receipts = batch.notices.flatMap(notice => batch.receipts.get(notice) ?? []);
		if (!receipts.length) return next(entry);
		const plans = receipts.map(receipt => ({
			receipt, proof: { entryId: entry.id, digest: digest(receipt.id, entry) },
		}));
		try {
			for (const { receipt: { workerId, id }, proof } of plans) {
				if (this.queued.get(id) !== ticket || !this.scope.current()) throw new Error("Stale report delivery.");
				this.scope.inbox.prepareDelivery(workerId, id, proof);
			}
		} catch {
			// Never append an untraceable report. As at message_end, withhold
			// just the protected subset; preserve unrelated notices and Pi's
			// normal append. Partial pointers cannot match the reduced batch.
			const rest = batch.notices.filter(notice => !batch.receipts.has(notice));
			const content = formatWakeupBatchJson(rest, batch.issuedAt);
			if (batch.message?.content === entry.content) batch.message.content = content;
			return next({ ...entry, content });
		}
		next(entry);
		for (const { receipt, proof } of plans) {
			try { this.confirm(receipt, proof); }
			catch { /* Retry the exact lookup or cleanup, not the append. */ }
		}
	}
}
