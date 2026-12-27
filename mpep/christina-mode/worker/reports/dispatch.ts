import { randomUUID } from "node:crypto";
import type { ReportInbox, ReportSettlement } from "../../storage/report-handoff.ts";
import type { ReportIdentity, TerminalReport } from "../../storage/report-mailbox.ts";
import { ContinuationDesk, type HandoffChannel } from "./continuation.ts";
import {
	HANDOFF_COMMAND, HANDOFF_NOTICE, REPORT_HANDOFF, REPORT_UUID, type HandoffRequest, type ReportBatch,
	openFrame, protect, reportBindingKey, reportOrigin, REPORT_ORIGIN, REPORT_PROBE, REPORT_PROMPT,
	type ReportAnswer, type ReportHello, type ReportOrigin, type ReportOwner, type ReportReady, type ReportReceipt,
} from "./protocol.ts";

/** Only a fresh, committed claim may advance live activity. Notification
 * remains deferred until the existing task handoff or idle confirmation. */
export interface LiveReport {
	terminal: TerminalReport;
	wake(): void;
}

/** Single synchronous collection attempt. Never carried over to recovery. */
export interface DeliveryCheck {
	readonly reportId: string;
	warn: boolean;
}

export interface ReportDispatchOwner extends ReportOwner {
	inbox: ReportInbox;
	receiveReport?(identity: ReportIdentity, boundary: TerminalReport["boundary"]): LiveReport | undefined;
	/** Managed launches require both the actual RPC file and the independent child pin. */
	archive?: string;
	sessionFile?: string;
	attached?(): boolean;
	/** A lifecycle edge, never evidence of eligibility or an instruction to issue. */
	observeHandoff?(change: (pause: boolean) => void): void;
	/** Optional on a retained v2 owner. Capture at dispatch, not at the later ACK. */
	captureOriginBranch?(): (() => boolean) | undefined;
	/** Lease, manager generation, client and original worker session. */
	current(): boolean;
}

/** One launch and one binding only. The remote command fence may go away
 * before a queued object is taken. Retain just the identity, never a second
 * prompt copy or a per-task secret in the remote command table. */
