import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	buildContextEntries, type ExtensionAPI, type ExtensionContext, type MessageEndEvent, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AskCard } from "../shared/ask.ts";
import { CHILD_HISTORY, CHILD_NOTICE, childDigest, provenChildren, type ChildCopy } from "./child-history.ts";

export const ANSWERS = "mpep-ask-answers";
const NESTED = "mpep.ask.local-source.v1";
const CONFIRM = "mpep.ask.local-confirmation.v1";
const PROJECTED = "mpep.ask.local-projection.v1";
const SOURCE = "mpep.ask.local-projection-source.v1";
const CANCELLED = "mpep.ask.local-projection-cancelled.v1";

type Manager = ExtensionContext["sessionManager"];
type Answer = { questionId: string; question: string; answer: string };
export interface AnswerBatch {
	// The final confirmation entry closes this batch. Forks retain its ID;
	// two branches answering the same ancestor have distinct confirmations.
	confirmationId: string;
	answers: Answer[];
}

interface ProjectionSource {
	id: string;
	confirmations: string[];
	fingerprint: string;
	childDigests: string[];
}

interface ProjectionSlot extends ProjectionSource {
	reply: Extract<SessionEntry, { type: "message" }>;
	retained: boolean;
	children?: ChildCopy[];
}

export interface PendingChildren {
	entryId?: string;
	children?: ChildCopy[];
}

interface Question {
	card: AskCard;
	sourceId: string;
	callId: string;
	position: number;
	withdrawn: boolean;
	answer?: string;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim();
}

function readCard(value: unknown): AskCard | undefined {
	if (!record(value)) return;
	const { questionId, question, options } = value;
	if (!text(questionId) || !text(question) || !Array.isArray(options) || !options.every(text)) return;
	return { questionId, question, options: [...options] };
}

export function localCard(details: unknown): AskCard | undefined {
	if (record(details) && !("channel" in details)) return readCard(details.card);
}

export function confirmationId(details: unknown): string | undefined {
	if (record(details) && text(details.confirmationId)) return details.confirmationId;
}

/** A nested result is not a transcript message. Require the saved parent's
 * actual call record, not a script, an argument preview or a printed UUID. */
function successfulChild(entry: SessionEntry | undefined, childId: string): boolean {
	if (entry?.type !== "message" || entry.message.role !== "toolResult") return false;
	const parent = entry.message;
	if (parent.isError !== false || !childId.startsWith(`${parent.toolCallId}/`)) return false;
	const calls = parent.nestedCalls?.calls;
	if (!Array.isArray(calls)) return false;
	const matches = calls.filter(call => call?.id === childId);
	if (matches.length !== 1 || matches[0].name !== "ask" || matches[0].status !== "ok") return false;
	// Codemode can cancel a still-running row as the script ends.
	if (parent.toolName === "codemode" && record(parent.details) && Array.isArray(parent.details.calls)) {
		const rows = parent.details.calls.filter(row => record(row) && row.id === childId);
		if (rows.length !== 1 || rows[0].name !== "ask" || rows[0].status !== "ok") return false;
	}
	return true;
}

// Use the same JSON representation Pi persists, including the provider, model,
// timestamp, optional response ID, stop reason and full content. A replacement
// that changes that representation must not inherit the original projection.
function fingerprint(message: MessageEndEvent["message"]): string | undefined {
	if (message.role !== "assistant" || !["stop", "toolUse", "length"].includes(message.stopReason) ||
		!Number.isFinite(message.timestamp) || !text(message.provider) || !text(message.model) ||
		!Array.isArray(message.content)) return;
	return createHash("sha256").update(JSON.stringify(message)).digest("hex");
}

/** Replay never appends, queues mail or restores child routes. */
export class AskHistory {
	readonly waiting = new Map<string, Question>();
	readonly undelivered = new Map<string, AnswerBatch>();
	private readonly questions = new Map<string, string>(); // Question ID -> original tool result (or nested parent).
	private readonly formal = new Set<string>();
	private readonly formalChildren = new Set<string>();
	private passive?: AskHistory;
	private readonly edited = new Set<string>();
	private readonly slots = new Map<string, ProjectionSlot>();
	private source?: ProjectionSource;
	// Positions in the raw path, not timestamps: parallel results and forked
	// entries can share timestamps. An earlier reply cannot acknowledge a later batch.
	private readonly batches = new Map<string, { position: number; batch: AnswerBatch }>();
	private readonly messages = new Map<string, number>();
	private leaf: string | null | undefined;
	private joining?: { confirmationId: string; expected: string[]; earlier: Question[] };

