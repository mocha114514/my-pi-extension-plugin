import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SteerReceipts } from "../../shared/steer-receipts.ts";

const REQUEST_COMPACTION = "request_compaction";
const NOTICE_TYPE = "mpep-subagent-notice";

export interface SubagentNoticeGuard {
	key: string;
	isLive(): boolean;
}

type Notice = { content: string; guard?: SubagentNoticeGuard };

/** One notice queue per extension runner; no process-wide compaction state. */
export function installSubagentNotices(
	pi: Pick<ExtensionAPI, "on" | "sendMessage">,
	getContext: () => Pick<ExtensionContext, "isIdle"> | undefined,
) {
	const checkingCalls = new Set<string>();
	let compactionQueued = false;
	let compactionInFlight = false;
	const held = new Map<string | symbol, Notice>();
	let settlementTimer: ReturnType<typeof setTimeout> | undefined;
	let treeTimer: ReturnType<typeof setTimeout> | undefined;

	const steers = new SteerReceipts<Notice>();
	const send = (notices: Notice[]) => {
		try {
			const context = getContext();
			if (!context) return;
			const ticket = !compactionQueued && !context.isIdle() ? {} : undefined;
			const content = notices.map(notice => notice.content).join("\n");
			pi.sendMessage(
				{ customType: NOTICE_TYPE, display: false, content, ...(ticket && { details: ticket }) },
				compactionQueued ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
			);
			// Active steers enqueue synchronously; idle triggers and silent appends
			// do not use the clearable queue and must never be replayed here.
			if (ticket) {
				for (const notice of notices) steers.track(ticket, notice, notice.guard?.key);
			}
		} catch {
			// An invalidated extension context cannot send. The mailbox remains discoverable.
		}
	};

	const flush = () => {
		if (treeTimer !== undefined || compactionInFlight || checkingCalls.size || !held.size || !getContext()) return;
		const notices = [...held.values()];
		held.clear();
		const live = notices.filter(notice => !notice.guard || notice.guard.isLive());
		if (live.length) send(live);
	};

	const queue = (content: string, guard?: SubagentNoticeGuard) => {
		if (!getContext() || (guard && !guard.isLive())) return;
		if (guard) steers.delete(guard.key); // A newer wake supersedes this request's previous one.
		if (treeTimer !== undefined || compactionInFlight || checkingCalls.size) {
			// A recovered ownership notice replaces an undelivered earlier notice for
			// the same request. Recheck cancellation/decision at the point of delivery.
			held.set(guard?.key ?? Symbol(), { content, guard });
			return;
		}
		send([{ content, guard }]);
	};

	pi.on("message_start", ({ message }) => {
		if (message.role !== "custom") return;
		steers.observeStart(message, message.customType === NOTICE_TYPE ? message.details : undefined);
	});
	pi.on("message_end", ({ message }) => {
		if (message.role === "assistant" && steers.size && getContext()) steers.finishProjection(message.stopReason);
	});
	pi.on("turn_end", event => steers.observeQueue(event.context.pendingMessages));
	pi.on("agent_before_settle", event => steers.observeQueue(event.context.pendingMessages));
	pi.on("context", event => {
		if (!steers.size || !getContext()) return;
		const lines: string[] = [];
		for (const notice of steers.projectMissing()) {
			if (!notice.guard || notice.guard.isLive()) lines.push(notice.content);
		}
		// Request-only: no extra turn on interruption and no new history entry.
		if (!lines.length) return;
		return {
			messages: [...event.messages, {
				role: "custom" as const,
				customType: NOTICE_TYPE,
				display: false,
				content: lines.join("\n"),
				timestamp: Date.now(),
			}],
		};
	});

	// Pi emits start before the tool hook/execute and end after the result, while
	// the run is still active. Hold notices in that gap: a steer can extend even
	// a terminating turn, but a silent message enters history at turn_end without
	// keeping the run alive. Blocked/failed calls do not confirm a request.
	pi.on("tool_execution_start", event => {
		if (event.toolName === REQUEST_COMPACTION) checkingCalls.add(event.toolCallId);
	});
	pi.on("tool_execution_end", event => {
		if (event.toolName !== REQUEST_COMPACTION || !checkingCalls.delete(event.toolCallId)) return;
		if (!event.isError && event.result?.terminate === true) compactionQueued = true;
		flush();
	});
	pi.on("agent_settled", event => {
		checkingCalls.clear();
		if ("aborted" in event && event.aborted === true) compactionQueued = false;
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
	pi.on("session_before_compact", () => {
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
	const finishCompaction = () => {
		// A native compaction can preempt a request, and a manual request can
		// fail before session_before_compact (for example, too little history).
		compactionQueued = false;
		if (!compactionInFlight || settlementTimer !== undefined) return;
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
	pi.on("agent_start", flushOnResumedTurn);
	pi.on("turn_start", () => {
		steers.startTurn();
		flushOnResumedTurn();
	});

	const clear = () => {
		stopTreeProbe();
		stopProbe();
		checkingCalls.clear();
		compactionQueued = false;
		compactionInFlight = false;
		steers.clear();
		held.clear();
	};
	return { queue, clear };
}
