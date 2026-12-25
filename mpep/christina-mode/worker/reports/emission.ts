import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../../shared/method-wrappers.ts";
import {
	reportIdentity, stageReportCandidate,
	type CandidateHandle, type ReportCandidate, type ReportGrant, type ReportIdentity, type TerminalReport,
} from "../../storage/report-mailbox.ts";
import type { ReportEntry } from "../../storage/report-source.ts";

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
	current(identity: ReportIdentity): boolean;
	/** Positive authorization is required even after Pi settles: Ask, approval
	 * and reserved compaction continuations can still own the same task. */
	verdict(identity: ReportIdentity, boundary: TerminalReport["boundary"]): "terminal" | "waiting";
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
};

type Task = ReportAssignment & {
	startedAt: number;
	attempt?: Attempt;
	failed?: boolean;
	waiting?: { handle?: CandidateHandle };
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
		typeof Reflect.get(agent, "prepareRequest") !== "function" || typeof Reflect.get(manager, "appendMessage") !== "function") {
		throw new Error("Unsupported worker report emitter.");
	}
	const sessionId = manager.getSessionId();
	let active: Task | undefined;
	let closed = false;
	let running = false;
	let newTurn = false;

	function valid(task: Task): boolean {
		return !closed && !task.failed && task === active && session.sessionManager === manager &&
			manager.getSessionId() === sessionId && task.identity.sessionId === sessionId && port.current(task.identity);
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

	function finish(boundary: TerminalReport["boundary"], aborted: boolean): ReportSignal {
		const task = active;
		if (!task) return { state: "unconfirmed" };
		const { identity, attempt } = task;
		const { reportId } = identity;
		const unresolved: ReportSignal = { reportId, state: "unconfirmed" };
		try {
			if (!valid(task) || task.waiting) return unresolved;
			if (port.verdict(identity, boundary) !== "terminal") {
				// Keep only the retirement authority while parked. Never reuse
				// waiting text, even if a later attempt returns the same answer.
				task.waiting = { handle: attempt?.handle };
				task.attempt = undefined;
				return { reportId, state: "waiting" };
			}
			if (!attempt?.ended || (boundary === "settled" && newTurn) ||
				!matches(attempt, attempt.message) || !valid(task)) return unresolved;
			const completedAt = Date.now();
			attempt.handle.confirm(identity, {
				boundary, completedAt,
				elapsedSeconds: Math.max(1, Math.round((completedAt - task.startedAt) / 1000)),
				kind: reportKind(attempt.response.stopReason, aborted),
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
		if (type === "agent_start" || type === "turn_start") newTurn = true;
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
		running = false;
		pending = undefined;
		const report = finish("settled", event.aborted === true);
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
		unidentifiedDelivery() { active = undefined; },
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
			// Do not expose a retired run's tail on a mid-run UI rebind.
			if (!running && !session.isStreaming) restore();
		},
	};
}
