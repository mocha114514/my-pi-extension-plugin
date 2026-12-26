import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
	AgentSession, type CustomMessageEntry, type ExtensionContext, type SessionEntry, type SessionManager,
} from "@earendil-works/pi-coding-agent";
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

// Pi 1.11's text counters omit custom steers and settled actions. Resolve
// only the session behind this context, as in the runner lifecycle probe.
// Forward the original getter unchanged and restore it before any yield.
function sessionFor(ctx: ExtensionContext, proto: object): AgentSession | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const read = descriptor?.get;
	if (!descriptor?.configurable || !read) return;
	const manager = ctx.sessionManager;
	let session: AgentSession | undefined;
	Object.defineProperty(proto, "isIdle", {
		...descriptor,
		get(this: AgentSession) {
			if (this.sessionManager === manager) session = this;
			return read.call(this);
		},
	});
	try { ctx.isIdle(); }
	finally { Object.defineProperty(proto, "isIdle", descriptor); }
	return session;
}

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
	private session?: AgentSession;
	private passive?: Set<string>;
	private failed?: Map<string, DeliveryProof>;
	private retries?: Map<string, { delayMs: number; notBefore: number }>;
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

	/** Hot reload retains the manager wrapper, tickets and original inbox. */
	static bindSession(delivery: ReportDelivery, ctx: ExtensionContext, cli: string): void {
		if (delivery.manager !== ctx.sessionManager) throw new Error("Wrong report manager.");
		if (Object.getPrototypeOf(delivery) !== ReportDelivery.prototype) {
			Object.setPrototypeOf(delivery, ReportDelivery.prototype);
		}
		// A bundled CLI can own a different SDK class from the extension.
		delivery.session = sessionFor(ctx, AgentSession.prototype);
		if (!delivery.session) {
			try { delivery.session = sessionFor(ctx, createRequire(cli)("./index.js").AgentSession.prototype); }
			catch { /* An unavailable witness is not evidence of a cleared ticket. */ }
		}
	}

	/** Only protected notices pass this gate. Omitted receipts remain with
	 * the existing recovery loop; neither a failed check nor a queue is an ACK. */
	admit(workerId: string, id: string, passive: boolean): "active" | "passive" | undefined {
		if (passive) (this.passive ??= new Set()).add(id);
		const passiveOnly = this.passive?.has(id);
		const retry = this.retries?.get(id);
		if (retry && performance.now() < retry.notBefore) return;
		const plan = this.failed?.get(id);
		if (passiveOnly && !plan) return "passive";
		// Do not enter the hidden settled-action list. Pi splices it out
		// before awaiting earlier actions, so even inspecting its length at
		// the next idle poll could not prove that our action was discarded.
		if (!passiveOnly && this.session?.["_isEmittingAgentSettled"]) return;
		try {
			if (!this.scope.current() || !this.scope.attached()) return;
			// If only the final pointer write failed, retry that exact plan
			// off-run. Its digest cannot match the reduced entry. Only the
			// real append below can supply a matching ID and content.
			this.scope.inbox.prepareDelivery(workerId, id, plan);
			return passiveOnly ? "passive" : "active";
		} catch { return; }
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

	forget(id: string) {
		this.queued.delete(id);
		this.passive?.delete(id);
		this.failed?.delete(id);
		this.retries?.delete(id);
	}

	/** Only failures while journaling a new Pi entry advance this clock.
	 * An old plan becoming writable proves neither delivery nor recovery. */
	private pointerFailed(id: string, proof: DeliveryProof, error: unknown) {
		const previous = this.retries?.get(id);
		// Keep the first retry on the normal poll. Subsequent failures
		// space out this receipt only, without adding another timer.
		const delayMs = previous ? Math.min(60_000, previous.delayMs * 2 || 1_000) : 0;
		(this.retries ??= new Map()).set(id, { delayMs, notBefore: performance.now() + delayMs });

		// A passive append normally needs no preflight. Recheck a reported
		// I/O failure immediately on retry, or an unclassified failure if
		// it recurs. Preserve the direct retry for a one-off validation error.
		if (!this.passive?.has(id) || previous || (error as NodeJS.ErrnoException)?.code) {
			(this.failed ??= new Map()).set(id, proof);
		}
	}

	/** A custom steer can survive an abort without appearing in the user
	 * queue counters. Inspect only our ticket, including hidden FIFO tails. */
	waiting(id: string, idle: () => boolean): boolean {
		const ticket = this.queued.get(id);
		if (!ticket) return false;
		if (!idle()) return true;
		const session = this.session;
		// On an unrecognized binding only our own append hook can prove
		// that Pi has finished with this ticket. A reload probes again.
		if (!session && this.batches.has(ticket)) return true;
		const retained = (messages: unknown[]) => messages.some(message =>
			!!message && typeof message === "object" && "details" in message && message.details === ticket);
		if (session && (session["_isEmittingAgentSettled"] || retained(session.agent["steeringQueue"].messages) ||
			retained(session["_pendingCustomMessages"]))) return true;
		this.queued.delete(id);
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
		let notices = batch.notices;
		const plans = new Map<Receipt, DeliveryProof>();
		// A late failure changes the entire envelope digest. Remove only
		// failed notices and re-journal survivors against the reduced entry.
		// Each additional pass strictly shrinks the batch.
		for (;;) {
			plans.clear();
			const ready = notices.filter(notice => {
				const receipt = batch.receipts.get(notice);
				if (!receipt) return true;
				const { workerId, id } = receipt;
				if (this.queued.get(id) !== ticket) return false;
				try { if (!this.scope.current()) return false; }
				catch { return false; }
				const proof = { entryId: entry.id, digest: digest(id, entry) };
				try { this.scope.inbox.prepareDelivery(workerId, id, proof); }
				catch (error) {
					this.pointerFailed(id, proof, error);
					return false;
				}
				plans.set(receipt, proof);
				return true;
			});
			if (ready.length === notices.length) break;
			const content = formatWakeupBatchJson(ready, batch.issuedAt);
			if (batch.message?.content === entry.content) batch.message.content = content;
			entry = { ...entry, content };
			notices = ready;
		}
		next(entry);
		for (const [receipt, proof] of plans) {
			try { this.confirm(receipt, proof); }
			catch { /* Retry the exact lookup or cleanup, not the append. */ }
		}
	}
}
