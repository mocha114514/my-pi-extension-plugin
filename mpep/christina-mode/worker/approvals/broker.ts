/**
 * Deletion-approval request broker for the symbiotic christina worker.
 *
 * Captures `delete-guard` RPC `select` prompts from the worker, deduplicates by
 * `toolCallId`, tracks pending approval entries, and forwards explicit
 * foreground approve/deny decisions or cancellations back over JSONL-RPC.
 */

import { randomUUID } from "node:crypto";
import {
	DELETE_APPROVAL_PREFIX,
	decodeDeleteRequest,
	type DeleteApprovalDecision,
	type DeleteApprovalRequest,
} from "../../../shared/delete-approval.ts";
import type { RpcUIResponder } from "../../rpc-client.ts";
import type { DirectApprovalCall, DirectApprovalLifetime, DirectRetirement } from "./lifetime.ts";
import type { PendingApprovalEntry, PendingWorkerApproval, SubagentApprovalSource } from "../types.ts";

// The foreground tool accepts opaque request IDs. Keep the two queues disjoint
// even when the same raw call ID occurs in two processes at the same time.
const RELAY_ID_PREFIX = "subagent:";
export function isRelayApprovalId(id: string): boolean {
	return id.startsWith(RELAY_ID_PREFIX);
}

interface ApprovalEntry extends PendingApprovalEntry {
	/** Exact invocation that owned the direct select, not a reusable tool ID. */
	call?: DirectApprovalCall;
	/** Stable text and the exclusive end of its contiguous delivered prefix. */
	detailText?: string;
	deliveredThrough: number;
	/** Once set, the request still gates new work but is no longer decidable. */
	inFlight?: WorkerApprovalDelivery;
}

export interface WorkerApprovalDetail {
	approval: PendingWorkerApproval;
	/** JSON of the exact request; offsets are UTF-16 indices into this text. */
	text: string;
	deliveredThrough: number;
	/** Check freshness without crediting any part of an unconfirmed result. */
	isCurrent?(): boolean;
	/** Commit only at the successful batch boundary. False means stale or noncontiguous. */
	recordDelivery(offset: number, end: number): boolean;
}

export class ApprovalDetailsIncompleteError extends Error {
	readonly requestId: string;
	readonly nextOffset: number;

	constructor(requestId: string, nextOffset: number) {
		super(`Read the full details of approval request ${requestId} before approving or denying it. Continue at offset ${nextOffset}.`);
		this.name = "ApprovalDetailsIncompleteError";
		this.requestId = requestId;
		this.nextOffset = nextOffset;
	}
}

export type SubmittedWorkerApproval = PendingWorkerApproval & {
	delivery: "submitted_not_acknowledged";
};

export interface WorkerApprovalDelivery {
	requestId: string;
	decision: DeleteApprovalDecision["decision"];
	attemptedAt: number;
	delivery: "submitting" | "submission_unknown" | "submitted_not_acknowledged";
	awaitingWorker?: true;
}

export class WorkerApprovalBroker {
	private pending = new Map<string, ApprovalEntry>();
	private deliveries: WorkerApprovalDelivery[] = [];
	private seenCalls = new Set<string>();
	private pendingRevision = 0;

	get size(): number {
		return this.pending.size;
	}

	/** Changes even when a request arrives and clears during one asynchronous probe. */
	get revision(): number {
		return this.pendingRevision;
	}

	private remove(requestId: string): void {
		if (this.pending.delete(requestId)) this.pendingRevision++;
	}

	clearSeen(): void {
		this.seenCalls.clear();
	}

	list(): PendingWorkerApproval[] {
		return [...this.pending.values()].filter(entry => !entry.inFlight).map(entry => structuredClone(entry.data));
	}

	readDetail(requestId: string): WorkerApprovalDetail | undefined {
		const entry = this.pending.get(requestId);
		if (!entry || entry.inFlight) return;
		const text = this.detailText(entry);
		return {
			approval: structuredClone(entry.data),
			text,
			deliveredThrough: entry.deliveredThrough,
			isCurrent: () => this.pending.get(requestId) === entry && !entry.inFlight,
			recordDelivery: (offset, end) => {
				if (this.pending.get(requestId) !== entry || entry.inFlight) return false;
				// Replays may overlap the existing prefix, but a gap never counts as delivered.
				if (!Number.isInteger(offset) || !Number.isInteger(end) ||
					offset < 0 || end < offset || end > text.length || offset > entry.deliveredThrough) return false;
				entry.deliveredThrough = Math.max(entry.deliveredThrough, end);
				return true;
			},
		};
	}

	private detailText(entry: ApprovalEntry): string {
		const { source, request } = entry.data;
		// Source is part of the immutable, contiguously delivered text, not
		// merely a truncated label that can disappear on a paged request.
		return entry.detailText ??= JSON.stringify(source ? { source, request } : request, null, 2);
	}

	/** Writes are non-retryable as soon as they start. Keep fenced writes
	 * queryable even if their entry falls outside the recent delivery history. */
	listDeliveries(): WorkerApprovalDelivery[] {
		const visible = new Map(this.deliveries.map(entry => [entry.requestId, { ...entry }]));
		for (const entry of this.pending.values()) {
			if (entry.inFlight) visible.set(entry.data.requestId, { ...entry.inFlight, awaitingWorker: true });
		}
		return [...visible.values()];
	}

	private recordDelivery(entry: WorkerApprovalDelivery): void {
		this.deliveries.push(entry);
		if (this.deliveries.length > 20) this.deliveries.shift();
	}

