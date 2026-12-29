import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../../shared/method-wrappers.ts";
import {
	COMPACTION_STOP_ERROR, publishReport, reportIdentity, stageReportCandidate,
	type CandidateHandle, type ReportCandidate, type ReportGrant, type ReportIdentity, type TerminalReport,
} from "../../storage/report-mailbox.ts";
import type { ReportEntry } from "../../storage/report-source.ts";
import type { ContinuationHandle } from "./continuation.ts";

export interface ReportAssignment {
	/** Matched by the dispatcher to the actual delivered user object. Never
	 * infer this from the message text, queue position or newest grant. */
	identity: ReportIdentity;
	grant: ReportGrant;
}

/** Private, synchronous worker-side port. Only a negotiated report-aware
 * foreground can supply this port. An ordinary Pi prompt carries none of it. */
export interface ReportEmissionPort {
	readonly slot: string;
	/** Every non-steering user delivery needs its own witness, including a
	 * continuation resuming a parked Ask. Absence never implies continuation. */
	take(message: object): ReportAssignment | undefined;
	/** Read-only proof for a normal final. Never fall back to current() or
	 * verdict(): they can consume the last seal check or retire the writer. */
	canAutoReport?(assignment: ReportAssignment): boolean;
	current(identity: ReportIdentity): boolean;
	/** Positive authorization is required even after Pi settles: Ask, approval
	 * and reserved compaction continuations can still own the same task. */
	verdict(
		identity: ReportIdentity, boundary: TerminalReport["boundary"], outcome: "completed" | "failed" | "aborted",
	): "terminal" | "waiting";
	entry?(message: object, entryId: string): ReportEntry | undefined;
	/** The adapter must not advertise the capability before this callback. */
	ready(): void;
}

export type ReportSignal =
	| { reportId: string; state: "published" | "waiting" }
	| { reportId?: string; state: "unconfirmed" };

/** An identifier is a lookup hint only. The foreground must still hold the
 * exact registration and verify the sealed mailbox, even for a live notice. */
export function readReportSignal(value: unknown): ReportSignal | undefined {
	if (!value || typeof value !== "object") return;
	const { reportId, state } = value as Partial<ReportSignal>;
	if (state === "unconfirmed" && reportId === undefined) return { state };
	if (typeof reportId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(reportId)) return;
	if (state === "published" || state === "waiting" || state === "unconfirmed") return { reportId, state };
}

export type ReportFrame = { type: string; [key: string]: unknown };
type Send = (frame: ReportFrame) => void;

/** Installed only on the RPC encoder. Ordinary session subscribers continue
 * to receive Pi's exact original objects, even during nested emissions. */
export interface ReportTransport {
	subscribers: number;
	delivery?: { original: ReportFrame; send: (listener: Send) => void };
}

type Target = {
	session: { sessionManager: ExtensionContext["sessionManager"]; readonly isStreaming?: boolean };
	agent: object;
	transport: ReportTransport;
};

type Assistant = Record<string, unknown>;

type Attempt = {
	handle: CandidateHandle;
	message: Assistant;
	response: ReportCandidate;
	ended: boolean;
	retryScheduled?: boolean;
};

type Task = ReportAssignment & {
	startedAt: number;
	attempt?: Attempt;
	failed?: boolean;
	waiting?: { handle?: CandidateHandle; providerFailure: boolean };
	stop?: "aborted" | "failed";
};

/** Read only the final assistant text blocks, preserving the existing report
 * separator. No provider partial, thinking or tool arguments are evidence. */
function responseOf(message: Assistant): ReportCandidate | undefined {
	const { stopReason, content, errorMessage } = message;
	if (stopReason !== "stop" && stopReason !== "length" && stopReason !== "error" && stopReason !== "aborted") return;
	if (stopReason === "stop" && Array.isArray(content) && content.some(block => block?.type === "toolCall")) return;
	const text = typeof content === "string" ? content : Array.isArray(content)
		? content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n")
		: "";
	return { stopReason, text, ...(typeof errorMessage === "string" ? { errorMessage } : {}) };
}

