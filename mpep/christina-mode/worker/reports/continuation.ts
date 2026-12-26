import { randomUUID } from "node:crypto";
import type { SubagentSource } from "../../../shared/subagent-continuation.ts";
import type { ReportInbox, ReportSettlement } from "../../storage/report-handoff.ts";
import type { ReportGrant, ReportIdentity } from "../../storage/report-mailbox.ts";
import type { ReportAssignment } from "./emission.ts";
import { REPORT_UUID, type HandoffReply, type HandoffRequest, type ReportBatch, type ReportOrigin } from "./protocol.ts";

export interface HandoffChannel {
	/** A take may follow agent_start. A new offer may not. */
	ready(taking: boolean): boolean;
	/** Only an explicit refusal BEFORE entering write proves non-delivery. */
	write(line: string): "unwritten" | "attempted";
}

function sameBatch(a: ReportBatch, b: ReportBatch) {
	const x = a.origin;
	const y = b.origin;
	return a.sequence === b.sequence && a.batchId === b.batchId && a.previous === b.previous &&
		x.taskId === y.taskId && x.firstReportId === y.firstReportId && x.instanceId === y.instanceId &&
		x.mainSessionId === y.mainSessionId && x.sessionId === y.sessionId &&
		x.workerId === y.workerId && x.storageKey === y.storageKey;
}

function belongsTo(origin: ReportOrigin, identity: ReportIdentity) {
	return identity.storageKey === origin.storageKey && identity.workerId === origin.workerId &&
		identity.mainSessionId === origin.mainSessionId && identity.sessionId === origin.sessionId &&
		identity.instanceId === origin.instanceId && identity.reportId !== origin.firstReportId;
}

type Offer = { batch: ReportBatch; challenge: string };
type Issued = Offer & { identity: ReportIdentity; witness: ReportSettlement; taken: boolean };

/** One desk per live logical task. No prompt fences, timers or retransmission
 * jobs. Retain only the current offer or its issued read-only identity. */
export class ContinuationDesk {
	private offer?: Offer;
	private issued?: Issued;
	private revision = 0;
	private sequence = 0;

	constructor(private readonly port: {
		inbox: ReportInbox;
		eligible(batch: ReportBatch, taking: boolean, accepted?: string): boolean;
		accept(identity: ReportIdentity, witness: ReportSettlement): void;
		send(reply: HandoffReply): ReturnType<HandoffChannel["write"]>;
	}) {}

	/** A stale validation cannot jump across a competing preflight. Only
	 * an explicit new request can ask the worker to validate again. */
	pause() {
		if (this.offer) {
			this.offer.challenge = randomUUID();
			this.revision++;
		}
	}

	dispose() {
		this.issued?.witness.dispose();
		this.issued = this.offer = undefined;
	}

	receive(frame: HandoffRequest) {
		const { sequence, batchId, origin, previous } = frame;
		if (!Number.isSafeInteger(sequence) || sequence < 1 || typeof batchId !== "string" ||
			!REPORT_UUID.test(batchId)) return;
		const issued = this.issued;
		if (frame.kind === "withdraw") {
			// This stops a delayed verification, not an in-flight write. A grant
			// needs its own exact unused receipt before it can be cancelled.
			if (this.offer && sameBatch(this.offer.batch, frame) && this.offer.challenge === frame.challenge) {
				this.offer = undefined;
			}
			return;
		}
		if (frame.kind === "taken" || frame.kind === "unused") {
			if (!issued || !sameBatch(issued.batch, frame) || issued.identity.reportId !== frame.reportId ||
				issued.witness.boundary) return;
			if (frame.kind === "unused") {
				// The peer has irrevocably retired this exact unclaimed grant.
				if (!issued.taken) this.cancel(issued);
				return;
			}
			if (!this.port.eligible(frame, true, issued.taken ? frame.reportId : undefined)) return;
			if (!issued.taken) {
				issued.taken = true;
				this.port.accept(issued.identity, issued.witness);
			}
			// A duplicate take may confirm the same live assignment, never
			// allocate another one or reopen a retired write cursor.
			this.port.send({ ...issued.batch, kind: "confirmed", reportId: frame.reportId });
			return;
		}

		if (issued && (!issued.taken || issued.witness.boundary !== "settled")) return;
		if (!this.port.eligible(frame, false)) {
			if (this.offer && sameBatch(this.offer.batch, frame)) this.pause();
			return;
		}
		if (frame.kind === "request") {
			if (sequence < this.sequence) return;
			if (sequence > this.sequence) {
				this.sequence = sequence;
				this.offer = { batch: { sequence, batchId, origin, previous }, challenge: randomUUID() };
			}
			if (this.offer && sameBatch(this.offer.batch, frame)) {
				this.port.send({ ...this.offer.batch, kind: "verify", challenge: this.offer.challenge, revision: this.revision });
			}
			return;
		}
		const offer = this.offer;
		if (frame.kind !== "verified" || !offer || !sameBatch(offer.batch, frame) || offer.challenge !== frame.challenge) return;
		this.offer = undefined;
		const { workerId, sessionId, instanceId } = origin;
		const { grant, witness } = this.port.inbox.registerLive({ workerId, sessionId, instanceId });
		const { identity } = grant;
		const next = this.issued = { ...offer, identity, witness, taken: false };
		// Registration may synchronously notify the original recovery observer.
		// Revalidate before sending; install the fence before any pipe re-entry.
		if (!belongsTo(origin, identity) || identity.reportId === previous || !this.port.eligible(frame, false) ||
			this.port.send({ ...offer.batch, kind: "grant", challenge: offer.challenge, grant }) === "unwritten") {
			this.cancel(next);
		}
	}

