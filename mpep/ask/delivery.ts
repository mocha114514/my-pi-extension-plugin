import { isDeepStrictEqual } from "node:util";
import type { ContextEvent, ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import type { ChildAsk } from "../shared/ask.ts";
import type { CompactionHandoff, CompactionRequest } from "../shared/compaction-request.ts";
import { SteerReceipts } from "../shared/steer-receipts.ts";
import { ANSWERS, confirmationId, type AnswerBatch, type AskHistory, type PendingChildren } from "./history.ts";
import { captureChild, CHILD_NOTICE, childNotice, verifiedChild, type ChildCopy } from "./child-history.ts";

export { CHILD_NOTICE };
type Notice = Parameters<ExtensionAPI["sendMessage"]>[0] & { details: object };
type Message = ContextEvent["messages"][number];

const DISCARDED = "mpep.ask.discarded";

function answerContent(answers: readonly unknown[]): string {
	return `Answers from the local user to your Ask questions:\n${JSON.stringify({ source: "user", answers })}`;
}

function answerNotice({ confirmationId, answers }: AnswerBatch): Notice {
	return {
		customType: ANSWERS,
		content: answerContent(answers),
		display: false,
		// Pi shares these mutable details with the FIFO. Keep the evidence private.
		details: { source: "user", answers: answers.map(row => ({ ...row })), confirmationId },
	};
}

type AnswerEvidence = Pick<AskHistory, "match">;

function isLocalAnswer(message: Message): message is Extract<Message, { role: "custom" }> & { customType: typeof ANSWERS } {
	return message.role === "custom" && message.customType === ANSWERS;
}

/** Only prune our own rendered payload. A content edit must never be
 * undone by regenerating the saved answers from private metadata. */
function checkedAnswer<T extends { content: unknown; details?: unknown }>(history: AnswerEvidence, message: T) {
	const match = history.match(message.details);
	if (!match || message.content !== answerContent(match.original)) return;
	const pruned = match.original.length !== match.batch.answers.length;
	return {
		message: pruned ? { ...message, ...answerNotice(match.batch) } : message,
		complete: match.complete,
	};
}

/** Pi clones normal requests; summaries instead supply two independent slices.
 * Use only a unique, unchanged reply in the supplied ranges. A missing anchor
 * means the slot is outside this request, not permission to append at the end. */
function withAskHistory(
	history: Pick<AskHistory, "projectionSlots">,
	ranges: Message[][],
	compaction?: SessionBeforeCompactEvent,
	pending?: PendingChildren,
): Message[][] {
	const slots = [...history.projectionSlots(pending)];
	if (!slots.length) return ranges;

	// An identical reply in the summarized head cannot stand in for a reply
	// in the retained tail. Check the actual cut before matching cloned messages.
	let summarized: Set<string> | undefined;
	if (compaction) {
		const { branchEntries, preparation } = compaction;
		const cut = branchEntries.findIndex(entry => entry.id === preparation.firstKeptEntryId);
		if (cut < 0) return ranges;
		summarized = new Set(branchEntries.slice(0, cut).map(entry => entry.id));
	}
	const present = new Set<string>();
	const presentChildren = new Set<string>();
	const replies = new Map<number, Message[]>();
	for (const messages of ranges) {
		for (const message of messages) {
			if (isLocalAnswer(message)) {
				const id = confirmationId(message.details);
				if (id) present.add(id);
			} else if (message.role === "assistant") {
				const group = replies.get(message.timestamp) ?? [];
				group.push(message);
				replies.set(message.timestamp, group);
			} else {
				const id = childId(message);
				if (id) presentChildren.add(id);
			}
		}
	}

	const before = new Map<Message, Message[]>();
	for (const { reply, batch, child } of slots) {
		if (summarized && !summarized.has(reply.id)) continue;
		if (child ? presentChildren.has(child.details.questionId) : present.has(batch.confirmationId)) continue;
		const { timestamp } = reply.message;
		const matches = replies.get(timestamp)?.filter(message => isDeepStrictEqual(message, reply.message));
		if (matches?.length !== 1) continue;
		const notices = before.get(matches[0]) ?? [];
		const notice = child ? childNotice(child) : answerNotice(batch);
		notices.push({ ...notice, role: "custom", timestamp });
		before.set(matches[0], notices);
	}
	return ranges.map(messages => messages.some(message => before.has(message))
		? messages.flatMap(message => before.has(message) ? [...before.get(message)!, message] : [message])
		: messages);
}

/** Only validate messages already present. A summary must never recover mail,
 * acknowledge a projection or advance the delivery state of a normal turn. */
function filterAnswers(
	messages: Message[],
	history: AnswerEvidence | undefined,
	omit?: (message: Message) => boolean,
) {
	const present = new Map<string, { index: number; complete: boolean }>();
	const visible: (Message | undefined)[] = [];
	let pruned = false;
	for (const message of messages) {
		if (omit?.(message)) continue;
		// Legacy formal messages have no private routing metadata.
		const id = history && isLocalAnswer(message) && confirmationId(message.details);
		if (!id) {
			visible.push(message);
			continue;
		}
		const prior = present.get(id);
		if (prior?.complete) continue;
		const checked = checkedAnswer(history, message);
		if (!checked || (prior && !checked.complete)) continue;
		// Keep the complete record at its own position, not the position of
		// an earlier partial copy with the same closing ID.
		if (prior) visible[prior.index] = undefined;
		present.set(id, { index: visible.length, complete: checked.complete });
		pruned ||= !!prior || checked.message !== message;
		visible.push(checked.message);
	}
	const filtered = pruned || visible.length !== messages.length
		? visible.filter(message => message !== undefined) : messages;
	return { messages: filtered, present };
}

function childId(message: Message): string | undefined {
	if (message.role !== "custom" || message.customType !== CHILD_NOTICE || message.display !== false) return;
	const details = message.details;
	if (details && typeof details === "object" && "questionId" in details && typeof details.questionId === "string") {
		return details.questionId;
	}
}

/** The lifetime of this outbox is one Ask binding, including same-session UI rebinds. */
export class AskDelivery {
	readonly steers = new SteerReceipts<Notice>();
	private readonly held = new Map<string | symbol, Notice>();
	private readonly live = new Map<string, symbol>();
	private readonly projected = new Set<string>();
	private readonly awaitingStart = new Map<string, object>();
	private readonly withdrawn = new Map<string, {
		source: string; taskId: string; ticket: object; started: boolean;
	}>();
	private probe?: ReturnType<typeof setTimeout>;
	private handoff?: CompactionRequest;
	private compacting = false;
	private navigating = false;
	private waitingFor?: "controller" | "agent_start" | "context";
	private projectedRun?: AbortSignal;
	private projectedChildren: ChildCopy[] = [];
	private projectedStop?: PendingChildren & { reason: string; recorded?: boolean };

	constructor(
		private readonly pi: Pick<ExtensionAPI, "sendMessage">,
		private readonly ctx: Pick<ExtensionContext, "isIdle" | "signal" | "sessionManager">,
		private readonly isCurrent: () => boolean,
		private readonly history: AskHistory,
	) {}

	sendBatch(batch: AnswerBatch): void {
		const key = Symbol();
		this.live.set(batch.confirmationId, key);
		try {
			this.send(answerNotice(batch), key);
		} catch {
			// The confirmation is already durable. Do not ask again or schedule
			// another wake: the next regular request can carry this batch.
			this.live.delete(batch.confirmationId);
		}
	}

	private forget(id: string): void {
		const key = this.live.get(id);
		if (!key) return;
		this.live.delete(id);
		this.held.delete(key);
		this.steers.delete(key);
	}

	resetLocal(): void {
		for (const id of this.live.keys()) this.forget(id);
		this.projectedRun = undefined;
		this.projected.clear();
		this.projectedChildren = [];
		if (!this.held.size) this.stopProbe();
	}

	/** A stale steer cannot be removed individually from Pi's FIFO. Redact
	 * before Pi persists it on the wrong branch, and omit the empty marker. */
	guardAnswer(message: Message) {
		if (message.role !== "custom") return;
		if (message.customType === CHILD_NOTICE) {
			// Pi 1.11 preserves the FIFO details object through message_end,
			// before appending the entry. Never redact a copy or an older delivery.
			const id = childId(message);
			if (!id || this.withdrawn.get(id)?.ticket !== message.details || !this.isWithdrawn(message)) return;
			this.withdrawn.delete(id);
			return { message: { ...message, customType: DISCARDED, content: [], details: undefined } };
		}
		if (message.customType !== ANSWERS) return;
		const id = confirmationId(message.details);
		if (!id) return;
		this.syncLocal();
		if (this.history.undelivered.has(id)) {
			// Until message_end the FIFO still owns this delivery. The next
			// context will see the formal record or recover a failed append.
			this.live.delete(id);
			const checked = checkedAnswer(this.history, message)?.message;
			if (checked === message) return;
			if (checked) return { message: checked };
		}
		return { message: { ...message, customType: DISCARDED, content: [], details: undefined } };
	}

	private syncLocal(): void {
		if (this.history.sync()) this.resetLocal();
		for (const [id, key] of this.live) {
			if (!this.history.undelivered.has(id)) {
				this.forget(id);
				continue;
			}
			const held = this.held.get(key);
			if (!held) continue;
			const checked = checkedAnswer(this.history, held);
			if (checked) this.held.set(key, checked.message);
			else this.forget(id);
		}
	}

	send(notice: Notice, id?: string | symbol): void {
		if (!this.isCurrent()) throw new Error("Ask is not active for this session.");
		const key = id ?? Symbol();
		this.held.set(key, notice);
		try {
			this.flush();
		} catch (error) {
			// The owner decides whether this is a live route or a durable batch.
			this.held.delete(key);
			throw error;
		}
	}

	close({ card, source, taskId }: ChildAsk, cancelled: boolean): void {
		const id = card.questionId;
		this.held.delete(id);
		this.steers.delete(id);
		// Pi cannot remove one steer from its FIFO. Only suppress a revoked
		// notice that had been sent but had not yet reached message_start.
		const ticket = this.awaitingStart.get(id);
		this.awaitingStart.delete(id);
		if (ticket && cancelled) this.withdrawn.set(id, { source, taskId, ticket, started: false });
		if (cancelled) this.projectedChildren = this.projectedChildren.filter(child => child.details.questionId !== id);
		if (!this.held.size) this.stopProbe();
	}

	beforeTree(): void { this.navigating = true; }

	beforeCompact(event: SessionBeforeCompactEvent): void {
		this.compacting = true;
		const { preparation, branchEntries } = event;
		if (!preparation || !branchEntries) return;
		const { messagesToSummarize, turnPrefixMessages } = preparation;
		const evidence = this.history.answerEvidence(branchEntries);
		const [history, prefix] = withAskHistory(evidence, [messagesToSummarize, turnPrefixMessages], event, this.projectedStop);
		preparation.messagesToSummarize = this.history.active ? filterAnswers(history, evidence).messages : history;
		preparation.turnPrefixMessages = this.history.active ? filterAnswers(prefix, evidence).messages : prefix;
	}

	treeReady(): void {
		this.navigating = false;
		this.flush();
	}

	observeHandoff(signal: CompactionHandoff): void {
		// A steer can keep even a terminating tool batch alive. Let the queued
		// compaction reach settlement and give its own resume prompt priority.
		if (signal.kind === "hold") {
			this.handoff = signal.request;
			this.stopProbe();
		} else if (this.handoff === signal.request) {
			this.handoff = undefined;
			// Pi still reports idle throughout asynchronous input and auth. There is
			// no rejection event if a handler swallows the resume: in that case the
			// next real run takes the mail instead. Never race preflight with a timer.
			if (signal.kind === "resume") this.waitingFor = "agent_start";
			else this.flush();
		}
	}

	compactEnded(reason: string, willRetry: boolean): void {
		if (willRetry && this.projectedStop?.reason === "length") {
			this.projectedStop = undefined;
			this.projected.clear();
			this.steers.deferProjection();
		}
		this.compacting = false;
		if (this.waitingFor === "agent_start") return;

		// Only in-loop compaction has a live agent signal. Pi may already have
		// drained steering before preparation, and turn_start is AFTER its last
		// poll. Bridge this request rather than steering an extra assistant turn.
		const signal = this.ctx.signal;
		if (reason === "threshold" && signal && !signal.aborted) {
			this.waitingFor = "context";
			return;
		}

		// The terminal event can precede controller teardown. Manual compaction
		// and post-run recovery may return to idle without a new agent_start.
		this.waitingFor = "controller";
		this.scheduleProbe(0);
	}

	agentStarted(): void {
		this.waitingFor = undefined;
		this.flush();
	}

	private stopProbe(): void {
		if (this.probe !== undefined) clearTimeout(this.probe);
		this.probe = undefined;
	}

	private scheduleProbe(delay: number): void {
		if (!this.held.size || this.probe !== undefined || this.compacting || this.handoff) return;
		this.probe = setTimeout(() => {
			this.probe = undefined;
			this.flush();
		}, delay);
		this.probe.unref?.();
	}

	private flush(): void {
		if (!this.held.size || this.compacting || this.handoff || !this.isCurrent()) return;
		if (this.waitingFor === "agent_start" || this.waitingFor === "context") return;
		// isIdle() is also false for manual compaction and tree summaries, but
		// sendMessage(triggerTurn) would start a new run there. A cancelled tree
		// has no terminal hook, so recheck actual state only while mail is held.
		if (this.ctx.isIdle()) {
			// A navigation may already have moved the leaf while Pi is still
			// running earlier extensions' session_tree listeners.
			if (this.navigating) this.syncLocal();
			this.navigating = false;
			this.waitingFor = undefined;
		} else if (this.navigating || this.waitingFor === "controller" || !this.ctx.signal || this.ctx.signal.aborted) {
			this.scheduleProbe(100);
			return;
		}

		this.stopProbe();
		if (this.live.size) this.syncLocal();
		for (const [key, notice] of this.held) {
			// An idle send starts a run synchronously; later sends can be queued
			// steers even when the first one was not.
			const busy = !this.ctx.isIdle();
			this.pi.sendMessage(notice, { deliverAs: "steer", triggerTurn: true });
			this.held.delete(key);
			if (typeof key === "string") this.awaitingStart.set(key, notice.details);
			if (busy) this.steers.track(notice.details, notice, key);
			else {
				const id = confirmationId(notice.details);
				if (id) this.live.delete(id);
			}
		}
	}

	observeStart(message: Message): void {
		if (message.role === "user") return this.steers.observeStart(message);
		if (message.role !== "custom") return;
		const id = childId(message);
		if (id) {
			if (this.awaitingStart.get(id) === message.details) this.awaitingStart.delete(id);
			const revoked = this.withdrawn.get(id);
			if (revoked && revoked.ticket === message.details) revoked.started = true;
		}
		this.steers.observeStart(message, message.details);
	}

	private isWithdrawn(message: Message): boolean {
		const id = childId(message);
		const route = id && this.withdrawn.get(id);
		// Context is cloned. Only match its route while the revoked ticket
		// is in progress, never while it is still queued behind other messages.
		if (!route || !route.started || message.role !== "custom") return false;
		const details = message.details as Partial<ChildAsk>;
		return details.source === route.source && details.taskId === route.taskId;
	}

	verifyProjection(messages: Message[]): void {
		if (!this.projected.size && !this.projectedChildren.length) return;
		this.projectedChildren = this.projectedChildren.filter(child => verifiedChild(child, messages));
		// Pi runs this phase after all conversation-only transforms. Do not
		// acknowledge an answer a later context handler removed or replaced.
		// Projected batches normally sit at the tail of the request.
		const absent = new Set(this.projected);
		for (let i = messages.length - 1; i >= 0 && absent.size; i--) {
			const message = messages[i];
			if (message.role !== "custom" || message.customType !== ANSWERS) continue;
			const id = confirmationId(message.details);
			if (!id || !absent.has(id)) continue;
			const batch = this.history.undelivered.get(id);
			if (!batch) continue;
			const expected = answerNotice(batch);
			if (message.content === expected.content && isDeepStrictEqual(message.details, expected.details)) absent.delete(id);
		}
		for (const id of absent) {
			this.projected.delete(id);
			this.forget(id);
		}
		if (this.projected.size || this.projectedChildren.length) this.projectedRun = this.ctx.signal;
	}

	messageEnded(message: Extract<Message, { role: "assistant" }>): void {
		const run = this.projectedRun;
		this.projectedRun = undefined;
		const children = this.projectedChildren;
		this.projectedChildren = [];
		if (!this.steers.size && !this.projected.size && !children.length) return;
		this.projectedStop = { reason: message.stopReason };
		// Pi has not assigned the assistant entry ID yet. Leave a small witness
		// on its parent path, never on the message or in the provider payload.
		if (run && !run.aborted && run === this.ctx.signal && (this.projected.size || children.length)) {
			this.projectedStop.recorded = this.history.recordSource(message, this.projected, children);
			if (this.projectedStop.recorded && children.length) this.projectedStop.children = children;
		}
	}

	observeReply(reason: string, entryId: string): void {
		// turn_end supplies the persisted stop reason and exact source ID even
		// if another message_end handler replaced the provisional message.
		if (this.steers.size || this.projected.size || this.projectedStop?.children) {
			this.projectedStop = { ...this.projectedStop, reason, entryId };
		}
	}

	private settleProjection(): void {
		const stop = this.projectedStop;
		if (!stop) return;
		this.projectedStop = undefined;
		const projected = new Set(this.projected);
		this.projected.clear();
		if (stop.reason === "length" && stop.entryId) {
			// Pi 1.11 omits the attempt BEFORE preparing recovery. Cancellation,
			// failure, or no available cut may produce no willRetry=true event.
			// A second truncation at the retry limit, by contrast, stays visible.
			const manager = this.ctx.sessionManager;
			let entry = manager.getLeafEntry();
			while (entry && entry.id !== stop.entryId) {
				if (entry.type === "context_edit" && entry.targetId === stop.entryId) {
					if (entry.replacement === null) return this.steers.deferProjection();
					break;
				}
				entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
			}
		}
		if ((projected.size || stop.children) && stop.reason !== "error" && stop.reason !== "aborted") {
			// Only turn_end identifies the actual persisted reply. A provisional
			// message_end, a failed attempt or an omitted response is not proof.
			if (!stop.entryId) return this.steers.deferProjection();
			this.syncLocal();
			if (stop.children) this.history.projectionIndex().saveChildren(stop.entryId, stop.children);
			if (projected.size) this.history.acknowledge(stop.entryId, projected);
			for (const id of projected) this.forget(id);
		}
		this.steers.finishProjection(stop.reason);
	}

	agentSettled(aborted: boolean): void {
		this.projectedRun = undefined;
		if (aborted && (this.projected.size || this.projectedStop?.children)) {
			const stop = this.projectedStop;
			this.projectedStop = undefined;
			this.projected.clear();
			this.steers.deferProjection();
			if (stop?.recorded && stop.entryId) this.history.cancelSource(stop.entryId);
		}
		this.settleProjection();
		// Preparation can abort before context. Do not strand that batch, or
		// release a separate resume reservation at the old run's settlement.
		if (this.waitingFor === "context") {
			this.waitingFor = "controller";
			this.scheduleProbe(0);
		}
	}

	private bridgeCompaction(): Notice[] {
		if (this.waitingFor !== "context") return [];
		if (this.compacting || this.handoff || this.navigating || this.ctx.signal?.aborted) return [];
		this.waitingFor = undefined;
		const notices: Notice[] = [];
		for (const [key, notice] of this.held) {
			// During a run Pi persists passive messages only after the tool batch.
			// Supply this same notice to the in-progress request, without a steer.
			this.pi.sendMessage(notice, { triggerTurn: false });
			this.held.delete(key);
			notices.push(notice);
		}
		return notices;
	}

	project(messages: Message[]) {
		this.projectedRun = undefined;
		this.syncLocal();
		this.settleProjection();
		const [withHistory] = withAskHistory(this.history.projectionIndex(), [messages]);
		const { messages: visible, present } = filterAnswers(
			withHistory,
			this.history.active ? this.history : undefined,
			message => message.role === "custom" && (message.customType === DISCARDED || this.isWithdrawn(message)),
		);
		const missing = this.steers.projectMissing();
		// Only lost steers qualify. Compaction bridges already have a formal copy en route.
		const lost = new Set(missing);
		this.projectedChildren = [];
		const bridged = this.bridgeCompaction();
		// Recovered batches bypass sendMessage entirely. Live batches still
		// belong to the FIFO or compaction bridge until proven lost.
		for (const [id, batch] of this.history.undelivered) {
			if (!this.live.has(id) && !present.has(id)) missing.push(answerNotice(batch));
		}
		this.projected.clear();
		const recovered: Message[] = [];
		for (const notice of [...missing, ...bridged]) {
			const id = confirmationId(notice.details);
			if (id && (!this.history.undelivered.has(id) || present.has(id) || this.projected.has(id))) continue;
			const checked = id ? checkedAnswer(this.history, notice)?.message : notice;
			if (!checked) {
				if (id) this.forget(id);
				continue;
			}
			if (id) this.projected.add(id);
			const message = { ...checked, role: "custom" as const, timestamp: Date.now() };
			const child = childId(message);
			if (child) {
				this.awaitingStart.delete(child);
				if (lost.has(notice)) {
					const copy = captureChild(message, this.projected.size);
					if (copy) this.projectedChildren.push(copy);
				}
			}
			recovered.push(message);
		}
		if (visible === messages && !recovered.length) return;
		return { messages: visible.concat(recovered) };
	}

	clear(): void {
		this.stopProbe();
		this.live.clear();
		this.projected.clear();
		this.projectedChildren = [];
		this.projectedStop = undefined;
		this.projectedRun = undefined;
		this.held.clear();
		this.awaitingStart.clear();
		this.withdrawn.clear();
		this.steers.clear();
	}
}
