import { randomUUID } from "node:crypto";
import type { ReportInbox } from "../../storage/report-handoff.ts";
import type { ReportIdentity, TerminalReport } from "../../storage/report-mailbox.ts";
import {
	openFrame, protect, reportBindingKey, reportOrigin, REPORT_ORIGIN, REPORT_PROBE, REPORT_PROMPT,
	type ReportAnswer, type ReportHello, type ReportOrigin, type ReportOwner, type ReportReady, type ReportReceipt,
} from "./protocol.ts";

const TASK_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Only a fresh, committed claim may advance live activity. Notification
 * remains deferred until the existing task handoff or idle confirmation. */
export interface LiveReport {
	terminal: TerminalReport;
	wake(): void;
}

export interface ReportDispatchOwner extends ReportOwner {
	inbox: ReportInbox;
	receiveReport?(identity: ReportIdentity, boundary: TerminalReport["boundary"]): LiveReport | undefined;
	/** Managed launches require both the actual RPC file and the independent child pin. */
	archive?: string;
	sessionFile?: string;
	attached?(): boolean;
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
	readonly #pending = new Map<string, { identity: ReportIdentity; branch?: () => boolean }>();
	#origins = false;
	#origin?: { value: ReportOrigin; branch: () => boolean; settled: boolean };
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
	) {
		const { workerId, mainSessionId, sessionId, storageKey } = owner;
		this.#hello = { workerId, mainSessionId, sessionId, storageKey, instanceId, challenge: randomUUID(), archive: owner.archive };
		if (owner.archive && owner.captureOriginBranch && owner.attached && owner.receiveReport) {
			this.#hello.origin = REPORT_ORIGIN;
		}
		this.#key = reportBindingKey(launch, this.#hello);
	}

	private check(dispatch = false) {
		if (this.#phase === "invalid" || !this.current() || !this.owner.current()) {
			this.#phase = "invalid";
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
		return true;
	}

	get task(): string | undefined { return this.#phase === "active" ? this.#task : undefined; }

	get supportsOrigins(): boolean { return this.#phase === "active" && this.#origins; }

	/** Match both independently held selectors. The ordinary task cursor can
	 * disappear at started(B); only taken(B) displaces the logical origin.
	 * A detached foreground retains its evidence but cannot use it. */
	matchOrigin(value: ReportOrigin): "active" | "settled" | undefined {
		const origin = this.#origin;
		if (!this.supportsOrigins || !origin) return;
		const expected = origin.value;
		if (value.taskId !== expected.taskId || value.firstReportId !== expected.firstReportId ||
			value.workerId !== expected.workerId || value.instanceId !== expected.instanceId ||
			value.storageKey !== expected.storageKey || value.mainSessionId !== expected.mainSessionId ||
			value.sessionId !== expected.sessionId) return;
		try {
			this.check();
			if (!this.owner.attached?.() || !origin.branch()) return;
			return origin.settled ? "settled" : "active";
		} catch { return; }
	}

	invalidate() { this.#phase = "invalid"; this.#origin = undefined; }

	/** A new ordinary preflight is negative evidence only: the old task
	 * can no longer update the next run, even if that run's take is lost.
	 * Ask replies, management commands and continuations have no new grant.
	 * Neither this ACK nor a missing take can cancel the durable ticket. */
	started(id: string): void {
		if (this.#phase !== "active" || !this.#pending.has(id)) return;
		if (this.#starting) this.#pending.delete(this.#starting);
		this.#starting = id;
		if (this.#active) this.#previous = { identity: this.#active, boundary: "settled" };
		this.#active = undefined;
		this.#task = undefined;
	}

	/** The authenticated take of B precedes the follow-up boundary for A.
	 * Keep only those two original identities, never select by a hint from
	 * stdout. Older, unconfirmed registrations stay with the original inbox. */
	collect(cursor: "previous" | "settled"): LiveReport | undefined {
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
					if (this.#origin?.value.firstReportId === reportId) this.#origin.settled = true;
				}
				this.#previous = undefined;
				if (cursor === "settled") this.#active = undefined;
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
			this.#phase = "proved";
		} catch { this.#phase = "invalid"; }
	}

	receive(encoded: string) {
		try {
			this.check();
			const receipt = openFrame(this.#key, "receipt", encoded) as ReportReceipt;
			if (this.#phase !== "active") throw new Error();
			if (receipt.kind === "branch") {
				// The existing channel authenticates a fresh branch, not a replay
				// of a prompt sealed before navigation. Unknown tickets stay on disk.
				if (!receipt.challenge) throw new Error();
				this.#key = reportBindingKey(this.#key, { ...this.#hello, challenge: receipt.challenge });
				this.#origin = undefined;
				this.#task = undefined;
				this.#starting = undefined;
				this.#active = undefined;
				this.#previous = undefined;
				this.#pending.clear();
				return;
			}
			const pending = this.#pending.get(receipt.id);
			if (!pending) return; // Duplicate or already retired; never reopen a ticket.
			const { identity, branch } = pending;
			if (identity.reportId !== receipt.reportId) throw new Error();
			if (receipt.kind === "taken") {
				if (this.#origins) {
					const { taskId } = receipt;
					if (typeof taskId !== "string" || !TASK_ID.test(taskId) || taskId === identity.reportId) throw new Error();
					this.#origin = branch ? { value: reportOrigin(identity, taskId), branch, settled: false } : undefined;
				} else if (receipt.taskId !== undefined) throw new Error();
				// A missing take for a previously started run must not move the
				// cursor backwards if that old frame appears after this one.
				if (this.#starting && this.#starting !== receipt.id) this.#pending.delete(this.#starting);
				this.#starting = undefined;
				if (this.#active) this.#previous = { identity: this.#active, boundary: "followUp" };
				this.#active = identity;
				this.#task = identity.reportId;
			} else if (receipt.kind === "unused" || receipt.kind === "withdrawn") this.owner.inbox.cancelUndispatched(identity);
			else throw new Error();
			this.#pending.delete(receipt.id);
		} catch { this.#phase = "invalid"; }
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
		const { workerId, sessionId, instanceId, storageKey, mainSessionId } = this.#hello;
		const grant = resume === undefined ? this.owner.inbox.register({ workerId, sessionId, instanceId }) : undefined;
		const cancel = () => {
			if (grant) this.owner.inbox.cancelUndispatched(grant.identity);
			this.#pending.delete(id);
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
				this.#pending.set(id, { identity: grant.identity, branch });
			}
			return { line: JSON.stringify({ type: REPORT_PROMPT, id, frame }) + "\n", cancel };
		} catch {
			cancel();
			throw new Error("Report dispatch could not be prepared.");
		}
	}
}