	private cancel(issued: Issued) {
		if (this.issued !== issued || issued.taken) return;
		this.issued = undefined;
		issued.witness.dispose();
		this.port.inbox.cancelUndispatched(issued.identity);
	}
}

type Source = { origin: ReportOrigin; child: SubagentSource; active: boolean };
type Member = { guard: object; source: SubagentSource };
type Candidate = {
	batch: ReportBatch;
	members: Member[];
	revision: number;
	challenge?: string;
	assignment?: ReportAssignment;
	message?: WeakRef<object>;
	observer?: () => void;
	taken: boolean;
	confirmed: boolean;
};

/** Private adapter for the next queue boundary. Neither possession of a
 * handle nor preparation of a message is a take or a writing capability. */
export interface ContinuationHandle {
	/** Passive local notification only. Recheck via arm/claim, not the callback. */
	onChange(observer: () => void): () => void;
	arm(message: object): boolean;
	taken(message: object): boolean;
	claim(message: object): ReportAssignment | undefined;
	withdraw(): void;
}

export class WorkerContinuations {
	private sequence = 0;
	private pending?: Candidate;
	private withdrawn?: Offer;
	private readonly consumed = new WeakSet<object>();

	constructor(private readonly port: {
		read(guard: object): Source | undefined;
		ready(taking: boolean): boolean;
		previous(): string | undefined;
		inspect(grant: ReportGrant): ReportAssignment;
		accept(assignment: ReportAssignment): void;
		send(frame: HandoffRequest): void;
	}) {}

	/** Entries come only from the original private reader. The nonce names
	 * this fixed ordered set, not a mutable list supplied by the caller. */
	request(guards: readonly object[]): ContinuationHandle | undefined {
		const previous = this.port.previous();
		if (!previous || !guards.length || !this.port.ready(false)) return;
		const members: Member[] = [];
		const tokens = new Set<object>();
		let origin: ReportOrigin | undefined;
		for (const guard of guards) {
			const result = this.port.read(guard);
			if (!result || result.active || (origin && origin !== result.origin)) return;
			origin = result.origin;
			const { child } = result;
			if (this.consumed.has(child.token) || tokens.has(child.token)) return;
			tokens.add(child.token);
			members.push({ guard, source: child });
		}
		if (!origin) return;
		let candidate = this.pending;
		if (candidate) {
			const pinned = candidate.members;
			if (candidate.taken || pinned.length !== members.length ||
				!members.every(({ guard, source }, i) => guard === pinned[i].guard && source === pinned[i].source)) return;
		} else {
			candidate = this.pending = {
				batch: { origin, previous, sequence: ++this.sequence, batchId: randomUUID() },
				members, revision: -1, taken: false, confirmed: false,
			};
		}
		if (!candidate.assignment) this.port.send({ ...candidate.batch, kind: "request" });
		return this.handle(candidate.batch.batchId);
	}

	private valid(candidate: Candidate, taking: boolean) {
		return this.pending === candidate && this.port.ready(taking) && this.sourcesCurrent(candidate);
	}

	private sourcesCurrent(candidate: Candidate) {
		if (this.port.previous() !== candidate.batch.previous) return false;
		return candidate.members.every(({ guard, source }) => {
			const result = this.port.read(guard);
			return result?.origin === candidate.batch.origin && !result.active && result.child === source;
		});
	}