	constructor(
		private readonly pi: Pick<ExtensionAPI, "appendEntry">,
		private readonly manager: Manager,
		private readonly childrenOnly = false,
	) {}

	get active(): boolean { return this.leaf !== undefined; }

	clear(): void {
		this.leaf = undefined;
		this.joining = undefined;
		this.waiting.clear();
		this.undelivered.clear();
		this.questions.clear();
		this.formal.clear();
		this.formalChildren.clear();
		this.passive = undefined;
		this.edited.clear();
		this.slots.clear();
		this.source = undefined;
		this.batches.clear();
		this.messages.clear();
	}

	restore(): void {
		this.clear();
		const path = this.manager.getBranch();
		this.applyPath(path);
		// A fork can end at the reply, before its receipt. Even an already
		// summarized delivery is not new mail. Live turns still wait for settlement.
		for (const [id, slot] of this.slots) {
			if (this.edited.has(id)) continue;
			for (const confirmation of slot.confirmations) this.undelivered.delete(confirmation);
		}
		this.leaf = this.manager.getLeafId();
	}

	/** Pair each verified request with its first raw reply. An omitted message
	 * also occupies the slot; never look ahead for a different successful attempt. */
	private trackProjection(entry: SessionEntry): void {
		if (entry.type === "context_edit") {
			this.edited.add(entry.targetId);
		} else if (entry.type === "custom" && entry.customType === CANCELLED) {
			if (record(entry.data) && text(entry.data.assistantId)) this.slots.delete(entry.data.assistantId);
		} else if (entry.type === "custom" && entry.customType === SOURCE) {
			this.source = undefined;
			const data = entry.data;
			if (!record(data) || !text(data.fingerprint) || !Array.isArray(data.confirmations)) return;
			const confirmations = data.confirmations.filter(id => text(id) && this.undelivered.has(id));
			const childDigests = Array.isArray(data.childDigests) ? data.childDigests.filter(text) : [];
			if (confirmations.length || childDigests.length) {
				this.source = { id: entry.id, confirmations, fingerprint: data.fingerprint, childDigests };
			}
		} else if (entry.type === "custom" && entry.customType === CHILD_HISTORY) {
			const data = entry.data;
			if (!record(data) || !text(data.assistantId)) return;
			const slot = this.slots.get(data.assistantId);
			if (!slot || slot.id !== data.sourceId || slot.children) return;
			const children = provenChildren(data.children, slot.childDigests);
			if (children.length) slot.children = children;
		} else if (entry.type === "message") {
			const source = this.source;
			this.source = undefined;
			if (source && fingerprint(entry.message) === source.fingerprint) {
				this.slots.set(entry.id, { ...source, reply: entry, retained: true });
			}
		} else if (entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary") {
			this.source = undefined;
			if (entry.type === "custom_message" && entry.customType === ANSWERS) {
				const id = confirmationId(entry.details);
				if (id) this.formal.add(id);
			} else if (entry.type === "custom_message" && entry.customType === CHILD_NOTICE &&
				record(entry.details) && text(entry.details.questionId)) {
				// Even an edited or summarized formal notice belongs to the original delivery path.
				this.formalChildren.add(entry.details.questionId);
			}
		}
	}

	/** RPC has no local inbox. Keep its replay cursor separate so reading a
	 * child history cannot activate local confirmations or expose a card. */
	projectionIndex(): AskHistory {
		if (this.active) return this;
		const index = this.passive ??= new AskHistory(this.pi, this.manager, true);
		if (index.active) index.sync();
		else index.restore();
		return index;
	}

	/** Only a successful, settled projection may persist the child's body.
	 * The earlier witness contains hashes only; cancellation leaves no question. */
	saveChildren(assistantId: string, projected: ChildCopy[]): void {
		const slot = this.slots.get(assistantId);
		if (!slot || slot.children || this.edited.has(assistantId)) return;
		const known = new Set(this.formalChildren);
		for (const saved of this.slots.values()) {
			for (const child of saved.children ?? []) known.add(child.details.questionId);
		}
		const children = provenChildren(projected, slot.childDigests)
			.filter(child => !known.has(child.details.questionId));
		if (!children.length) return;
		this.pi.appendEntry(CHILD_HISTORY, { sourceId: slot.id, assistantId, children });
		this.sync();
	}

