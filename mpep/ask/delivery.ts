import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildAsk } from "../shared/ask.ts";
import type { CompactionHandoff, CompactionRequest } from "../shared/compaction-request.ts";
import { SteerReceipts } from "../shared/steer-receipts.ts";

export const CHILD_NOTICE = "mpep-ask-child";
type Notice = Parameters<ExtensionAPI["sendMessage"]>[0] & { details: object };
type Message = ContextEvent["messages"][number];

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
	private readonly awaitingStart = new Map<string, object>();
	private readonly withdrawn = new Map<string, Pick<ChildAsk, "source" | "taskId">>();
	private probe?: ReturnType<typeof setTimeout>;
	private handoff?: CompactionRequest;
	private compacting = false;
	private navigating = false;
	private settling = false;
	private lengthPending = false;

	constructor(
		private readonly pi: Pick<ExtensionAPI, "sendMessage">,
		private readonly ctx: Pick<ExtensionContext, "isIdle" | "signal">,
		private readonly isCurrent: () => boolean,
	) {}

	send(notice: Notice, id?: string): void {
		if (!this.isCurrent()) throw new Error("Ask is not active for this session.");
		const key = id ?? Symbol();
		this.held.set(key, notice);
		try {
			this.flush();
		} catch (error) {
			// The caller rolls back a synchronous failure for this card or batch.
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
		if (signal.kind === "hold") this.handoff = signal.request;
		else if (this.handoff === signal.request) {
			this.handoff = undefined;
			this.waitForResume();
		}
	}

	compactEnded(willRetry: boolean): void {
		if (willRetry && this.lengthPending) {
			// Pi omitted the truncated attempt. Its temporary answers were never
			// logged, so the retry must be allowed to project them again.
			this.lengthPending = false;
			this.steers.deferProjection();
		}
		this.compacting = false;
		this.waitForResume();
	}

	private waitForResume(): void {
		// session_compact runs before Pi releases its controller. Wait for a
		// real run boundary or confirmed idle, not just a terminal event.
		this.settling = true;
		this.scheduleProbe(0);
	}

	resume(): void {
		this.settling = false;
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
		// isIdle() is also false for manual compaction and tree summaries, but
		// sendMessage(triggerTurn) would start a new run there. A cancelled tree
		// has no terminal hook, so recheck actual state only while mail is held.
		if (this.ctx.isIdle()) {
			this.navigating = false;
			this.settling = false;
		} else if (this.navigating || this.settling || !this.ctx.signal || this.ctx.signal.aborted) {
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
		}
	}

	observeStart(message: Message): void {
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

	finishProjection(reason: string): void {
		this.lengthPending = reason === "length" && this.steers.size > 0;
		if (!this.lengthPending) this.steers.finishProjection(reason);
	}

	settleLength(): void {
		// No retry was selected before settlement or the next ordinary request.
		if (!this.lengthPending) return;
		this.lengthPending = false;
		this.steers.finishProjection("length");
	}

	project(messages: Message[]) {
		this.settleLength();
		const visible = this.withdrawn.size ? messages.filter(message => !this.isWithdrawn(message)) : messages;
		const missing = this.steers.projectMissing();
		if (!missing.length && visible.length === messages.length) return;
		const recovered = missing.map(notice => {
			const message = { ...notice, role: "custom" as const, timestamp: Date.now() };
			const id = childId(message);
			if (id) this.awaitingStart.delete(id);
			return message;
		});
		return { messages: [...visible, ...recovered] };
	}

	clear(): void {
		this.stopProbe();
		this.held.clear();
		this.awaitingStart.clear();
		this.withdrawn.clear();
		this.steers.clear();
	}
}
