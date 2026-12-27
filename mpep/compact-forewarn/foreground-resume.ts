import type {
	ContextEvent, ExtensionAPI, ExtensionContext, InputEvent, InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { matchesCompaction, type CompactionRequest } from "../shared/compaction-request.ts";
import { COMPLETION_TYPE } from "./paired-notices.ts";

interface Submission {
	request: CompactionRequest;
	compactionId: string;
	images?: InputEvent["images"];
}

interface Wake {
	submission: Submission;
	ctx: ExtensionContext;
	text: string;
	phase: "waiting" | "offered" | "competing" | "started";
	ticket: object;
	user?: ContextEvent["messages"][number];
}

/** One short-lived handoff, never a second prompt queue. Pi flushes the TUI
 * compaction queue between session_compact and the manual onComplete callback. */
export class ForegroundResume {
	private submission?: Submission;
	private wake?: Wake;

	constructor(private readonly pi: ExtensionAPI) {
		pi.on("before_agent_start", (event, ctx) => {
			const wake = this.wake;
			if (!wake || !matchesCompaction(wake.submission.request, ctx)) return;
			// Old extension preflights can finish after an interactive input was
			// intercepted. Neither a user-role trigger nor matching prose is a receipt.
			if (wake.phase !== "waiting" || event.messageType !== "user" ||
				event.images !== wake.submission.images || ctx.isIdle()) {
				// Wait for this start to succeed or fail. A premature follow-up
				// could otherwise be cleared by the TUI's failed-start rollback.
				wake.phase = "competing";
				return;
			}

			// Pi discards *returned* start messages if preparation fails. A passive
			// send here would be flushed to the journal even on the failure path.
			wake.phase = "offered";
			return {
				message: {
					customType: COMPLETION_TYPE,
					content: wake.text,
					display: true,
					details: wake.ticket,
				},
			};
		});
		pi.on("agent_start", (_event, ctx) => {
			const wake = this.wake;
			if (!wake || !matchesCompaction(wake.submission.request, ctx)) return;
			if (wake.phase !== "offered") return this.fallback(wake);
			wake.phase = "started";
		});
		pi.on("message_start", ({ message }) => {
			if (this.wake?.phase === "started" && message.role === "user") this.wake.user ??= message;
		});
		pi.on("message_end", ({ message }, ctx) => {
			const wake = this.wake;
			if (wake?.phase !== "started" || message.role !== "custom" || message.customType !== COMPLETION_TYPE ||
				message.details !== wake.ticket || !matchesCompaction(wake.submission.request, ctx)) return;

			// The original prompt has already been committed. Other start messages
			// may intervene; link by object identity, never by text or timestamp.
			// This ticket is already part of the run. Don't re-send it on a
			// later start even if another handler changed the journal layout.
			this.wake = undefined;
			const manager = ctx.sessionManager;
			let entry = manager.getLeafEntry();
			while (entry && entry.type !== "message" && entry.parentId) entry = manager.getEntry(entry.parentId);
			if (entry?.type !== "message" || entry.message !== wake.user) return;
			return {
				message: {
					...message,
					details: { version: 1, compactionId: wake.submission.compactionId, userId: entry.id },
				},
			};
		});
	}

	reset(): void {
		this.submission = undefined;
		this.wake = undefined;
	}

	open(request: CompactionRequest, compactionId: string): void {
		this.submission = { request, compactionId };
	}

	input(event: InputEvent, ctx: ExtensionContext): InputEventResult | undefined {
		const candidate = this.submission;
		if (!candidate || candidate.images || event.source !== "interactive" || event.streamingBehavior ||
			ctx.mode !== "tui" || !ctx.isIdle() || !matchesCompaction(candidate.request, ctx)) return;

		// Pi 1.11 passes this array unchanged from input to the matching start
		// hook, before image normalization. Only the container is fresh (also
		// for zero images); no sentinel, new attachment or text change. A later
		// transform replacing it safely forfeits the optimization for this run.
		candidate.images = event.images?.slice() ?? [];
		return { action: "transform", text: event.text, images: candidate.images };
	}

	defer(request: CompactionRequest, ctx: ExtensionContext, text: string): boolean {
		const submission = this.submission;
		this.submission = undefined;
		if (!submission?.images || submission.request !== request || this.wake) return false;
		const wake: Wake = { submission, ctx, text, phase: "waiting", ticket: {} };
		this.wake = wake;

		// Give an already submitted prompt one event-loop opportunity. A yield
		// never proves acceptance. Preparation failure returns to idle without
		// agent_settled, so observe only the outstanding start, not future runs.
		const check = () => {
			if (this.wake !== wake || wake.phase === "started") return;
			if (!matchesCompaction(request, ctx)) return this.reset();
			if (ctx.isIdle()) return this.fallback(wake);
			setTimeout(check, 25).unref();
		};
		setImmediate(check);
		return true;
	}

	private fallback(wake: Wake): void {
		this.wake = undefined;
		if (matchesCompaction(wake.submission.request, wake.ctx)) {
			this.pi.sendUserMessage(wake.text, { deliverAs: "followUp" });
		}
	}
}
