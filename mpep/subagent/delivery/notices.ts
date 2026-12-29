import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { COMPACTION_HANDOFF, matchesCompaction, type CompactionHandoff, type CompactionRequest } from "../../shared/compaction-request.ts";
import { SteerReceipts } from "../../shared/steer-receipts.ts";
import { completionQueue } from "./continuations.ts";
import { NOTICE_TYPE, noticeBatch, QueuedNotices, type Notice, type SubagentNoticeGuard } from "./queued-notices.ts";

export type { SubagentNoticeGuard } from "./queued-notices.ts";

const REQUEST_COMPACTION = "request_compaction";

// Pi 1.11 omits a recoverable length response *before* trying to prepare
// compaction. If preparation returns nothing, neither compaction hook fires.
// Check just the tail appended after agent_end, never an unrelated omission
// or a missing message that an ordinary threshold summary simply moved past.
function omittedAfterRun(manager: ExtensionContext["sessionManager"], entryId: string, leaf: string): boolean {
	for (let entry = manager.getLeafEntry(); entry && entry.id !== leaf; ) {
		if (entry.type === "context_edit" && entry.targetId === entryId) return entry.replacement === null;
		if (!entry.parentId) break;
		entry = manager.getEntry(entry.parentId);
	}
	return false;
}

