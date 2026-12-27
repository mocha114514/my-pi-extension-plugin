import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { attachWorkerId, serializeChristinaJson, type ChristinaWorkerEventPayload } from "../protocol.ts";
import type { ChristinaRosterStore } from "../roster/store.ts";
import { ChristinaOutputStore, type WorkerOutputSummary } from "./output-store.ts";
import {
	commitReportFile, decodeReport, markReportReleased, reportBytes, reportPin, statReportPath, syncReportDirectory, withReportFile,
} from "./report-files.ts";
import {
	collectReport, inspectReportCandidate, mailboxFile, parkedAskSeal, reportIdentity, reportSlotPin,
	type ReportCandidate, type ReportGrant, type ReportIdentity, type TerminalReport,
} from "./report-mailbox.ts";
import { pinReportTranscript } from "./report-source.ts";
import { ChristinaUnreadEvents, type ChristinaUnreadEvent } from "./unread-events.ts";

type Owner = Pick<ReportIdentity, "storageKey" | "mainSessionId">;
type Binding = Pick<ReportIdentity, "workerId" | "sessionId" | "instanceId">;
type Notice = Extract<ChristinaWorkerEventPayload, {
	eventType: "worker_finished" | "worker_stopped_with_error" | "worker_aborted";
}>;

/** Only trusted foreground code supplies this pure formatter. The mailbox
 * cannot provide event names, actions, worker names or output identifiers. */
export type FormatReport = (terminal: TerminalReport, output?: WorkerOutputSummary) => Notice;

/** A write-ahead pointer to one Pi-generated entry. Never store the
 * wakeup body, a model response or a private capability here. */
export interface DeliveryProof {
	entryId: string;
	digest: string;
}

type Ticket = Omit<ReportGrant, "key" | "transcript">;
type Registration =
	| { state: "waiting"; grant: ReportGrant; outputId?: string }
	| { state: "receiving"; grant: ReportGrant; seal: string; outputId?: string }
	| { state: "received"; grant: Ticket; delivery?: DeliveryProof }
	| { state: "acknowledged" | "cancelled"; grant: Ticket };

type RecordFile = { file: string; pin: string; record: Registration };

function hash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Use the unread store's existing import receipts. They survive consumption
 * even if the owner dies before recording the final 'received' transition. */
function eventId(identity: ReportIdentity): string {
	return `handoff-${hash(JSON.stringify(["report-v1", reportIdentity(identity)]))}`;
}

function ticket({ version, identity, slotPin, filePin }: ReportGrant): Ticket {
	return { version, identity, slotPin, filePin };
}

type Outcome = {
	id: string;
	filePin: string;
	slotPin: string;
	boundary?: TerminalReport["boundary"];
	deliveryWarned?: boolean;
};

/** A pending observation has no grant, writer or result. The dispatch owns
 * its lifetime. A committed boundary can outlive ordinary receipt cleanup. */
function observeSettlement(pending: Map<string, Outcome>, { identity, filePin, slotPin }: Ticket) {
	const { reportId } = identity;
	const outcome: Outcome = { id: eventId(identity), filePin, slotPin };
	pending.set(reportId, outcome);
	return Object.freeze({
		get boundary() { return outcome.boundary; },
		dispose() {
			if (pending.get(reportId) === outcome) pending.delete(reportId);
			outcome.boundary = undefined;
		},
	});
}

export type ReportSettlement = ReturnType<typeof observeSettlement>;

/** Foreground only. All state is inside the original roster archive, including
 * for --no-session. A new lease can reopen it, but cannot adopt a different
 * physical slot, a new ephemeral key or another foreground's registration. */
export class ReportInbox {
	private readonly root: string;
	private readonly rootPin: string;
	private readonly outputs: ChristinaOutputStore;
	private readonly unread: ChristinaUnreadEvents;
	private readonly reservations = new Map<string, bigint>();
	private readonly settlements = new Map<string, Outcome>();
	private readonly receipts = new Map<string, ReportIdentity>();
	private indexed = false;
	private changed?: (reportId: string, removedEventId?: string) => void;
	private stopPolling?: (reportId: string) => void;