function matches(attempt: Attempt, message: Assistant): boolean {
	if (attempt.message !== message) return false;
	const response = responseOf(message);
	return response?.stopReason === attempt.response.stopReason && response.text === attempt.response.text &&
		response.errorMessage === attempt.response.errorMessage;
}

// Preserve the real role, timing, usage and diagnostic fields. Do not fabricate
// an empty response. A start may already contain a whole short answer; only
// message_end is definitive after Pi has applied extension replacements.
function metadata(message: Assistant, diagnostics: boolean) {
	const { role, api, provider, model, timestamp, usage, stopReason, errorMessage } = message;
	return { role, api, provider, model, timestamp, usage, ...(diagnostics ? { stopReason, errorMessage } : {}) };
}

function reportKind(reason: ReportCandidate["stopReason"], aborted: boolean): TerminalReport["kind"] {
	if (aborted || reason === "aborted") return "aborted";
	if (reason === "error") return "failed";
	return reason === "length" ? "length" : "finished";
}

/** This instance observes events after the extensions and before encoding. It
 * must still record a real settlement if the RPC subscriber has detached. */
export function bindReportEmission({ session, agent, transport }: Target, port: ReportEmissionPort) {
	const manager = session.sessionManager;
	if (typeof Reflect.get(session, "_emit") !== "function" || typeof Reflect.get(session, "_emitAgentSettled") !== "function" ||
		typeof Reflect.get(session, "_handlePostAgentRun") !== "function" ||
		typeof Reflect.get(session, "_runBeforeSettleBoundary") !== "function" ||
		typeof Reflect.get(session, "_isEmittingAgentSettled") !== "boolean" ||
		typeof Reflect.get(session, "_agentRunAbortRequested") !== "boolean" || typeof Reflect.get(session, "isRetrying") !== "boolean" ||
		typeof Reflect.get(agent, "prompt") !== "function" || typeof Reflect.get(agent, "prepareRequest") !== "function" ||
		typeof Reflect.get(manager, "appendMessage") !== "function") {
		throw new Error("Unsupported worker report emitter.");
	}
	const sessionId = manager.getSessionId();
	let active: Task | undefined;
	let closed = false;
	let running = false;
	let newTurn = false;
	let completed: Task | undefined;

	// Pi emits agent_settled from a finally block, including when post-run
	// processing throws. Require its actual no-continuation decision for the
	// same task. Direct approvals suspend the tool call; tools, retries and
	// native continuation decisions all run before this point. A relayed
	// approval belongs to its child, not this worker's settlement.
	const restoreBoundary = wrapMethod<object, [], Promise<boolean>>(session, "_runBeforeSettleBoundary", async next => {
		const task = active;
		const again = await next();
		if (again === false && task === active) completed = task;
		return again;
	});

	function bound(task: Task): boolean {
		return !closed && !task.failed && task === active && session.sessionManager === manager &&
			manager.getSessionId() === sessionId && task.identity.sessionId === sessionId;
	}

	function valid(task: Task): boolean {
		return bound(task) && port.current(task.identity);
	}

	function continueTask() {
		const task = active;
		if (!task?.attempt) return;
		const { handle } = task.attempt;
		task.attempt = undefined;
		try {
			if (!valid(task)) task.failed = true;
			else handle.retire(task.identity);
		} catch { task.failed = true; }
	}

	// Pi polls follow-ups before prepareRequest. A turn_start/agent_start alone
	// cannot tell us whether to retire A for a retry or confirm A before B.
	const restoreRequest = wrapMethod<object, unknown[], unknown>(agent, "prepareRequest", (next, ...args) => {
		continueTask();
		return next(...args);
	});

	function stage(task: Task, message: Assistant, entryId?: string): boolean {
		try {
			if (!valid(task) || task.waiting || task.attempt) return false;
			const response = responseOf(message);
			if (!response) return false;
			let entry: ReportEntry | undefined;
			if (entryId && task.grant.transcript) {
				try {
					const observed = port.entry?.(message, entryId);
					if (observed?.entryId === entryId) entry = observed;
				} catch { /* An unproven append must use the inline representation. */ }
			}
			const handle = stageReportCandidate(port.slot, task.grant, task.identity, response, entry);
			task.attempt = { handle, message, response, ended: false };
			return true;
		} catch {
			// Neither filesystem diagnostics nor the grant may enter an RPC error.
			task.failed = true;
			return false;
		}
	}

	function settlementTiming(task: Task) {
		const completedAt = Date.now();
		const elapsedSeconds = Math.max(1, Math.round((completedAt - task.startedAt) / 1000));
		return { boundary: "settled" as const, completedAt, elapsedSeconds };
	}

	// A tool-only stop needs no assistant final. If a steer produced a
	// candidate while the reservation was live, append a decision to that
	// exact attempt instead. Never overwrite it or reuse its waiting text.
	function stopped(task: Task, kind: "failed" | "aborted") {
		const timing = settlementTiming(task);
		if (task.waiting?.handle) {
			const decision = task.waiting.providerFailure ? "failed" : kind === "failed" ? "compaction_failed" : kind;
			task.waiting.handle.confirm(task.identity, { ...timing, kind: decision });
			return;
		}
		publishReport(port.slot, task.grant, task.identity, kind === "aborted"
			? { ...timing, kind }
			: { ...timing, kind, error: COMPACTION_STOP_ERROR });
	}

	function finish(boundary: TerminalReport["boundary"], aborted: boolean): ReportSignal {
		const task = active;
		if (!task) return { state: "unconfirmed" };
		const { identity, attempt } = task;
		const { reportId } = identity;
		const unresolved: ReportSignal = { reportId, state: "unconfirmed" };
		try {
			if (!valid(task) || task.waiting) return unresolved;
			if (attempt && (!attempt.ended || (boundary === "settled" && newTurn) || !matches(attempt, attempt.message))) {
				return unresolved;
			}
			// Match WorkerActivity: an independent provider failure wins a
			// concurrent stop, except when abort actually cancelled its retry.
			if (attempt?.response.stopReason === "error" && !attempt.retryScheduled) aborted = false;
			else aborted ||= task.stop === "aborted" || attempt?.response.stopReason === "aborted";
			const failed = task.stop === "failed" || attempt?.response.stopReason === "error";
			const outcome = aborted ? "aborted" : failed ? "failed" : "completed";
			if (port.verdict(identity, boundary, outcome) !== "terminal") {
				// Retain the handle and failure precedence, not the response.
				task.waiting = { handle: attempt?.handle, providerFailure: attempt?.response.stopReason === "error" };
				task.attempt = undefined;
				return { reportId, state: "waiting" };
			}
			if (boundary === "settled" && !attempt && (aborted || task.stop === "failed") && valid(task)) {
				stopped(task, aborted ? "aborted" : "failed");
				return { reportId, state: "published" };
			}
			if (!attempt || !valid(task)) return unresolved;
			const kind = reportKind(attempt.response.stopReason, aborted);
			const completedAt = Date.now();
			attempt.handle.confirm(identity, {
				boundary, completedAt,
				elapsedSeconds: Math.max(1, Math.round((completedAt - task.startedAt) / 1000)),
				kind: task.stop === "failed" && (kind === "finished" || kind === "length") ? "compaction_failed" : kind,
			});
			return { reportId, state: "published" };
		} catch { return unresolved; }
	}

	// Usually no transcript can be promised append-only, so stage before Pi's
	// own append. Only with an explicit pinned source may the RPC listener wait
	// for that exact synchronous append. No other subscriber is delayed.
	let pending: { task: Task; message: Assistant; event: ReportFrame; send?: Send } | undefined;
	const restoreAppend = wrapMethod<object, [Assistant], string>(manager, "appendMessage", (next, message) => {
		const held = pending;
		if (!held || held.message !== message) return next(message);
		pending = undefined;
		const entryId = next(message);
		const secured = stage(held.task, message, entryId);
		held.send?.(secured ? held.event : withheld(held.event, message));
		return entryId;
	});

	function withheld(event: ReportFrame, message: Assistant): ReportFrame {
		return { ...event, message: metadata(message, true), report: { state: "unconfirmed" } };
	}

	// Observe the real session irrespective of the pipe. No copy of an ordinary
	// event is dispatched to extensions, other subscribers, or the transcript.
	function observe(event: ReportFrame): ReportSignal | undefined {
		const { type } = event;
		const message = event.message as Assistant | undefined;
		if (type === "agent_start") running = true;
		if (type === "auto_retry_start" && active?.attempt) active.attempt.retryScheduled = true;
		if (type === "agent_start" || type === "turn_start") {
			newTurn = true;
			completed = undefined;
		}
		if (message?.role === "assistant") {
			if (type === "message_start") {
				pending = undefined;
				continueTask();
			}
			if (type === "message_end") {
				newTurn = false;
				if (!active || message.stopReason === "toolUse") return;
				if (active.grant.transcript && port.entry) pending = { task: active, message, event };
				else stage(active, message);
			}
			if (type === "turn_end" && active?.attempt) {
				if (matches(active.attempt, message)) active.attempt.ended = true;
				else active.failed = true;
			}
		}
		if (type !== "agent_settled") return;
		if (Reflect.get(session, "_isEmittingAgentSettled") !== true) return { state: "unconfirmed" };
		running = false;
		pending = undefined;
		const aborted = Reflect.get(session, "_agentRunAbortRequested");
		const certain = event.aborted === aborted && (aborted === true || (completed === active && !Reflect.get(session, "isRetrying")));
		completed = undefined;
		const report: ReportSignal = certain ? finish("settled", aborted === true) : { state: "unconfirmed" };
		if (report.state !== "waiting") active = undefined;
		return report;
	}

	// Run the last content check at the encoder itself: an earlier ordinary
	// listener can observe or even change a message after the session hook.
	function send(event: ReportFrame, listener: Send, report?: ReportSignal) {
		if (report) return listener({ ...event, report });
		const { type } = event;
		const message = event.message as Assistant | undefined;
		const attempt = active?.failed ? undefined : active?.attempt;
		if (message?.role === "assistant") {
			if (type === "message_start") return listener({ ...event, message: metadata(message, false) });
			if (type === "message_update") {
				// Preserve every heartbeat and its usage. No synthetic text delta:
				// a single real delta or text_end could contain the entire report.
				const update = event.assistantMessageEvent as ReportFrame;
				return listener({
					type, message: metadata(message, false),
					assistantMessageEvent: { type: "report_progress", phase: update.type, contentIndex: update.contentIndex },
				});
			}
			if (pending?.event === event) {
				pending.send = listener;
				return;
			}
			if ((type === "message_end" || type === "turn_end") && message.stopReason !== "toolUse" &&
				(!attempt || !matches(attempt, message))) return listener(withheld(event, message));
		}
		if (type === "agent_end" && Array.isArray(event.messages)) {
			// Preserve usage and stop diagnostics, including prior turns, without
			// retransmitting text from a retired or unprotected attempt.
			const messages = event.messages.map(item => {
				if (item?.role !== "assistant" || (attempt?.ended && matches(attempt, item))) return item;
				return metadata(item, true);
			});
			return listener({ ...event, messages });
		}
		listener(event);
	}

	const restore = wrapMethod<object, [ReportFrame], void>(session, "_emit", (next, original) => {
		const report = observe(original);
		const prior = transport.delivery;
		transport.delivery = { original, send: listener => send(original, listener, report) };
		try { next(original); }
		finally {
			transport.delivery = prior;
			if (closed && original.type === "agent_settled") restore();
		}
	});

	return {
		continueTask,
		// A normal final need not exist yet. Both user deliveries and claimed
		// custom continuations install their actual writer in active.
		canAutoReport(live: Target): boolean {
			const task = active;
			return live.session === session && live.agent === agent && live.transport === transport &&
				running && !!task && !task.waiting && !task.stop && bound(task) &&
				!Reflect.get(session, "_agentRunAbortRequested") && port.canAutoReport?.(task) === true;
		},
		// Only the actual truncated turn at Pi's no-retry boundary can park a
		// supplement. Capture its handle, not the response or a later attempt.
		reserveNative(assistant: object) {
			const task = active;
			const attempt = task?.attempt;
			if (!task || task !== completed || newTurn || task.stop || !valid(task) ||
				!attempt?.ended || attempt.retryScheduled || attempt.response.stopReason !== "length" ||
				attempt.message !== assistant || Reflect.get(session, "_isEmittingAgentSettled") !== true ||
				Reflect.get(session, "_agentRunAbortRequested") || Reflect.get(session, "isRetrying")) return;
			const { handle } = attempt;
			const parked = () => task.waiting?.handle === handle && valid(task);
			return {
				parked,
				stop(kind: "length" | "aborted"): ReportSignal | undefined {
					const { reportId } = task.identity;
					try {
						// An abort during extension settlement precedes the public
						// boundary. Leave the original candidate for finish() then.
						if (!task.waiting) {
							if (kind === "aborted" && task.attempt?.handle === handle && valid(task)) task.stop = kind;
							return;
						}
						const outcome = kind === "length" ? "completed" : "aborted";
						if (parked() && port.verdict(task.identity, "settled", outcome) === "terminal" && valid(task)) {
							handle.confirm(task.identity, { ...settlementTiming(task), kind });
							return { reportId, state: "published" };
						}
					} catch { /* Missing proof must leave the candidate unconfirmed. */ }
					finally { if (task === active && task.waiting?.handle === handle) active = undefined; }
					return { reportId, state: "unconfirmed" };
				},
			};
		},
		// Keep the stop callback tied to the claim's original task. A stale
		// cancellation must not settle another task or a new binding.
		reserveStop() {
			const task = active;
			if (!task) return;
			return (reason: "aborted" | "failed"): ReportSignal | undefined => {
				const { reportId } = task.identity;
				try {
					if (!valid(task)) return;
					task.stop = reason;
					if (!task.waiting) return; // The real settlement is still due.
					// A parked run has no second agent_settled. Return the hint
					// on the exact reservation's stop, only after durable publication.
					if (port.verdict(task.identity, "settled", reason) === "terminal" && valid(task)) {
						stopped(task, reason);
						return { reportId, state: "published" };
					}
				} catch { /* Inconclusive evidence remains recoverable, never a success. */ }
				finally { if (task === active && task.waiting) active = undefined; }
				return { reportId, state: "unconfirmed" };
			};
		},
		unidentifiedDelivery() { active = undefined; },
		/** A custom start is neither a user delivery nor the resumption of a
		 * parked writer. Claim exactly once, after the private take receipt. */
		adoptContinuation(handle: ContinuationHandle, message: object): boolean {
			if (closed || !running || !newTurn || active || manager.getSessionId() !== sessionId) return false;
			const assignment = handle.claim(message);
			if (!assignment || assignment.identity.sessionId !== sessionId || !port.current(assignment.identity)) return false;
			active = { ...assignment, startedAt: Date.now() };
			return true;
		},
		/** Called before the existing delivery notification, never on queue ACK. */
		deliver(message: object, kind: "start" | "followUp"): ReportSignal | undefined {
			if (closed) return;
			const report = kind === "followUp" ? finish("followUp", false) : undefined;
			const previous = active;
			try {
				const assignment = port.take(message);
				if (!assignment) return report;
				const identity = reportIdentity(assignment.identity);
				if (identity.sessionId !== sessionId || JSON.stringify(identity) !== JSON.stringify(reportIdentity(assignment.grant.identity))) {
					return report;
				}
				const same = previous?.identity.reportId === identity.reportId;
				if (same) {
					if (kind !== "start" || !previous.waiting || !valid(previous) ||
						JSON.stringify(previous.identity) !== JSON.stringify(identity) ||
						previous.grant.key !== assignment.grant.key) return report;
					previous.waiting.handle?.retire(previous.identity);
				}
				active = { identity, grant: assignment.grant, startedAt: same ? previous.startedAt : Date.now() };
			} catch { /* Unmatched deliveries are never eligible for publication. */ }
			finally { if (active === previous) active = undefined; }
			return report;
		},
		dispose() {
			closed = true;
			active = pending = undefined;
			restoreAppend();
			restoreRequest();
			restoreBoundary();
			completed = undefined;
			// Do not expose a retired run's tail on a mid-run UI rebind.
			if (!running && !session.isStreaming) restore();
		},
	};
}
