import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildAsk } from "../shared/ask.ts";
import type { CompactionHandoff, CompactionRequest } from "../shared/compaction-request.ts";
import { SteerReceipts } from "../shared/steer-receipts.ts";
import { ANSWERS, confirmationId, type AnswerBatch, type AskHistory } from "./history.ts";

export const CHILD_NOTICE = "mpep-ask-child";
type Notice = Parameters<ExtensionAPI["sendMessage"]>[0] & { details: object };
type Message = ContextEvent["messages"][number];

const DISCARDED = "mpep.ask.discarded";

function answerNotice({ confirmationId, answers }: AnswerBatch): Notice {
	const payload = { source: "user", answers };
	return {
		customType: ANSWERS,
		content: `Answers from the local user to your Ask questions:\n${JSON.stringify(payload)}`,
		display: false,
		// Private Pi metadata only. The model and the public tools keep their existing payloads.
		details: { ...payload, confirmationId },
	};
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
	private readonly withdrawn = new Map<string, Pick<ChildAsk, "source" | "taskId">>();
	private probe?: ReturnType<typeof setTimeout>;
	private handoff?: CompactionRequest;
	private compacting = false;
	private navigating = false;
	private waitingFor?: "controller" | "agent_start" | "context";
	private projectedRun?: AbortSignal;
	private projectedStop?: { reason: string; entryId?: string; recorded?: boolean };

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
		if (!this.held.size) this.stopProbe();
	}

	/** A stale steer cannot be removed individually from Pi's FIFO. Redact
	 * before Pi persists it on the wrong branch, and omit the empty marker. */
	guardAnswer(message: Message) {
		if (message.role !== "custom" || message.customType !== ANSWERS) return;
		const id = confirmationId(message.details);
		if (!id) return;
		this.syncLocal();
		if (this.history.undelivered.has(id)) {
			// Until message_end the FIFO still owns this delivery. The next
			// context will see the formal record or recover a failed append.
			this.live.delete(id);
			return;
		}
		return { message: { ...message, customType: DISCARDED, content: [], details: undefined } };
	}

	private syncLocal(): void {
		if (this.history.sync()) this.resetLocal();
		for (const id of this.live.keys()) {
			if (!this.history.undelivered.has(id)) this.forget(id);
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
		if (this.awaitingStart.delete(id) && cancelled) this.withdrawn.set(id, { source, taskId });
		if (!this.held.size) this.stopProbe();
	}

	beforeTree(): void { this.navigating = true; }
	beforeCompact(): void { this.compacting = true; }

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
		if (id && this.awaitingStart.get(id) === message.details) this.awaitingStart.delete(id);
		this.steers.observeStart(message, message.details);
	}

	private isWithdrawn(message: Message): boolean {
		const id = childId(message);
		const route = id && this.withdrawn.get(id);
		if (!route || message.role !== "custom") return false;
		// Context is cloned. Match the original routing tuple, never question
		// text, a user message, or another plugin's custom details.
		const details = message.details as Partial<ChildAsk>;
		return details.source === route.source && details.taskId === route.taskId;
	}

	verifyProjection(messages: Message[]): void {
		if (!this.projected.size) return;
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
			if (batch && message.content === answerNotice(batch).content) absent.delete(id);
		}
		for (const id of absent) {
			this.projected.delete(id);
			this.forget(id);
		}
		if (this.projected.size) this.projectedRun = this.ctx.signal;
	}

	messageEnded(message: Extract<Message, { role: "assistant" }>): void {
		const run = this.projectedRun;
		this.projectedRun = undefined;
		if (!this.steers.size && !this.projected.size) return;
		this.projectedStop = { reason: message.stopReason };
		// Pi has not assigned the assistant entry ID yet. Leave a small witness
		// on its parent path, never on the message or in the provider payload.
		if (run && !run.aborted && run === this.ctx.signal && this.projected.size) {
			this.projectedStop.recorded = this.history.recordSource(message, this.projected);
		}
	}

	observeReply(reason: string, entryId: string): void {
		// turn_end supplies the persisted stop reason and exact source ID even
		// if another message_end handler replaced the provisional message.
		if (this.steers.size || this.projected.size) {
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
		if (projected.size && stop.reason !== "error" && stop.reason !== "aborted") {
			// Only turn_end identifies the actual persisted reply. A provisional
			// message_end, a failed attempt or an omitted response is not proof.
			if (!stop.entryId) return this.steers.deferProjection();
			this.syncLocal();
			this.history.acknowledge(stop.entryId, projected);
			for (const id of projected) this.forget(id);
		}
		this.steers.finishProjection(stop.reason);
	}

	agentSettled(aborted: boolean): void {
		this.projectedRun = undefined;
		if (aborted && this.projected.size) {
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
		const present = new Set<string>();
		const visible = messages.filter(message => {
			if (message.role !== "custom") return true;
			if (message.customType === DISCARDED || this.isWithdrawn(message)) return false;
			if (message.customType !== ANSWERS || !this.history.active) return true;
			const id = confirmationId(message.details);
			if (!id) return true; // Legacy formal messages have no private routing metadata.
			if (!this.history.owns(id) || present.has(id)) return false;
			present.add(id);
			return true;
		});
		const missing = this.steers.projectMissing();
		const bridged = this.bridgeCompaction();
		// Recovered batches bypass sendMessage entirely. Live batches still
		// belong to the FIFO or compaction bridge until proven lost.
		for (const [id, batch] of this.history.undelivered) {
			if (!this.live.has(id) && !present.has(id)) missing.push(answerNotice(batch));
		}
		this.projected.clear();
		const notices = [...missing, ...bridged].filter(notice => {
			const id = confirmationId(notice.details);
			if (!id) return true;
			if (!this.history.undelivered.has(id) || present.has(id)) return false;
			this.projected.add(id);
			return true;
		});
		if (!notices.length && visible.length === messages.length) return;
		const recovered = notices.map(notice => {
			const message = { ...notice, role: "custom" as const, timestamp: Date.now() };
			const id = childId(message);
			if (id) this.awaitingStart.delete(id);
			return message;
		});
		return { messages: [...visible, ...recovered] };
	}

	clear(): void {
		this.stopProbe();
		this.live.clear();
		this.projected.clear();
		this.held.clear();
		this.awaitingStart.clear();
		this.withdrawn.clear();
		this.steers.clear();
	}
}