/** One notice queue per extension runner; no process-wide compaction state. */
export function installSubagentNotices(
	pi: Pick<ExtensionAPI, "on" | "sendMessage"> & Partial<Pick<ExtensionAPI, "events">>,
	getContext: () => Pick<ExtensionContext, "isIdle"> & Partial<Pick<ExtensionContext, "sessionManager" | "modelRegistry">> | undefined,
	finishRecoveryProjection?: (context: ExtensionContext, accepted: boolean) => void,
) {
	const checkingCalls = new Set<string>();
	let compactionQueued = false;
	let compactionInFlight = false;
	let activeRun: object | undefined;
	let interTurn: { run: object; signal: AbortSignal } | undefined;
	const held = new Map<string | symbol, Notice>();
	let settlementTimer: ReturnType<typeof setTimeout> | undefined;
	let treeTimer: ReturnType<typeof setTimeout> | undefined;

	const steers = new SteerReceipts<Notice>();
	const queued = new QueuedNotices();
	const send = (notices: Notice[]) => {
		try {
			const context = getContext();
			if (!context) return;
			const ticket = !compactionQueued && !context.isIdle() ? {} : undefined;
			const content = noticeBatch(notices);
			pi.sendMessage(
				{ customType: NOTICE_TYPE, display: false, content, ...(ticket && { details: ticket }) },
				compactionQueued ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
			);
			// Active steers enqueue synchronously; idle triggers and silent appends
			// do not use the clearable queue and must never be replayed here.
			if (ticket) {
				queued.track(ticket, notices);
				for (const notice of notices) steers.track(ticket, notice, notice.guard?.key);
			}
		} catch {
			// An invalidated extension context cannot send. The mailbox remains discoverable.
		}
	};

	const completions = completionQueue(
		queued,
		() => treeTimer !== undefined || compactionInFlight || compactionQueued || checkingCalls.size > 0 || !getContext(),
		() => !!activeRun,
		send,
	);
	const flush = () => {
		completions.changed();
		if (treeTimer !== undefined || compactionInFlight || checkingCalls.size || !held.size || !getContext()) return;
		const notices = [...held.values()];
		held.clear();
		const live = notices.filter(notice => !notice.guard || notice.guard.isLive());
		if (live.length) send(live);
	};

	const queue = (content: string, guard?: SubagentNoticeGuard, completed = false) => {
		if (!getContext() || (guard && !guard.isLive())) return;
		if (guard) steers.delete(guard.key); // A newer wake supersedes this request's previous one.
		const event = { eventType: "notice", ...guard?.event, summary: content };
		// A report or warning never obtains completion privileges, even if its
		// task finishes while the ordinary notice is waiting for delivery.
		if (completed && guard && event.eventType === "completion" && completions.accept(event, guard)) return;
		if (treeTimer !== undefined || compactionInFlight || checkingCalls.size) {
			// A recovered ownership notice replaces an undelivered earlier notice for
			// the same request. Recheck cancellation/decision at the point of delivery.
			held.set(guard?.key ?? Symbol(), { event, guard });
			return;
		}
		send([{ event, guard }]);
	};

	pi.on("message_start", ({ message }) => {
		if (message.role === "user") return steers.observeStart(message);
		if (message.role !== "custom") return;
		steers.observeStart(message, message.customType === NOTICE_TYPE ? message.details : undefined);
		// A confirmed custom take has a writer now. Results arriving while
		// the batch was in flight can join this turn through normal steering.
		completions.flush();
	});
	// A projection exists only in the provider request. A length response is
	// provisional until Pi decides whether it will keep that attempt. Share
	// the decision with recovery reminders, but never retain rendered text.
	let pendingLength: { entryId?: string; leaf?: string; recovering?: boolean } | undefined;
	const finishProjection = (context: ExtensionContext, accepted: boolean) => {
		pendingLength = undefined;
		queued.finish(accepted);
		if (accepted) steers.finishProjection("stop");
		else steers.deferProjection();
		finishRecoveryProjection?.(context, accepted);
	};
	const resolveLength = (context: ExtensionContext, aborted = false) => {
		if (!pendingLength) return;
		const { entryId, leaf, recovering } = pendingLength;
		const retry = aborted || recovering || (entryId && leaf && omittedAfterRun(context.sessionManager, entryId, leaf));
		finishProjection(context, !retry);
	};
	pi.on("message_end", ({ message }, context) => {
		if (message.role === "custom") return queued.consume(message);
		if (message.role !== "assistant" || !getContext()) return;
		if (message.stopReason === "length") pendingLength = {};
		else finishProjection(context, message.stopReason !== "error" && message.stopReason !== "aborted");
	});
	pi.on("turn_end", event => {
		if (pendingLength) pendingLength.entryId = event.messageEntryId;
		steers.observeQueue(event.context.pendingMessages);
	});
	pi.on("agent_end", () => {
		activeRun = undefined;
		if (pendingLength) pendingLength.leaf = getContext()?.sessionManager?.getLeafId?.() ?? undefined;
	});
	pi.on("agent_before_settle", (event, context) => {
		resolveLength(context, event.outcome === "aborted");
		steers.observeQueue(event.context.pendingMessages);
	});
	pi.on("context", (event, context) => {
		resolveLength(context);
		if (!getContext()) return;
		const missing = steers.projectMissing().filter(row => !row.guard || row.guard.isLive());
		const messages = queued.project(event.messages, missing);
		if (messages !== event.messages) return { messages };
	});
	pi.on("context_with_system", event => {
		if (!getContext()) return;
		const messages = queued.project(event.messages);
		if (messages !== event.messages) return { messages };
	});

	// Boundary compaction drafts do not emit session_compact. Observe (never
	// claim) the forewarn handoff while this runner executes its own request.
	// A native length recovery on the same bus is not a tool request.
	let detachHandoff: (() => void) | undefined;
	let request: CompactionRequest | undefined;
	let releasedDuringCall = false;
	const releaseRequest = () => {
		compactionQueued = false;
		request = undefined;
		detachHandoff?.();
		detachHandoff = undefined;
	};
	const observeHandoff = (value: unknown) => {
		const signal = value as CompactionHandoff;
		if (!signal?.request) return;
		if (signal.kind === "hold") {
			if (checkingCalls.size && !request && matchesCompaction(signal.request, getContext())) request = signal.request;
			return;
		}
		if (signal.request !== request || !["continued", "cancelled", "resume"].includes(signal.kind)) return;
		// Cancellation can beat tool_execution_end. Its late terminate receipt
		// must not re-arm suppression, even for duplicates in the same batch.
		releasedDuringCall = checkingCalls.size !== 0;
		releaseRequest();
	};

	// Pi emits start before the tool hook/execute and end after the result, while
	// the run is still active. Hold notices in that gap: a steer can extend even
	// a terminating turn, but a silent message enters history at turn_end without
	// keeping the run alive. Blocked/failed calls do not confirm a request.
	pi.on("tool_execution_start", event => {
		if (event.toolName !== REQUEST_COMPACTION) return;
		if (!checkingCalls.size) releasedDuringCall = false;
		checkingCalls.add(event.toolCallId);
		detachHandoff ??= pi.events?.on(COMPACTION_HANDOFF, observeHandoff);
	});
	pi.on("tool_execution_end", event => {
		if (event.toolName !== REQUEST_COMPACTION || !checkingCalls.delete(event.toolCallId)) return;
		if (!releasedDuringCall && !event.isError && event.result?.terminate === true) compactionQueued = true;
		if (!checkingCalls.size && !compactionQueued) releaseRequest();
		flush();
	});
	pi.on("agent_settled", (event, context) => {
		activeRun = undefined;
		resolveLength(context, event.aborted);
		checkingCalls.clear();
		if (!compactionQueued || ("aborted" in event && event.aborted === true)) releaseRequest();
		// Forewarn starts its queued compaction in its own agent_settled handler.
		// Do not clear a successful request at this moment, regardless of hook order.
		flush();
	});

	// Pi blocks ordinary prompts during tree navigation, but not custom turns.
	// The tree timer is a separate gate: a compaction callback must not open it.
	const stopTreeProbe = () => {
		if (treeTimer !== undefined) clearTimeout(treeTimer);
		treeTimer = undefined;
	};
	const probeTree = () => {
		if (treeTimer === undefined) return;
		stopTreeProbe();
		const context = getContext();
		if (!context) return;
		if (context.isIdle()) return flush();
		treeTimer = setTimeout(probeTree, 250);
		treeTimer.unref?.();
	};
	pi.on("session_before_tree", () => {
		// Cancellation and summary failures skip session_tree. Even an abort
		// signal precedes controller teardown; only probe after the hook returns.
		stopTreeProbe();
		treeTimer = setTimeout(probeTree, 0);
		treeTimer.unref?.();
	});
	pi.on("session_tree", probeTree);
	pi.on("before_agent_start", event => {
		// A normal prompt admitted before our next poll has already passed Pi's
		// navigation check. Steer that run instead of waking again after it ends.
		if (treeTimer === undefined || event.messageType !== "user") return;
		stopTreeProbe();
		flush();
	});

	const stopProbe = () => {
		if (settlementTimer !== undefined) clearTimeout(settlementTimer);
		settlementTimer = undefined;
	};
	pi.on("session_before_compact", event => {
		// Failure reports willRetry:false even after the response was omitted.
		if (pendingLength && event.reason === "overflow" && event.willRetry) pendingLength.recovering = true;
		interTurn = activeRun && event.reason === "threshold" && !compactionQueued && !compactionInFlight
			? { run: activeRun, signal: event.signal } : undefined;
		// The custom-message trigger path does not check isCompacting. Starting a
		// run here would also let the compaction-end rebuild erase its streaming UI.
		compactionInFlight = true;
		stopProbe();
	});
	const probeSettlement = () => {
		settlementTimer = undefined;
		const context = getContext();
		if (!context) return;
		if (!context.isIdle()) {
			// The terminal event can precede controller teardown. Only an idle
			// context or an actual resumed run is evidence that sending is safe.
			settlementTimer = setTimeout(probeSettlement, 250);
			settlementTimer.unref?.();
			return;
		}
		compactionInFlight = false;
		flush();
	};
	const finishCompaction = (event: { reason: string; willRetry: boolean; aborted?: boolean }) => {
		if (pendingLength && event.reason === "overflow" && event.willRetry) pendingLength.recovering = true;
		const original = interTurn;
		interTurn = undefined;
		// A native compaction can preempt a request, and a manual request can
		// fail before session_before_compact (for example, too little history).
		releaseRequest();
		if (!compactionInFlight || settlementTimer !== undefined) return;
		// Pi polls steering again after prepareNextTurn, BEFORE turn_start.
		// A matching live loop queues synchronously instead of starting a run.
		// Busy alone is not proof: a manual controller also makes isIdle false.
		if (original && original.run === activeRun && event.reason === "threshold" &&
			!original.signal?.aborted && !event.aborted && getContext()?.isIdle() === false) {
			compactionInFlight = false;
			flush();
			return;
		}
		settlementTimer = setTimeout(probeSettlement, 0);
		settlementTimer.unref?.();
	};
	pi.on("session_compact", finishCompaction);
	pi.on("session_compact_failed", finishCompaction);
	const flushOnResumedTurn = () => {
		if (settlementTimer === undefined) return;
		stopProbe();
		compactionInFlight = false;
		flush();
	};
	pi.on("agent_start", () => {
		activeRun = {};
		flushOnResumedTurn();
	});
	pi.on("turn_start", () => {
		activeRun ??= {};
		steers.startTurn();
		flushOnResumedTurn();
		completions.flush();
	});

	const clear = () => {
		stopTreeProbe();
		stopProbe();
		checkingCalls.clear();
		releaseRequest();
		releasedDuringCall = false;
		pendingLength = undefined;
		activeRun = undefined;
		interTurn = undefined;
		compactionInFlight = false;
		completions.clear();
		steers.clear();
		queued.clear();
		held.clear();
	};
	return { queue, clear, connect: completions.connect, changed: completions.changed };
}