	/** Use the verified in-flight body only for a cut that precedes settlement.
	 * Local text still comes exclusively from the surviving confirmations. */
	*projectionSlots(pending?: PendingChildren) {
		const used = new Set<string>();
		const seenChildren = new Set<string>();
		for (const [id, slot] of this.slots) {
			if (this.edited.has(id)) continue;
			const children = slot.children ?? (pending?.entryId === id
				? provenChildren(pending.children, slot.childDigests) : []);
			let next = 0;
			for (let index = 0; index <= slot.confirmations.length; index++) {
				while (next < children.length && (children[next].after <= index || index === slot.confirmations.length)) {
					const child = children[next++];
					const key = child.details.questionId;
					if (seenChildren.has(key) || this.formalChildren.has(key)) continue;
					seenChildren.add(key);
					if (slot.retained) yield { reply: slot.reply, child };
				}
				const confirmation = slot.confirmations[index];
				if (!confirmation) break;
				if (used.has(confirmation) || this.formal.has(confirmation)) continue;
				used.add(confirmation);
				const batch = this.batches.get(confirmation)?.batch;
				if (!slot.retained || !batch) continue;
				const answers = batch.answers.filter(row => !this.edited.has(this.questions.get(row.questionId)!));
				if (answers.length) yield { reply: slot.reply, batch: { confirmationId: confirmation, answers } };
			}
		}
	}

	recordSource(message: MessageEndEvent["message"], projected: ReadonlySet<string>, children: ChildCopy[]): boolean {
		const digest = fingerprint(message);
		if (!digest) return false;
		this.pi.appendEntry(SOURCE, {
			confirmations: [...projected], fingerprint: digest,
			...(children.length ? { childDigests: children.map(childDigest) } : {}),
		});
		return true;
	}

	cancelSource(assistantId: string): void {
		// A run can be cancelled after a successful message_end. Preserve that
		// fact only on the path on which Pi actually reported the cancellation.
		this.pi.appendEntry(CANCELLED, { assistantId });
	}

	private applyPath(path: SessionEntry[]): void {
		// A recovery omission often follows its attempt in the same delta.
		// Only edits reaching behind the cursor require replaying older entries.
		const edits = new Map<string, number>();
		for (const [index, entry] of path.entries()) {
			if (entry.type === "context_edit") edits.set(entry.targetId, entry.replacement === null ? index : -1);
		}
		if (edits.size && this.active) {
			const fresh = new Set(path.map(entry => entry.id));
			for (const target of edits.keys()) {
				if (!fresh.has(target)) return this.restore();
			}
		}
		// A later omission revokes the answer, not its place in the original
		// confirmation sequence. Otherwise removing the last click would move
		// the survivors to a different batch and lose their delivery receipt.
		const withdrawn = new Map<string, string>();
		if (edits.size && !this.childrenOnly) {
			for (const [index, entry] of path.entries()) {
				if (entry.type !== "custom" || entry.customType !== CONFIRM || !record(entry.data)) continue;
				const { sourceId, questionId, answer } = entry.data;
				if (!text(sourceId) || !text(questionId) || !text(answer)) continue;
				const source = this.manager.getEntry(sourceId);
				const receipt = source?.type === "custom" && source.customType === NESTED && record(source.data)
					? source.data.parentEntryId : sourceId;
				if (text(receipt) && (edits.get(receipt) ?? -1) > index) withdrawn.set(sourceId, questionId);
			}
		}
		for (const entry of path) {
			this.trackProjection(entry);
			if (this.childrenOnly) continue;
			const revoked = withdrawn.get(entry.id);
			// Hiding a formal answer from context cannot make it unsent.
			const receipt = entry.type === "custom_message" && entry.customType === ANSWERS && confirmationId(entry.details);
			if ((edits.get(entry.id) ?? -1) < 0 || revoked || receipt) this.apply(entry, revoked);
		}
		// The source, not a later receipt, owns the position. Check the retained
		// range only when a cut arrives, never rescan the branch per request.
		if (this.slots.size && path.some(entry => entry.type === "compaction")) {
			const kept = this.active ? this.manager.buildContextEntries() : buildContextEntries(path);
			const ids = new Set(kept.map(entry => entry.id));
			for (const slot of this.slots.values()) slot.retained = ids.has(slot.id);
		}
	}