export class ReportDispatch {
	readonly #hello: ReportHello;
	#key: Buffer;
	readonly #pending = new Map<string, { identity: ReportIdentity; branch?: () => boolean; witness?: ReportSettlement }>();
	#origins = false;
	#handoff = false;
	#turn = 0;
	#desk?: ContinuationDesk;
	#waiting?: { batch: ReportBatch; blocked: boolean };
	#lastRequest = 0;
	#origin?: {
		value: ReportOrigin;
		branch: () => boolean;
		reportId: string;
		settled: boolean;
		witness?: ReportSettlement;
		// false rules out this registration after an answer attempt or continuation.
		parkedAsk?: false | (() => void);
	};
	#phase: "opening" | "proved" | "active" | "invalid" = "opening";
	#task?: string;
	#starting?: string;
	#active?: ReportIdentity;
	#previous?: { identity: ReportIdentity; boundary: TerminalReport["boundary"] };

	constructor(
		private readonly owner: ReportDispatchOwner,
		instanceId: string,
		launch: Buffer,
		private readonly current: () => boolean,
		private readonly channel?: HandoffChannel,
	) {
		const { workerId, mainSessionId, sessionId, storageKey } = owner;
		this.#hello = { workerId, mainSessionId, sessionId, storageKey, instanceId, challenge: randomUUID(), archive: owner.archive };
		if (owner.archive && owner.captureOriginBranch && owner.attached && owner.receiveReport) {
			this.#hello.origin = REPORT_ORIGIN;
			if (channel && typeof owner.inbox.registerLive === "function") this.#hello.handoff = REPORT_HANDOFF;
		}
		this.#key = reportBindingKey(launch, this.#hello);
	}

	private check(dispatch = false) {
		if (this.#phase === "invalid" || !this.current() || !this.owner.current()) {
			this.invalidate();
			throw new Error("Worker report binding changed.");
		}
		if (dispatch && this.owner.attached?.() === false) throw new Error("Worker report foreground is detached.");
	}

	async negotiate(launch: Buffer, send: (command: object) => Promise<unknown>): Promise<boolean> {
		this.check();
		const state = await send({ type: "get_state", [REPORT_PROBE]: protect(launch, "open", this.#hello) });
		this.check();
		if ((state as { sessionId?: unknown })?.sessionId !== this.#hello.sessionId) throw new Error("Worker report session changed.");
		// Pi replies after processing the complete get_state line. A legacy
		// reader ignores the optional field; no prompt or grant was sent.
		if (this.#phase === "opening") return false;
		if (this.#phase !== "proved" || (this.owner.archive &&
			(state as { sessionFile?: unknown }).sessionFile !== this.owner.sessionFile)) {
			this.invalidate();
			throw new Error("Unverified report negotiation.");
		}
		this.#phase = "active";
		if (this.supportsHandoff) this.owner.observeHandoff?.(pause => this.handoffChanged(pause));
		return true;
	}

	get task(): string | undefined { return this.#phase === "active" ? this.#task : undefined; }

	get supportsOrigins(): boolean { return this.#phase === "active" && this.#origins; }

	get supportsHandoff(): boolean { return this.supportsOrigins && this.#handoff; }

	/** Retain one selector only until grant publication. The worker still
	 * owns the original membership. Re-enter the normal challenge, never
	 * replay a verification, a grant or a take, even if a write failed. */
	private handoffChanged(pause = false) {
		const waiting = this.#waiting;
		if (!waiting || !this.#desk || !this.supportsHandoff) return;
		if (pause) {
			waiting.blocked = true;
			this.#desk.pause();
		} else if (waiting.blocked) {
			try {
				this.check(true);
				this.#desk.receive({ ...waiting.batch, kind: "request" });
			} catch { /* A detached or retired owner has no authority to resume. */ }
		}
	}

	/** A previous continuation can still be settling when the next request
	 * arrives. The desk then rejects it before even consulting eligible().
	 * Remember only a fresh authenticated selector, never the incoming frame.
	 * The high-water mark also fences duplicates after withdrawal or write. */
	private observeRequest(request: HandoffRequest) {
		if (!this.owner.observeHandoff || (request.kind !== "request" && request.kind !== "withdraw")) return;
		const origin = this.selectOrigin(request.origin);
		const { sequence, batchId, previous } = request;
		if (!origin || previous !== origin.reportId || !Number.isSafeInteger(sequence) ||
			typeof batchId !== "string" || !REPORT_UUID.test(batchId)) return;
		if (request.kind === "withdraw") {
			const batch = this.#waiting?.batch;
			if (batch?.sequence === sequence && batch.batchId === batchId) this.#waiting = undefined;
		} else if (sequence > this.#lastRequest) {
			this.#lastRequest = sequence;
			this.#waiting = { batch: { origin: origin.value, previous, sequence, batchId }, blocked: true };
		}
	}

	private openDesk() {
		const channel = this.channel!;
		return new ContinuationDesk({
			inbox: this.owner.inbox,
			eligible: (batch, taking, accepted) => {
				const origin = this.#origin;
				if (!origin) return false;
				const state = this.matchOrigin(batch.origin);
				let ready = false;
				try { ready = !this.#pending.size && !this.#starting && channel.ready(taking); }
				catch { /* A busy manager can only deny. */ }
				const waiting = this.#waiting;
				if (!taking && waiting && waiting.batch.batchId === batch.batchId &&
					waiting.batch.sequence === batch.sequence && (!ready || state !== "settled")) {
					waiting.blocked = true;
				}
				if (!ready) return false;
				return accepted !== undefined
					? state === "active" && origin.reportId === accepted && this.#task === accepted && !origin.witness?.boundary
					: state === "settled" && origin.reportId === batch.previous && origin.witness?.boundary === "settled";
			},
			accept: (identity, witness) => {
				// The task survives. Its old settlement does not. Only a real
				// continuation take can replace the active report cursor.
				const origin = this.#origin!;
				origin.witness?.dispose();
				origin.reportId = identity.reportId;
				origin.parkedAsk = undefined;
				origin.witness = witness;
				origin.settled = false;
				this.#active = identity;
				this.#task = identity.reportId;
			},
			send: reply => {
				if (reply.kind === "grant") this.#waiting = undefined;
				if (reply.kind === "verify" && this.#waiting?.batch.batchId === reply.batchId) this.#waiting.blocked = false;
				let frame: string;
				try { frame = protect(this.#key, "handoff:down", reply); }
				catch { return "unwritten"; }
				return channel.write(JSON.stringify({ type: HANDOFF_COMMAND, frame }) + "\n");
			},
		});
	}

	/** Capture only the current registration (possibly R2), never just the
	 * logical task's first report. The ordinary started ACK can clear #active. */
	parkedAsk(reportId: string): void {
		const origin = this.#origin;
		const identity = this.#active;
		if (!this.supportsHandoff || !origin?.witness || origin.witness.boundary || origin.settled ||
			origin.parkedAsk !== undefined || origin.reportId !== reportId || this.#task !== reportId ||
			identity?.reportId !== reportId || this.#starting || this.#pending.size) return;
		origin.parkedAsk = false;
		try {
			if (this.current() && this.owner.current() && this.owner.attached?.() && origin.branch()) {
				origin.parkedAsk = this.owner.inbox.watchParkedAsk(identity) ?? false;
			}
		} catch { /* Missing evidence only costs a continued poll. */ }
	}

	excludeParkedAsk(): void {
		if (this.#origin) this.#origin.parkedAsk = false;
	}

	/** Called on an authenticated ordinary take, before pruning requests or
	 * disposing the old witness. A gap or competing start is inconclusive. */
	private displaceParkedAsk(receipt: Exclude<ReportReceipt, { kind: "branch" }>): void {
		const old = this.#origin;
		if (!old?.parkedAsk || !old.witness || old.witness.boundary || old.settled ||
			this.#previous?.identity.reportId !== old.reportId) return;
		if (receipt.turn !== this.#turn + 1 || this.#starting !== receipt.id || this.#pending.size !== 1 ||
			receipt.drainedThrough !== Number(receipt.id.slice(4)) || receipt.taskId === old.value.taskId ||
			receipt.reportId === old.reportId || receipt.reportId === old.value.firstReportId) return;

		const next = this.#pending.get(receipt.id);
		if (!next?.witness || next.witness.boundary) return;
		try {
			if (this.owner.attached?.() && next.branch?.() && old.branch()) old.parkedAsk();
		} catch { /* An inconclusive mailbox must not invalidate the new take. */ }
	}

	private retireOrigin() {
		this.#waiting = undefined;
		this.#lastRequest = 0;
		this.#desk?.dispose();
		this.#desk = undefined;
		this.#origin?.witness?.dispose();
		this.#origin = undefined;
	}

	private forget(id: string) {
		this.#pending.get(id)?.witness?.dispose();
		this.#pending.delete(id);
		if (id === this.#starting) this.#starting = undefined;
	}

	private retireBinding() {
		this.retireOrigin();
		for (const id of this.#pending.keys()) this.forget(id);
	}

	private selectOrigin(value: ReportOrigin) {
		const origin = this.#origin;
		if (!this.supportsOrigins || !origin) return;
		const expected = origin.value;
		if (value.taskId !== expected.taskId || value.firstReportId !== expected.firstReportId ||
			value.workerId !== expected.workerId || value.instanceId !== expected.instanceId ||
			value.storageKey !== expected.storageKey || value.mainSessionId !== expected.mainSessionId ||
			value.sessionId !== expected.sessionId) return;
		return origin;
	}

	/** Match both independently held selectors. The ordinary task cursor can
	 * disappear at started(B); only taken(B) displaces the logical origin.
	 * A detached foreground retains its evidence but cannot use it. */
	matchOrigin(value: ReportOrigin): "active" | "settled" | undefined {
		const origin = this.selectOrigin(value);
		if (!origin) return;
		try {
			this.check();
			if (!this.owner.attached?.()) return;
			if (!origin.branch()) {
				if (this.#handoff) this.retireOrigin();
				return;
			}
			const settled = this.#handoff ? origin.witness?.boundary === "settled" : origin.settled;
			return settled ? "settled" : "active";
		} catch { return; }
	}

	invalidate() {
		this.#phase = "invalid";
		this.retireBinding();
	}

	/** A new ordinary preflight is negative evidence only: the old task
	 * can no longer update the next run, even if that run's take is lost.
	 * Ask replies, management commands and continuations have no new grant.
	 * Neither this ACK nor a missing take can cancel the durable ticket. */
	started(id: string): void {
		if (this.#phase !== "active" || !this.#pending.has(id)) return;
		if (this.#starting && !this.#handoff) this.forget(this.#starting);
		this.#starting = id;
		if (this.#active) this.#previous = { identity: this.#active, boundary: "settled" };
		this.#active = undefined;
		this.#task = undefined;
	}

	/** The authenticated take of B precedes the follow-up boundary for A.
	 * Keep only those two original identities, never select by a hint from
	 * stdout. Older, unconfirmed registrations stay with the original inbox. */
	collect(cursor: "previous" | "settled", delivery?: DeliveryCheck): LiveReport | undefined {
		const target = cursor === "previous" ? this.#previous : this.#active && {
			identity: this.#active, boundary: "settled" as const,
		};
		if (!target || this.#phase !== "active" || !this.owner.receiveReport) return;
		try {
			this.check();
			const report = this.owner.receiveReport(target.identity, target.boundary);
			if (report) {
				// Only the original inbox's successful claim proves settlement.
				// A previous cursor can still refer to A after started(B).
				if (this.#origins && target.boundary === "settled" && report.terminal.boundary === "settled") {
					const { reportId } = target.identity;
					// Closing R1 does not depend on retaining a usable branch proof.
					if (this.#task === reportId) this.#task = undefined;
					if (this.#origin?.reportId === reportId) this.#origin.settled = true;
				}
				this.#previous = undefined;
				if (cursor === "settled") this.#active = undefined;
			} else if (cursor === "settled" && delivery?.reportId === target.identity.reportId) {
				// Never run on a thrown receive, a previous ticket or a recovery probe.
				// An RPC hint selects nothing: the original active cursor must agree.
				// The same registration may already own a wait, answer attempt,
				// retry or compaction, even if the transient activity flags have reset.
				const origin = this.#origin;
				if (this.supportsHandoff && this.#active === target.identity && origin?.witness &&
					!origin.settled && !origin.witness.boundary && origin.reportId === delivery.reportId &&
					this.#task === delivery.reportId && origin.parkedAsk === undefined &&
					!this.#pending.size && !this.#starting && !this.#waiting &&
					this.owner.attached?.() && origin.branch()) {
					delivery.warn = this.owner.inbox.claimDeliveryWarning(target.identity);
				}
			}
			return report;
		} catch {
			// An unreadable or incomplete mailbox is not a failed model call.
			// Preserve the durable ticket; never fall back to the RPC body.
			return;
		}
	}

	/** An upgraded probe carries its proof in that very get_state response.
	 * Losing a preceding notice cannot turn a protected worker into a legacy one. */
	prove(id: string, encoded: unknown) {
		try {
			const proof = openFrame(this.#key, "ready:" + id, encoded) as ReportReady;
			if (this.#phase !== "opening" || proof.ready !== true || proof.archive !== this.#hello.archive) throw new Error();
			if (proof.origin !== undefined && (proof.origin !== REPORT_ORIGIN || !this.#hello.origin)) throw new Error();
			this.#origins = proof.origin === REPORT_ORIGIN;
			if (proof.handoff !== undefined && (!this.#origins || !this.#hello.handoff || proof.handoff !== REPORT_HANDOFF)) {
				throw new Error();
			}
			this.#handoff = proof.handoff === REPORT_HANDOFF;
			this.#phase = "proved";
		} catch { this.invalidate(); }
	}

	receive(encoded: string) {
		if (encoded.startsWith(HANDOFF_NOTICE)) {
			// Late controls (including from a retired branch) are never ordinary
			// receipts. They cannot invalidate the unrelated prompt reader.
			try {
				this.check();
				if (this.supportsHandoff && this.#desk) {
					const request = openFrame(this.#key, "handoff:up", encoded.slice(HANDOFF_NOTICE.length)) as HandoffRequest;
					this.observeRequest(request);
					this.#desk.receive(request);
				}
			} catch { /* No fallback, cancellation or replay on unknown delivery. */ }
			return;
		}
		try {
			this.check();
			const receipt = openFrame(this.#key, "receipt", encoded) as ReportReceipt;
			if (this.#phase !== "active") throw new Error();
			if (receipt.kind === "branch") {
				// The existing channel authenticates a fresh branch, not a replay
				// of a prompt sealed before navigation. Unknown tickets stay on disk.
				if (!receipt.challenge) throw new Error();
				this.#key = reportBindingKey(this.#key, { ...this.#hello, challenge: receipt.challenge });
				this.retireBinding();
				this.#task = undefined;
				this.#starting = undefined;
				this.#active = undefined;
				this.#previous = undefined;
				return;
			}
			const pending = this.#pending.get(receipt.id);
			if (!pending) return; // Duplicate or already retired; never reopen a ticket.
			const { identity, branch, witness } = pending;
			if (identity.reportId !== receipt.reportId) throw new Error();
			if (receipt.kind === "taken") {
				if (this.#origins) {
					const { taskId } = receipt;
					if (typeof taskId !== "string" || !REPORT_UUID.test(taskId) || taskId === identity.reportId) throw new Error();
					if (this.#handoff) {
						if (!Number.isSafeInteger(receipt.turn) || !receipt.turn || receipt.turn < 1) throw new Error();
						if (receipt.turn <= this.#turn) return this.forget(receipt.id);
						this.displaceParkedAsk(receipt);
						this.#turn = receipt.turn;
						const drained = receipt.drainedThrough;
						if (drained !== undefined && Number.isSafeInteger(drained)) {
							// A lost take/withdrawal must not fence every later task.
							// The worker explicitly attests an empty reservation set;
							// never infer a take or a settlement from this watermark.
							for (const id of this.#pending.keys()) {
								if (id !== receipt.id && Number(id.slice(4)) <= drained) this.forget(id);
							}
						}
					}
					this.retireOrigin();
					if (branch) {
						this.#origin = { value: reportOrigin(identity, taskId), branch, reportId: identity.reportId, witness, settled: false };
						if (this.#handoff) this.#desk = this.openDesk();
						pending.witness = undefined; // Ownership moved to the exact take.
					}
				} else if (receipt.taskId !== undefined) throw new Error();
				// A missing take for a previously started run must not move the
				// cursor backwards if that old frame appears after this one.
				if (this.#starting && this.#starting !== receipt.id && !this.#handoff) this.forget(this.#starting);
				if (this.#starting && this.#starting !== receipt.id) {
					// A delayed take can prove origin without attaching an older
					// report to the new run already fenced by started(B).
					this.#previous = { identity, boundary: "settled" };
				} else {
					if (this.#active) this.#previous = { identity: this.#active, boundary: "followUp" };
					this.#active = identity;
					this.#task = identity.reportId;
				}
			} else if (receipt.kind === "unused" || receipt.kind === "withdrawn") this.owner.inbox.cancelUndispatched(identity);
			else throw new Error();
			this.forget(receipt.id);
			if (receipt.kind !== "taken") this.handoffChanged();
		} catch { this.invalidate(); }
	}

	/** Called only after the ordinary RPC guards, with the real request ID.
	 * A steer may start when it reaches Pi. Reserve provisionally and release
	 * only on proof that it actually joined another run as a steering object. */
	prepare(id: string, command: Record<string, unknown>, resume?: ReportAnswer) {
		this.check(true);
		const { message, streamingBehavior } = command;
		if (this.#phase !== "active" || typeof message !== "string" ||
			(streamingBehavior !== "steer" && streamingBehavior !== "followUp")) throw new Error("Report dispatch is not ready.");
		if (resume !== undefined && (!resume?.questionId || resume.reportId !== this.#task || streamingBehavior !== "steer")) {
			throw new Error("The original report task is not active.");
		}
		if (resume) this.excludeParkedAsk();
		const { workerId, sessionId, instanceId, storageKey, mainSessionId } = this.#hello;
		const binding = { workerId, sessionId, instanceId };
		const live = resume === undefined && this.#handoff ? this.owner.inbox.registerLive(binding) : undefined;
		const grant = resume !== undefined ? undefined : this.#handoff ? live!.grant : this.owner.inbox.register(binding);
		const cancel = () => {
			live?.witness.dispose();
			this.forget(id);
			if (grant) this.owner.inbox.cancelUndispatched(grant.identity);
		};
		try {
			this.check(true);
			if (grant && (grant.identity.storageKey !== storageKey || grant.identity.mainSessionId !== mainSessionId ||
				grant.identity.sessionId !== sessionId || grant.identity.workerId !== workerId || grant.identity.instanceId !== instanceId)) {
				throw new Error("Wrong foreground report owner.");
			}
			const frame = protect(this.#key, id, { message, streamingBehavior, grant, resume });
			if (grant) {
				let branch: (() => boolean) | undefined;
				if (this.#origins) {
					try { branch = this.owner.captureOriginBranch?.(); }
					catch { /* Missing branch evidence cannot grant a continuation or break R1. */ }
				}
				if (this.#waiting) this.handoffChanged(true);
				else this.#desk?.pause();
				this.#pending.set(id, { identity: grant.identity, branch, witness: live?.witness });
			}
			return { line: JSON.stringify({ type: REPORT_PROMPT, id, frame }) + "\n", cancel };
		} catch {
			cancel();
			throw new Error("Report dispatch could not be prepared.");
		}
	}
}