	tryCaptureDeletePrompt(
		message: Record<string, unknown>,
		respond: RpcUIResponder,
		lifetime?: DirectApprovalLifetime,
	): PendingWorkerApproval | undefined {
		if (
			message.method !== "select" ||
			typeof message.title !== "string" ||
			!message.title.startsWith(DELETE_APPROVAL_PREFIX)
		) {
			return undefined;
		}

		const request = decodeDeleteRequest(message.title);
		if (
			!request ||
			this.seenCalls.has(request.toolCallId) ||
			!Array.isArray(message.options) ||
			message.options.length !== 2 ||
			message.options[0] !== "deny" ||
			message.options[1] !== "approve" ||
			message.timeout !== undefined
		) {
			return undefined;
		}

		const call = lifetime?.resolve(request);
		if (call === false) return;
		this.seenCalls.add(request.toolCallId);
		return this.capture(request, respond, undefined, call);
	}

	/** Called only by the separate channel after validating its relay envelope. */
	captureRelay(request: DeleteApprovalRequest, source: SubagentApprovalSource, respond: RpcUIResponder): PendingWorkerApproval {
		return this.capture(request, respond, source);
	}

	private capture(
		request: DeleteApprovalRequest,
		respond: RpcUIResponder,
		source?: SubagentApprovalSource,
		call?: DirectApprovalCall,
	): PendingWorkerApproval {
		const requestId = source ? RELAY_ID_PREFIX + randomUUID() : randomUUID();
		const data: PendingWorkerApproval = {
			requestId,
			requestedAt: Date.now(),
			...(source ? { source } : {}),
			request,
		};
		this.pending.set(requestId, { data, respond, call, deliveredThrough: 0 });
		this.pendingRevision++;
		return structuredClone(data);
	}

	async decide(
		requestId: string,
		decision: DeleteApprovalDecision["decision"],
		reason: string,
		isWorkerAlive: boolean,
		signal?: AbortSignal,
		requireCompleteDetails = false,
	): Promise<SubmittedWorkerApproval> {
		if (signal?.aborted) throw new Error("Approval tool call was cancelled; no decision was submitted.");
		if ((decision !== "approve" && decision !== "deny") || !reason.trim()) {
			throw new Error("Approval decisions require approve/deny and a non-empty reason.");
		}
		const entry = this.pending.get(requestId);
		if (!entry || !isWorkerAlive) {
			throw new Error(`Unknown or expired approval request: ${requestId}`);
		}
		if (entry.inFlight?.delivery === "submission_unknown") throw new Error(`Submission of approval request ${requestId} is unconfirmed; do not resend it.`);
		if (entry.inFlight) throw new Error(`A decision for approval request ${requestId} is already being submitted.`);
		if ((requireCompleteDetails || entry.data.source) && entry.deliveredThrough !== this.detailText(entry).length) {
			throw new ApprovalDetailsIncompleteError(requestId, entry.deliveredThrough);
		}
		const attempt = { requestId, decision, attemptedAt: Date.now() };
		entry.inFlight = { ...attempt, delivery: "submitting" };
		try {
			let written: boolean;
			try {
				const response: DeleteApprovalDecision = { decision, reason };
				const source = entry.data.source;
				written = await entry.respond({ value: JSON.stringify(source ? { relayId: source.relayId, ...response } : response) });
			} catch (error) {
				const evidence = { ...attempt, delivery: "submission_unknown" as const };
				this.recordDelivery(evidence);
				if (this.pending.get(requestId) === entry) {
					entry.inFlight = evidence;
					this.pendingRevision++;
				}
				throw new Error(`Submission of approval request ${requestId} is unconfirmed; do not resend it. Inspect the worker.`, { cause: error });
			}
			if (!written) throw new Error(`Approval request ${requestId} was not submitted (worker unreachable).`);
			// The write can race a worker-side abort. Neither a successful write nor a
			// subsequent tool-end event proves that Pi accepted this decision.
			this.recordDelivery({ ...attempt, delivery: "submitted_not_acknowledged" });
			return { ...entry.data, delivery: "submitted_not_acknowledged" };
		} finally {
			// An uncertain write keeps the mutation gate closed until the matching
			// tool ends, Pi cancels the prompt, or the client is retired.
			if (entry.inFlight?.delivery !== "submission_unknown") this.remove(requestId);
		}
	}

	/** A relay end receipt identifies an exact entry, never a worker tool subtree. */
	cancelRequest(requestId: string): boolean {
		const entry = this.pending.get(requestId);
		if (!entry) return false;
		this.remove(requestId);
		if (!entry.inFlight) void entry.respond({ cancelled: true }).catch(() => undefined);
		return true;
	}

	/** An ancestor or task ending revokes undecided descendants, not a write
	 * already in progress. Only the exact tool end retains its existing right
	 * to release that invocation's write fence. */
	retireDirect(retirement: DirectRetirement): void {
		for (const [id, entry] of this.pending) {
			if (entry.data.source) continue;
			if (entry.inFlight) {
				if (entry.call !== retirement) continue;
			} else if (retirement !== "boundary" && !entry.call?.retired) continue;
			this.cancelRequest(id);
		}
	}

	cancel(toolCallId?: string): boolean {
		let removedAny = false;
		for (const [id, entry] of this.pending) {
			const request = entry.data.request;
			if (toolCallId !== undefined && request.toolCallId !== toolCallId && request.parentToolCallId !== toolCallId) {
				continue;
			}
			if (this.cancelRequest(id)) removedAny = true;
		}
		return removedAny;
	}
}