	/** Normally only a few new entries. Rebuild if an edit changes earlier
	 * evidence or a host moved the leaf without the usual session_tree event. */
	sync(): boolean {
		if (this.leaf === undefined) return false;
		const leaf = this.manager.getLeafId();
		if (leaf === this.leaf) return false;
		const delta: SessionEntry[] = [];
		let id = leaf;
		while (id !== this.leaf) {
			const entry = id && this.manager.getEntry(id);
			if (!entry) {
				this.restore();
				return true;
			}
			delta.push(entry);
			id = entry.parentId;
		}
		this.applyPath(delta.reverse());
		this.leaf = leaf;
		return false;
	}

	private add(card: AskCard, sourceId: string, callId: string, receiptId: string, revoked?: string): void {
		if (this.questions.has(card.questionId) || (revoked && revoked !== card.questionId)) return;
		// The user can confirm the last proven card while another one is on
		// screen but not yet persisted. Only that specific successful arrival
		// extends the batch. A failed call or a fork before it does not.
		const joining = this.joining;
		if (joining?.expected.includes(card.questionId) && this.undelivered.delete(joining.confirmationId)) {
			this.batches.delete(joining.confirmationId);
			const later = [...this.waiting.values()];
			this.waiting.clear();
			for (const item of [...joining.earlier, ...later]) this.waiting.set(item.card.questionId, item);
			this.joining = undefined;
		}
		this.questions.set(card.questionId, receiptId);
		const position = this.messages.get(receiptId) ?? this.messages.size;
		this.waiting.set(card.questionId, { card, sourceId, callId, position, withdrawn: !!revoked });
		if (receiptId !== sourceId) {
			// A nested proof is appended after the whole tool batch, but the
			// question belongs at the parent's original result position.
			const ordered = [...this.waiting.values()].sort((a, b) => a.position - b.position);
			this.waiting.clear();
			for (const item of ordered) this.waiting.set(item.card.questionId, item);
		}
	}

	private apply(entry: SessionEntry, revoked?: string): void {
		if (entry.type === "message") {
			if (!revoked) this.messages.set(entry.id, this.messages.size + 1);
			const message = entry.message;
			if (message.role !== "toolResult" || message.toolName !== "ask" ||
				message.isError !== false || !text(message.toolCallId)) return;
			const card = localCard(message.details);
			if (card) this.add(card, entry.id, message.toolCallId, entry.id, revoked);
			return;
		}
		if (entry.type === "custom_message" && entry.customType === ANSWERS && entry.display === false) {
			this.readAnswers(entry.details);
			return;
		}
		if (entry.type !== "custom" || !record(entry.data)) return;
		const data = entry.data;
		if (entry.customType === NESTED) {
			const { parentEntryId, callId } = data;
			const card = localCard(data);
			if (card && text(parentEntryId) && text(callId) && (this.messages.has(parentEntryId) || revoked) &&
				successfulChild(this.manager.getEntry(parentEntryId), callId)) {
				this.add(card, entry.id, callId, parentEntryId, revoked);
			}
		} else if (entry.customType === CONFIRM) {
			if (!text(data.questionId) || !text(data.answer)) return;
			const question = this.waiting.get(data.questionId);
			if (!question || question.sourceId !== data.sourceId || question.answer !== undefined) return;
			question.answer = data.answer;
			const answers: Answer[] = [];
			for (const { card, answer, withdrawn } of this.waiting.values()) {
				if (answer === undefined) return;
				if (!withdrawn) answers.push({ questionId: card.questionId, question: card.question, answer });
			}
			if (Array.isArray(data.awaiting) && data.awaiting.every(text)) {
				this.joining = { confirmationId: entry.id, expected: data.awaiting, earlier: [...this.waiting.values()] };
			}
			this.waiting.clear();
			if (!answers.length) return;
			const batch = { confirmationId: entry.id, answers };
			this.batches.set(entry.id, { position: this.messages.size, batch });
			this.undelivered.set(entry.id, batch);
		} else if (entry.customType === PROJECTED && text(data.assistantId) && Array.isArray(data.confirmations)) {
			for (const id of data.confirmations) {
				// Hiding a previously acknowledged reply suppresses its history slot,
				// not its delivery. An omission before settlement is still a retry.
				const delivered = !this.edited.has(data.assistantId) && this.slots.get(data.assistantId)?.confirmations.includes(id);
				if (delivered || this.successfulReply(data.assistantId, id)) this.undelivered.delete(id);
			}
		}
	}