	receive(reply: HandoffReply) {
		// A local withdrawal can cross an already written grant. Keep only
		// that offer's selectors, never its sources, message or capability.
		const withdrawn = this.withdrawn;
		if (withdrawn && reply.kind === "grant" && sameBatch(withdrawn.batch, reply) &&
			reply.challenge === withdrawn.challenge) {
			const { identity } = this.port.inspect(reply.grant);
			if (!belongsTo(withdrawn.batch.origin, identity) || identity.reportId === withdrawn.batch.previous) return;
			this.withdrawn = undefined;
			this.port.send({ ...withdrawn.batch, kind: "unused", reportId: identity.reportId });
			return;
		}
		const candidate = this.pending;
		if (!candidate || !sameBatch(candidate.batch, reply)) return;
		if (reply.kind === "confirmed") {
			if (candidate.taken && !candidate.confirmed && candidate.assignment?.identity.reportId === reply.reportId &&
				this.valid(candidate, true)) {
				candidate.confirmed = true;
				candidate.observer?.();
			}
			return;
		}
		if (candidate.assignment || typeof reply.challenge !== "string" || !REPORT_UUID.test(reply.challenge)) return;
		if (reply.kind === "verify" && this.valid(candidate, false)) {
			// An old challenge arriving after a fresh one must not displace
			// the proof for an already-issued grant still in transit.
			if (!Number.isSafeInteger(reply.revision) || reply.revision < 0 || reply.revision < candidate.revision ||
				(reply.revision === candidate.revision && candidate.challenge !== reply.challenge)) return;
			candidate.revision = reply.revision;
			candidate.challenge = reply.challenge;
			this.port.send({ ...candidate.batch, kind: "verified", challenge: reply.challenge });
		} else if (reply.kind === "grant" && candidate.challenge === reply.challenge) {
			const assignment = this.port.inspect(reply.grant);
			if (!belongsTo(candidate.batch.origin, assignment.identity) || assignment.identity.reportId === candidate.batch.previous) return;
			candidate.assignment = assignment;
			if (!this.sourcesCurrent(candidate)) return this.retire(true);
			candidate.observer?.();
			// Never launch here. A concurrent ordinary preflight can hold this
			// offer until its withdrawal; a real replacement will retire it.
		}
	}

	private handle(id: string): ContinuationHandle {
		// Do not let a retained handle keep an obsolete assignment alive.
		const current = () => this.pending?.batch.batchId === id ? this.pending : undefined;
		const usable = (taking: boolean) => {
			const candidate = current();
			try {
				if (!candidate?.assignment || !this.valid(candidate, taking)) return;
				this.port.inspect(candidate.assignment.grant);
				return candidate;
			} catch { return; }
		};
		return Object.freeze({
			onChange: (observer: () => void) => {
				const candidate = current();
				if (candidate) {
					candidate.observer = observer;
					if (candidate.assignment) observer();
				}
				return () => {
					const live = current();
					if (live?.observer === observer) live.observer = undefined;
				};
			},
			arm: (message: object) => {
				const candidate = usable(false);
				if (!candidate || candidate.taken || Reflect.get(message, "role") !== "custom" ||
					(candidate.message && candidate.message.deref() !== message)) return false;
				candidate.message = new WeakRef(message);
				return true;
			},
			taken: (message: object) => {
				const candidate = usable(true);
				if (!candidate?.assignment || candidate.taken || candidate.message?.deref() !== message ||
					Reflect.get(message, "role") !== "custom") return false;
				candidate.taken = true;
				for (const { source } of candidate.members) this.consumed.add(source.token);
				this.port.send({ ...candidate.batch, kind: "taken", reportId: candidate.assignment.identity.reportId });
				return true;
			},
			claim: (message: object) => {
				const candidate = usable(true);
				if (!candidate?.confirmed || !candidate.assignment || candidate.message?.deref() !== message ||
					Reflect.get(message, "role") !== "custom") return;
				this.pending = undefined;
				this.port.accept(candidate.assignment);
				return candidate.assignment;
			},
			withdraw: () => {
				const candidate = current();
				if (!candidate || candidate.taken) return;
				const { batch, challenge } = candidate;
				this.retire(true);
				if (challenge && !candidate.assignment) {
					this.withdrawn = { batch, challenge };
					this.port.send({ ...batch, kind: "withdraw", challenge });
				}
			},
		});
	}

	retire(withdraw = false) {
		this.withdrawn = undefined;
		const candidate = this.pending;
		this.pending = undefined;
		if (withdraw && candidate?.assignment && !candidate.taken) {
			this.port.send({ ...candidate.batch, kind: "unused", reportId: candidate.assignment.identity.reportId });
		}
	}
}