	constructor(private readonly roster: ChristinaRosterStore, private readonly owner: Owner) {
		this.root = roster.archiveDirectory;
		this.rootPin = reportPin(statReportPath(this.root), true);
		this.owner = { storageKey: owner.storageKey, mainSessionId: owner.mainSessionId };
		this.assertOwner();
		this.outputs = new ChristinaOutputStore(this.root);
		this.unread = ChristinaUnreadEvents.open(roster);
	}

	private assertOwner(): void {
		this.roster.assertOpen();
		if (this.roster.archiveDirectory !== this.root || path.basename(this.root) !== this.owner.storageKey ||
			reportPin(statReportPath(this.root), true) !== this.rootPin) throw new Error("Report archive changed.");
	}

	private slot(identity: ReportIdentity): string {
		this.assertOwner();
		const id = reportIdentity(identity);
		if (id.storageKey !== this.owner.storageKey || id.mainSessionId !== this.owner.mainSessionId) {
			throw new Error("Wrong foreground report owner.");
		}
		return path.join(this.root, "workers", id.workerId);
	}

	private verify(grant: Ticket): string {
		const slot = this.slot(grant.identity);
		if (grant.version !== 1 || grant.slotPin !== reportSlotPin(slot, grant.identity)) {
			throw new Error("Unsupported or replaced report binding.");
		}
		return slot;
	}

	private save(record: Registration, previous?: RecordFile): RecordFile {
		const file = path.join(this.root, `.report-${record.grant.identity.reportId}.json`);
		const json = JSON.stringify(record);
		if (Buffer.byteLength(json) > 16_000) throw new Error("Report registration too large.");
		commitReportFile(file, `${hash(json)}\n${json}`, () => this.verify(record.grant), previous?.pin);
		return { file, record, pin: reportPin(statReportPath(file)) };
	}

	private load(reportId: string, expected?: ReportIdentity): RecordFile | undefined {
		this.assertOwner();
		if (typeof reportId !== "string" || !/^[a-f0-9-]{36}$/.test(reportId)) throw new Error("Invalid report ID.");
		const file = path.join(this.root, `.report-${reportId}.json`);
		const info = statReportPath(file);
		if (!info) return;
		const pin = reportPin(info);
		const record = withReportFile(file, pin, false, (fd, size) => {
			if (size > 16_065) throw new Error("Invalid report registration size.");
			const raw = decodeReport(reportBytes(fd, 0, size));
			if (raw[64] !== "\n" || hash(raw.slice(65)) !== raw.slice(0, 64)) throw new Error("Damaged report registration.");
			return JSON.parse(raw.slice(65)) as Registration;
		});
		const actual = reportIdentity(record.grant.identity);
		if (actual.reportId !== reportId || (expected && JSON.stringify(actual) !== JSON.stringify(reportIdentity(expected))) ||
			!["waiting", "receiving", "received", "acknowledged", "cancelled"].includes(record.state)) {
			throw new Error("Report does not match its registration.");
		}
		this.verify(record.grant);
		if ((record.state === "waiting" || record.state === "receiving") && record.outputId !== undefined) {
			this.reserve(actual, record.outputId);
		}
		if (record.state === "received" || record.state === "acknowledged") {
			this.receipts.set(eventId(actual), actual);
		}
		return { file, record, pin };
	}

	private reserve(identity: ReportIdentity, outputId: string): void {
		if (typeof outputId !== "string" || !/^[0-9a-f]{16}-/.test(outputId) || outputId.slice(17) !== identity.reportId) {
			throw new Error("Invalid report destination.");
		}
		const sequence = BigInt("0x" + outputId.slice(0, 16));
		const { workerId } = identity;
		if (sequence > (this.reservations.get(workerId) ?? 0n)) this.reservations.set(workerId, sequence);
	}

	/** Rebuild from the original roster's private registrations only, once
	 * per owner. No mailbox bodies, transcripts or unrelated slots are read. */
	private ensureIndex(): void {
		this.assertOwner();
		if (this.indexed) return;
		for (const id of this.registeredIds()) {
			try { this.load(id); }
			catch (error) {
				// Invalid or foreign records cannot be claimed. An I/O failure
				// is different: never cache a partial ordering across a retry.
				if ((error as NodeJS.ErrnoException)?.code) throw error;
			}
		}
		this.assertOwner();
		this.indexed = true;
	}

	reservedThrough(workerId: string): bigint {
		this.ensureIndex();
		return this.reservations.get(workerId) ?? 0n;
	}