	private readAnswers(details: unknown): void {
		if (!record(details) || details.source !== "user" || !Array.isArray(details.answers)) return;
		if ("confirmationId" in details) {
			const match = this.match(details);
			if (match?.complete) this.undelivered.delete(match.batch.confirmationId);
			return;
		}
		// Before private confirmations, only the actual structured answer
		// message proved submission. Never parse text or infer a nested card.
		for (const row of details.answers) {
			if (!record(row) || !text(row.questionId) || !text(row.answer)) continue;
			const item = this.waiting.get(row.questionId);
			if (item && item.card.question === row.question && item.answer === undefined) this.waiting.delete(row.questionId);
		}
	}

	/** Compaction can follow an edit before the next ordinary context sync.
	 * Replay the full path Pi used for the cut, not either summary slice.
	 * Keep pending questions, delivery receipts and the live cursor untouched. */
	answerEvidence(path: SessionEntry[]): Pick<AskHistory, "match" | "projectionSlots"> {
		if (this.leaf === path.at(-1)?.id) return this;
		const snapshot = new AskHistory(this.pi, this.manager, !this.active || this.childrenOnly);
		snapshot.applyPath(path);
		return snapshot;
	}

	/** The closing ID locates the confirmations; it never authenticates a row.
	 * Only filter the supplied rows. Do not fill gaps or substitute another
	 * answer for the same question. A partial match is not a batch receipt. */
	match(details: unknown) {
		if (!record(details) || details.source !== "user" || !Array.isArray(details.answers)) return;
		const id = confirmationId(details);
		const batch = id && this.batches.get(id)?.batch;
		if (!batch) return;
		const original = details.answers;
		if (isDeepStrictEqual(batch.answers, original)) return { batch, original, complete: true };

		const remaining = new Map(batch.answers.map(row => [row.questionId, row]));
		const answers: Answer[] = [];
		for (const row of original) {
			if (!record(row) || !text(row.questionId)) continue;
			const expected = remaining.get(row.questionId);
			if (!expected || !isDeepStrictEqual(row, expected)) continue;
			answers.push(expected);
			remaining.delete(row.questionId);
		}
		if (!answers.length) return;
		const complete = isDeepStrictEqual(batch.answers, answers);
		return { batch: { confirmationId: batch.confirmationId, answers }, original, complete };
	}

	saveNested(parentEntryId: string, parentCallId: string, callId: string, card: AskCard): void {
		if (!this.messages.has(parentEntryId) || this.questions.has(card.questionId)) return;
		const parent = this.manager.getEntry(parentEntryId);
		if (parent?.type !== "message" || parent.message.role !== "toolResult" ||
			parent.message.toolCallId !== parentCallId || !successfulChild(parent, callId)) return;
		this.pi.appendEntry(NESTED, { parentEntryId, callId, card });
		this.sync();
	}

	confirm(questionId: string, answer: string, inFlight: Iterable<string>): AnswerBatch | undefined {
		const item = this.waiting.get(questionId);
		if (!item || item.answer !== undefined || !text(answer)) return;
		const awaiting = [...inFlight].filter(id => !this.questions.has(id));
		this.pi.appendEntry(CONFIRM, {
			sourceId: item.sourceId, questionId, answer,
			...(awaiting.length ? { awaiting } : {}),
		});
		this.sync();
		if (!awaiting.length && this.leaf) return this.undelivered.get(this.leaf);
	}

	private successfulReply(id: string, batchId: string): boolean {
		const position = this.messages.get(id);
		const confirmed = this.batches.get(batchId)?.position;
		if (position === undefined || confirmed === undefined || position <= confirmed) return false;
		const entry = this.manager.getEntry(id);
		if (entry?.type !== "message" || entry.message.role !== "assistant") return false;
		return ["stop", "toolUse", "length"].includes(entry.message.stopReason);
	}

	acknowledge(assistantId: string, projected: Set<string>): void {
		const confirmations = [...projected].filter(id =>
			this.undelivered.has(id) && this.successfulReply(assistantId, id),
		);
		if (!confirmations.length) return;
		this.pi.appendEntry(PROJECTED, { assistantId, confirmations });
		this.sync();
	}
}