	/** Commit the registration before handing the grant to this one task. */
	register(binding: Binding, appendOnlySessionFile?: string): ReportGrant {
		const identity = reportIdentity({ ...binding, ...this.owner, reportId: randomUUID() });
		const slot = this.slot(identity);
		if (!this.roster.ids().includes(identity.workerId)) throw new Error("Unallocated report slot.");
		const slotPin = reportSlotPin(slot, identity);
		// Reserve before dispatch, not at collection. A late old instance
		// cannot take a newer output's position, even with identical clocks.
		const floor = this.reservedThrough(identity.workerId);
		const outputId = this.outputs.planReport(identity.workerId, identity.reportId, floor);
		const transcript = appendOnlySessionFile && pinReportTranscript(slot, identity.sessionId, appendOnlySessionFile);
		const file = mailboxFile(slot, identity);
		const fd = fs.openSync(file, "wx", 0o600);
		let filePin: string;
		try {
			filePin = reportPin(fs.fstatSync(fd, { bigint: true }));
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		syncReportDirectory(slot);
		const grant: ReportGrant = {
			version: 1, identity, filePin, slotPin, key: randomBytes(32).toString("hex"),
			...(transcript ? { transcript } : {}),
		};
		this.save({ state: "waiting", grant, outputId });
		this.reserve(identity, outputId);
		this.changed?.(identity.reportId);
		return grant;
	}

	/** Never attach to a recovered ticket. A live observation starts before
	 * the original registration can leave this foreground. */
	registerLive(binding: Binding) {
		const grant = this.register(binding);
		return { grant, witness: observeSettlement(this.settlements, ticket(grant)) };
	}

	/** Discover only owner registrations, never arbitrary files from a worker.
	 * Load each separately so a bad record cannot hide other deliveries. */
	registeredIds(): string[] {
		this.assertOwner();
		return fs.readdirSync(this.root).flatMap(name => {
			const id = /^\.report-([a-f0-9-]{36})\.json$/.exec(name)?.[1];
			return id ? [id] : [];
		});
	}

	identity(reportId: string): ReportIdentity | undefined {
		return this.load(reportId)?.record.grant.identity;
	}

	/** Only the roster owner can add or retire registrations. A single
	 * discovery pass plus exact IDs suffices even after the worker dies. */
	observe(
		changed: (reportId: string, removedEventId?: string) => void,
		stopPolling?: (reportId: string) => void,
	): () => void {
		this.changed = changed;
		this.stopPolling = stopPolling;
		return () => {
			if (this.changed !== changed) return;
			this.changed = undefined;
			this.stopPolling = undefined;
		};
	}

	/** Keep neither the grant nor the response. Only the original live registration
	 * and observer can recognize this attempt again after another task takes over. */
	watchParkedAsk(identity: ReportIdentity): (() => void) | undefined {
		const { reportId } = identity;
		const live = this.settlements.get(reportId);
		const stop = this.stopPolling;
		if (!live || !stop) return;

		const inspect = () => {
			if (this.settlements.get(reportId) !== live || live.boundary || this.stopPolling !== stop) return;
			const saved = this.load(reportId, identity);
			if (saved?.record.state !== "waiting") return;
			const { grant } = saved.record;
			if (grant.slotPin !== live.slotPin || grant.filePin !== live.filePin) return;
			const seal = parkedAskSeal(this.verify(grant), grant);
			if (seal) return hash(JSON.stringify([saved.pin, saved.record, seal]));
		};
		const original = inspect();
		if (!original) return;
		return () => {
			const current = inspect();
			if (current === original) stop(reportId);
		};
	}

	/** Cheap negative filter only. Never replay a large parked response on
	 * every poll. A positive probe still requires the full receive checks. */
	recoveryTarget(reportId: string) {
		const record = this.load(reportId)?.record;
		if (!record) return;
		const { identity } = record.grant;
		if (record.state === "waiting") {
			const file = mailboxFile(this.verify(record.grant), identity);
			const info = statReportPath(file);
			if (reportPin(info) !== record.grant.filePin) throw new Error("Replaced report mailbox.");
			if (!info?.size) return null;
			const pending = withReportFile(file, record.grant.filePin, false, (fd, size) =>
				!size || reportBytes(fd, size - 1, 1)[0] === 10);
			if (pending) return null;
		}
		return {
			identity, id: eventId(identity), state: record.state,
			delivery: record.state === "received" ? record.delivery : undefined,
		};
	}

	/** Imported legacy notices also use the handoff prefix. Only an actual
	 * receipt in this inbox belongs to the managed delivery path. */
	isReceipt(workerId: string, id: string): boolean {
		return this.receipts.get(id)?.workerId === workerId;
	}

	/** Before starting a run, exercise the same verified atomic replacement
	 * without inventing an entry ID or clearing a previous write-ahead plan.
	 * A successful replacement is never an acknowledgment. */
	prepareDelivery(workerId: string, id: string, delivery?: DeliveryProof): void {
		const identity = this.receipts.get(id);
		const saved = identity && this.load(identity.reportId, identity);
		if (!identity || identity.workerId !== workerId || saved?.record.state !== "received" ||
			!this.unread.readHandoff(workerId, id)) {
			throw new Error("Unverified report receipt.");
		}
		this.save(delivery ? { ...saved.record, delivery } : saved.record, saved);
	}

	private removeMailbox(grant: Ticket, delivered: boolean): void {
		const slot = this.verify(grant);
		const file = mailboxFile(slot, grant.identity);
		const info = statReportPath(file);
		if (info) {
			if (reportPin(info) !== grant.filePin) throw new Error("Cannot remove a replaced report mailbox.");
			if (delivered) {
				withReportFile(file, grant.filePin, true, (fd, size) => markReportReleased(fd, size, grant.filePin));
			}
			this.verify(grant);
			if (reportPin(statReportPath(file)) !== grant.filePin) throw new Error("Report mailbox changed during cleanup.");
			fs.unlinkSync(file);
		}
		syncReportDirectory(slot);
	}

	/** Read-only evidence for the original lease owner. A complete response is
	 * not a terminal decision, an unread notice or authorization to run again. */
	candidate(identity: ReportIdentity): ReportCandidate | undefined {
		const saved = this.load(identity.reportId, identity);
		if (saved?.record.state !== "waiting") return;
		const { grant } = saved.record;
		const response = inspectReportCandidate(this.verify(grant), grant);
		this.assertOwner();
		return response;
	}

	/** A warning belongs to one live registration, not a task, slot or recovered
	 * file. Reserve it before calling the wake hook, without touching the ticket. */
	claimDeliveryWarning(identity: ReportIdentity): boolean {
		const live = this.settlements.get(identity.reportId);
		if (!live || live.deliveryWarned || live.boundary || live.id !== eventId(identity)) return false;
		const saved = this.load(identity.reportId, identity);
		if (saved?.record.state !== "waiting") return false;
		const { grant } = saved.record;
		if (grant.slotPin !== live.slotPin || grant.filePin !== live.filePin) return false;
		if (!inspectReportCandidate(this.verify(grant), grant)) return false;
		this.assertOwner();
		live.deliveryWarned = true;
		return true;
	}

	/** All crash cuts replay the same destination and unread ID. A lost pipe
	 * and a live notification therefore take exactly the same receive path. */
	receive(
		identity: ReportIdentity,
		format: FormatReport,
		expectedBoundary?: TerminalReport["boundary"],
	): ChristinaUnreadEvent | undefined {
		let saved = this.load(identity.reportId, identity);
		if (!saved) return;
		const { record } = saved;
		if (record.state === "cancelled" || record.state === "acknowledged") {
			this.acknowledge(identity);
			return;
		}
		const id = eventId(identity);
		const { workerId, sessionId } = identity;
		if (record.state === "waiting" || record.state === "receiving") {
			const { grant } = record;
			const result = collectReport(this.verify(grant), grant);
			if (!result) {
				if (record.state === "receiving") throw new Error("Claimed report disappeared.");
				return;
			}
			const { terminal, seal } = result;
			const { boundary } = terminal;
			// A delayed settlement cannot claim an in-segment handoff as the
			// current run. Recovery has no live cursor and accepts either seal.
			if (expectedBoundary && terminal.boundary !== expectedBoundary) return;
			const text = "text" in terminal && terminal.text.trim() ? terminal.text : undefined;
			// Unsequenced v1 tickets predate managed activation. Preserve their
			// original recovery path; never re-plan a claim already in progress.
			let outputId = record.outputId;
			if (record.state === "waiting") {
				if (!text) outputId = undefined;
				else outputId ??= this.outputs.planReport(workerId, identity.reportId, this.reservedThrough(workerId));
				saved = this.save({ state: "receiving", grant, seal, outputId }, saved);
			} else if (record.seal !== seal || !!text !== !!outputId || (outputId && !outputId.endsWith(`-${identity.reportId}`))) {
				throw new Error("Conflicting report claim.");
			}
			const output = outputId && text ? this.outputs.persistReport(workerId, {
				text, sessionId, completedAt: terminal.completedAt,
				...(terminal.kind === "length" ? { modelTruncated: true } : {}),
			}, outputId, () => this.verify(grant)) : undefined;
			const notice = format(terminal, output);
			const type = terminal.kind === "failed" ? "worker_stopped_with_error"
				: terminal.kind === "aborted" ? "worker_aborted" : "worker_finished";
			if (notice.eventType !== type || (notice.eventType === "worker_finished" &&
				(notice.outputId !== outputId || notice.hasTextOutput !== !!output || !!notice.modelTruncated !== (terminal.kind === "length")))) {
				throw new Error("Report notice disagrees with the committed outcome.");
			}
			this.verify(grant);
			const message = serializeChristinaJson(attachWorkerId(workerId, notice, this.roster.nameOf(workerId)));
			this.unread.persist([{ id, workerId, message, createdAt: terminal.completedAt }]);
			this.save({ state: "received", grant: ticket(grant) }, saved);
			this.receipts.set(id, grant.identity);
			// Both durable commits succeeded. Neither formatting nor reading an
			// existing receipt can manufacture evidence of the sealed boundary.
			const outcome = this.settlements.get(identity.reportId);
			if (outcome && outcome.id === id && outcome.slotPin === grant.slotPin && outcome.filePin === grant.filePin) {
				outcome.boundary = boundary;
				this.settlements.delete(identity.reportId);
			}
		}
		// The reader can see the complete seal while the producer is still
		// syncing and verifying its descriptor. Receipt is not delivery: leave
		// the pinned copy in place until confirmed notification or consumption.
		const unread = this.unread.readHandoff(workerId, id);
		if (!unread) this.acknowledge(identity); // Already consumed; never enqueue it again.
		return unread;
	}

	/** Only for a proven pre-dispatch cancellation, not an ACK timeout, a retry,
	 * an ambiguous withdrawal or a worker exit. A running abort has its own result. */
	cancelUndispatched(identity: ReportIdentity): void {
		const saved = this.load(identity.reportId, identity);
		if (!saved) return;
		const { record } = saved;
		if (record.state !== "waiting") throw new Error("Cannot cancel a claimed report.");
		const file = mailboxFile(this.verify(record.grant), identity);
		withReportFile(file, record.grant.filePin, false, (_fd, size) => {
			if (size) throw new Error("Cannot cancel a published report.");
		});
		this.save({ state: "cancelled", grant: ticket(record.grant) }, saved);
		this.acknowledge(identity);
	}

	/** The existing handoff ID, not message text, identifies the receipt.
	 * Legacy notices and cross-worker acknowledgments are unrelated. */
	acknowledgeEvent(workerId: string, id: string): void {
		if (!id.startsWith("handoff-")) return;
		if (!this.receipts.has(id)) this.ensureIndex();
		const identity = this.receipts.get(id);
		if (identity?.workerId === workerId) this.acknowledge(identity);
	}

	/** Called after confirmed notification or consumption, never after merely
	 * attempting to send. The durable output and unread record are independent. */
	acknowledge(identity: ReportIdentity): void {
		let saved = this.load(identity.reportId, identity);
		if (!saved) return;
		if (saved.record.state === "received") {
			// A crash on either side of unlink must retry cleanup only, not
			// reissue an already delivered notice that is still unread.
			saved = this.save({ state: "acknowledged", grant: saved.record.grant }, saved);
		} else if (saved.record.state !== "acknowledged" && saved.record.state !== "cancelled") {
			throw new Error("Unreceived report.");
		}
		this.removeMailbox(saved.record.grant, saved.record.state === "acknowledged");
		this.verify(saved.record.grant);
		if (reportPin(statReportPath(saved.file)) !== saved.pin) throw new Error("Report receipt replaced.");
		fs.unlinkSync(saved.file);
		const id = eventId(identity);
		this.receipts.delete(id);
		this.changed?.(identity.reportId, id);
		syncReportDirectory(this.root);
	}
}
