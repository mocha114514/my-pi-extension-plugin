import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { AgentSession, type ExtensionContext, type PromptOptions } from "@earendil-works/pi-coding-agent";
import { readAskChannel } from "../../../shared/ask.ts";
import { wrapMethod } from "../../../shared/method-wrappers.ts";
import { bindAskHandoff } from "./ask-handoff.ts";
import { bindSettledPrompts } from "./settled-prompts.ts";
import { RESUME_WITHDRAWAL, type WithdrawnInstruction } from "./withdrawal.ts";
import { inspectPiRuntime, reviewedReportRuntime } from "../launch/pi-runtime.ts";
import { reportAdmission } from "../reports/admission.ts";
import type { ContinuationHandle } from "../reports/continuation.ts";
import type { WorkerReportReceiver } from "../reports/receiver.ts";
import type { bindReportEmission, ReportFrame, ReportTransport } from "../reports/emission.ts";

type Delivery = "steer" | "followUp";
type QueueMethod = (message: object, ...args: unknown[]) => unknown;
type WorkerAgent = Record<Delivery, QueueMethod> & { followUpMode: string };
type LiveSession = {
	sessionManager: ExtensionContext["sessionManager"];
	agent?: WorkerAgent;
	clearQueue(): unknown;
	readonly pendingMessageCount: number;
	readonly isStreaming?: boolean;
};
type Probe = { manager: LiveSession["sessionManager"]; agent?: WorkerAgent; session?: LiveSession };

// Pi exposes only the next delivery via peekQueuedMessages(), not both FIFOs.
// Keep this version-dependent shape local and refuse unsupported runtimes.
interface PendingQueue { messages: unknown[] }
type QueueAgent = WorkerAgent & {
	steeringQueue?: PendingQueue;
	followUpQueue?: PendingQueue;
	state: { streamingMessage?: object };
	signal?: AbortSignal;
	abort(): void;
};

const key = Symbol.for("mpep.christina.worker.task-queue.v1");
const carrier = process as NodeJS.Process & {
	[key]?: {
		probe?: Probe;
		prototypes: WeakSet<object>;
		reportPrototypes?: WeakSet<object>;
		reportTransports?: WeakMap<object, ReportTransport>;
		agents: WeakSet<object>;
		deliveries: WeakMap<object, Delivery>;
		ordering?: { sequence: number; position: WeakMap<object, number> };
	};
};
const shared: NonNullable<typeof carrier[typeof key]> = carrier[key] ??= {
	prototypes: new WeakSet(), agents: new WeakSet(), deliveries: new WeakMap(),
};
// A live agent can retain the original method wrappers across a module reload.
const ordering = shared.ordering ??= { sequence: 0, position: new WeakMap<object, number>() };

/** Only used inside a worker. The same context witness as idle-release identifies
 * the live session, including when a bundled CLI has its own copy of the SDK. */
function observeSession(proto: object | undefined): void {
	if (!proto || shared.prototypes.has(proto)) return;
	const idle = Object.getOwnPropertyDescriptor(proto, "isIdle");
	const getIdle = idle?.get;
	if (!idle?.configurable || !getIdle) return;
	Object.defineProperty(proto, "isIdle", {
		...idle,
		get(this: LiveSession) {
			const probe = shared.probe;
			if (probe && probe.manager === this.sessionManager) {
				probe.agent = this.agent;
				probe.session = this;
			}
			return getIdle.call(this);
		},
	});
	shared.prototypes.add(proto);
}

// Pi subscribes before session_start. Match only the reviewed RPC callbacks
// (dist and bundled CLI), never the listener's position. This is an adapter
// compatibility check, not permission to dispatch or proof of task identity.
const rpcEncoders = new Set([
	'event=>{output(toJsonEvent(event));if(event.type==="agent_settled"){checkShutdownRequested();}}',
	'event=>{output(toJsonEvent(event)),event.type==="agent_settled"&&checkShutdownRequested()}',
]);

type Subscriber = (event: ReportFrame) => void;

function observeReportTransport(proto: object | undefined): void {
	const installed = shared.reportPrototypes ??= new WeakSet();
	if (!proto || installed.has(proto) || typeof Reflect.get(proto, "subscribe") !== "function") return;
	const transports = shared.reportTransports ??= new WeakMap();
	wrapMethod<LiveSession, [Subscriber], () => void>(proto, "subscribe", function (next, listener) {
		const source = Function.prototype.toString.call(listener).replace(/\s/g, "").replace(/^\(event\)=>/, "event=>");
		if (!rpcEncoders.has(source)) return next(listener);
		const transport: ReportTransport = transports.get(this) ?? { subscribers: 0 };
		transports.set(this, transport);
		const detach = next(event => {
			const delivery = transport.delivery;
			if (delivery?.original === event) delivery.send(listener);
			else listener(event);
		});
		transport.subscribers++;
		let attached = true;
		return () => {
			if (!attached) return;
			attached = false;
			transport.subscribers--;
			detach();
		};
	});
	installed.add(proto);
}

function configureAgent(agent: WorkerAgent): boolean {
	try {
		if (!shared.agents.has(agent)) {
			const steer = agent.steer;
			const followUp = agent.followUp;
			if (typeof steer !== "function" || typeof followUp !== "function" ||
				(agent.followUpMode !== "all" && agent.followUpMode !== "one-at-a-time")) return false;
			const mark = (kind: Delivery, method: QueueMethod) => function (this: WorkerAgent, message: object, ...args: unknown[]) {
				if (message && typeof message === "object") {
					shared.deliveries.set(message, kind);
					ordering.position.set(message, ++ordering.sequence);
				}
				return method.call(this, message, ...args);
			};
			Object.defineProperties(agent, {
				steer: { value: mark("steer", steer), configurable: true, writable: true },
				followUp: { value: mark("followUp", followUp), configurable: true, writable: true },
			});
			shared.agents.add(agent);
		}
		// The RPC set_follow_up_mode command calls the SettingsManager and writes
		// to shared preferences. Set only the live worker agent's queue instead.
		agent.followUpMode = "one-at-a-time";
		return agent.followUpMode === "one-at-a-time";
	} catch {
		return false;
	}
}

function probeSession(ctx: ExtensionContext): Probe {
	const prior = shared.probe;
	const probe: Probe = { manager: ctx.sessionManager };
	shared.probe = probe;
	try { ctx.isIdle(); }
	catch { return { manager: ctx.sessionManager }; }
	finally { shared.probe = prior; }
	return probe;
}

/** Read the actual user objects, not Pi's text mirrors: equal texts in the two
 * queues can be removed from the wrong mirror at message_start. A message that
 * has already drained into the loop is not evidence of a withdrawal. */
function withdrawQueue(session: LiveSession, withdrawn?: (message: object) => void): WithdrawnInstruction[] | undefined {
	const agent = session.agent as QueueAgent | undefined;
	const steering = agent?.steeringQueue;
	const followUp = agent?.followUpQueue;
	if (!steering || !followUp || !Array.isArray(steering.messages) || !Array.isArray(followUp.messages)) return;
	const removed: Array<WithdrawnInstruction & { position: number; message: object }> = [];
	const preserved: Array<{ queue: PendingQueue; before: unknown[]; other: object[] }> = [];
	for (const [queue, mode] of [[steering, "steer"], [followUp, "followUp"]] as const) {
		const other: object[] = [];
		for (const value of queue.messages) {
			if (!value || typeof value !== "object") return;
			const message = value as { role?: string; content?: unknown };
			if (message.role !== "user") {
				other.push(value);
				continue;
			}
			const position = ordering.position.get(value);
			if (position === undefined || shared.deliveries.get(value) !== mode || !Array.isArray(message.content)) return;
			const [part] = message.content;
			if (part?.type !== "text" || typeof part.text !== "string") return;
			removed.push({ mode, text: part.text, position, message: value });
		}
		preserved.push({ queue, before: queue.messages, other });
	}
	// A drain can precede message_start (e.g. while preparing a turn). Do not
	// erase its bookkeeping or report it as removed. Retry once stopped instead.
	if (session.pendingMessageCount > removed.length) return;
	if (!removed.length) return [];
	// clearQueue resets both text mirrors and emits Pi's queue_update. Restore
	// only non-user objects in the same synchronous section, without invoking
	// sendMessage/steer or touching Subagent's identity-based notice tickets.
	try { session.clearQueue(); }
	finally {
		// Pi replaces the array on clear. A synchronous queue_update listener
		// may already have appended new items; preserve those behind the old ones.
		for (const { queue, before, other } of preserved) {
			if (other.length && queue.messages !== before) queue.messages = [...other, ...queue.messages];
		}
	}
	if (preserved.some(({ queue, before }) => queue.messages === before)) return;
	if (withdrawn) {
		// A synchronous queue_update listener may have reinserted the same
		// object. Only absence from both actual queues proves its removal.
		const retained = new Set(preserved.flatMap(({ queue }) => queue.messages));
		for (const { message } of removed) if (!retained.has(message)) withdrawn(message);
	}
	return removed
		.sort((a, b) => a.position - b.position)
		.map(({ mode, text }) => ({ mode, text }));
}

type UserTrigger = { messageType: "user"; prompt: string; images?: PromptOptions["images"] };
type QueueSession = LiveSession & Pick<AgentSession,
	"prompt" | "followUp" | "steer" | "isStreaming" | "isIdle" | "subscribe" | "sendCustomMessage"
> & {
	_isEmittingAgentSettled: boolean;
	_deferredSettledActions: Array<() => Promise<void>>;
	_startRun(trigger: UserTrigger | { messageType: "custom" }, started?: () => void): Promise<void>;
	_queuePrompt(text: string, images: PromptOptions["images"], options: PromptOptions): Promise<void>;
};

/** Installed only for the exact reserved _startRun. Pi passes
 * the prepared user object unchanged from agent.prompt to message_start, but
 * serializes a separate event envelope. Mark that envelope, not the message:
 * the nonce must never reach history, model input or a subsequent delivery. */
function markResume(
	session: QueueSession, nonce: string | undefined, isContinuation: () => boolean,
	attach?: (message: object) => void,
) {
	const agent = session.agent;
	if (!agent || typeof Reflect.get(agent, "prompt") !== "function" || typeof Reflect.get(session, "_emit") !== "function") return;
	type Envelope = { type: string; message?: object };
	const restorePrompt = wrapMethod<WorkerAgent, unknown[], Promise<void>>(agent, "prompt", async (next, ...args) => {
		if (!isContinuation() || !Array.isArray(args[0])) return next(...args);
		restorePrompt();
		// A system patch and custom messages may surround the starting user.
		// Ambiguous batches get no exemption, even if their text is identical.
		const users = args[0].filter(message => message?.role === "user");
		if (users.length !== 1) return next(...args);
		attach?.(users[0]);
		if (!nonce) return next(...args);
		const restoreEmit = wrapMethod<QueueSession, [Envelope], void>(session, "_emit", (emit, event) => {
			if (event.type !== "message_start" || event.message !== users[0]) return emit(event);
			restoreEmit();
			const marked = { ...event, [RESUME_WITHDRAWAL]: nonce };
			return emit(marked);
		});
		try { await next(...args); }
		finally { restoreEmit(); }
	});
	return restorePrompt;
}

type SupplementResult = "resume" | "continued" | "aborted" | "failed" | "unknown";

/** Pi has already gone idle. Unlike an explicit request, the supplement
 * owns no queues or priority: fence only its own deferred prompt, including
 * the second start-vs-queue check after asynchronous input and auth. */
function reserveSupplement(
	session: QueueSession, prompts: AsyncLocalStorage<PromptOptions | undefined>,
	parked: () => boolean, attach: (message: object) => void, done: (result: SupplementResult) => void,
) {
	if (!session._isEmittingAgentSettled || !session.isIdle) return;
	let closed = false;
	let stage: "offered" | "queued" | "preflight" | "starting" | "started" = "offered";
	const starting = () => stage === "starting" || stage === "started";
	let aborted = false;
	let rejection: { error: unknown } | undefined;
	let withdrawal: string | undefined;
	let restoreMark: (() => void) | undefined;
	const guards: Array<() => void> = [];
	function releaseGuards() {
		for (const restore of guards.splice(0)) restore();
	}
	const owns = () => prompts.getStore() === options;
	const options: PromptOptions = {
		source: "extension", streamingBehavior: "followUp", expandPromptTemplates: false,
		preflightResult(result) {
			if (closed || !owns()) return;
			if (result === "handled" && stage === "preflight") return finish("failed");
			if (result !== "started" || stage !== "starting") return finish("unknown");
			stage = "started";
			rejection = undefined;
			// No preflight guard may survive into the run or its nested FIFO.
			releaseGuards();
			restoreMark = markResume(session, withdrawal, owns, user => {
				checkOwner();
				attach(user);
				finish("resume");
			});
		},
	};
	const restoreAbort = wrapMethod(session, "abort", next => {
		if (starting()) aborted = true; // Pi now owns the run, including a possible aborted start.
		else finish("aborted");
		return next();
	});
	function finish(result: SupplementResult) {
		if (closed) return;
		closed = true;
		restoreAbort();
		done(result);
	}

	// A rebind can occur while before_agent_start is suspended. Reject our
	// own preparation before Pi starts a model in the replacement session.
	function checkOwner() {
		if (!closed && parked()) return;
		finish("unknown");
		throw new Error("Expired worker continuation.");
	}

	async function preflight(key: string, invoke: () => Promise<unknown>) {
		let result: unknown;
		try { result = await invoke(); }
		catch (error) {
			rejection = { error };
			throw error;
		}
		if (key === "_prepareRun") checkOwner();
		return result;
	}

	async function submit(text: string) {
		if (closed) return;
		if (!parked() || !session.isIdle || session._isEmittingAgentSettled) return finish("unknown");
		stage = "preflight";
		const restoreStart = wrapMethod<QueueSession, Parameters<QueueSession["_startRun"]>, Promise<void>>(
			session, "_startRun", (next, trigger, onStarted) => {
				if (!owns() || trigger.messageType !== "user") {
					if (!starting()) finish("continued");
				} else {
					if (closed || !parked()) return Promise.resolve();
					stage = "starting";
				}
				return next(trigger, onStarted);
			},
		);
		const restoreQueue = wrapMethod<QueueSession, Parameters<QueueSession["_queuePrompt"]>, Promise<void>>(
			session, "_queuePrompt", (next, ...args) => {
				if (args[2] !== options || !owns()) return next(...args);
				finish("continued");
				return Promise.resolve();
			},
		);
		// A missing callback alone is not a rejection. Observe failures only
		// inside Pi's pre-start steps, never from the subsequent run/finally.
		guards.push(restoreStart, restoreQueue);
		for (const key of ["_preparePrompt", "_validateModelAndAuth", "_prepareRun"]) {
			guards.push(wrapMethod<QueueSession, unknown[], Promise<unknown>>(session, key, (next, ...args) => {
				if (!owns() || closed) return next(...args);
				return preflight(key, () => next(...args));
			}));
		}
		try { await session.prompt(text, options); }
		catch (error) {
			if (rejection && rejection.error === error) finish(aborted ? "aborted" : "failed");
		} finally {
			restoreMark?.();
			releaseGuards();
			finish("unknown");
		}
	}
	return {
		requestId: ++ordering.sequence,
		submit(text: string) {
			if (closed || stage !== "offered") return;
			stage = "queued";
			session._deferredSettledActions.push(() => submit(text));
		},
		supersede() { if (!starting() && !owns()) finish("continued"); },
		withdrawn(nonce: string) {
			if (starting()) withdrawal = nonce;
			else finish("aborted");
		},
		dispose() { finish("unknown"); },
	};
}

export type ContinuationNotice = Parameters<AgentSession["sendCustomMessage"]>[0];
export type ContinuationResult = "unavailable" | "withdrawn" | "unconfirmed" | "claimed";
type Receiver = ReturnType<WorkerReportReceiver["bind"]>;
type Emitter = ReturnType<typeof bindReportEmission>;
type Start = { messageType: "custom"; message: object };
type MessageEvent = { type: string; message?: { role?: string } };

// This is a negative bound on waiting for one private pipe response. It
// never supplies evidence, retires a taken ticket or schedules another run.
const HANDOFF_WAIT_MS = 5_000;

async function received(change: Promise<void>, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return false;
	const expired = Promise.withResolvers<boolean>();
	const stop = () => expired.resolve(false);
	const timer = setTimeout(stop, HANDOFF_WAIT_MS);
	signal.addEventListener("abort", stop, { once: true });
	try { return await Promise.race([change.then(() => true), expired.promise]); }
	finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
	}
}

/** Only a private caller can offer a batch. Use Pi's real idle custom
 * path, not the public message type, a text mirror or a queue receipt.
 * An incoming ordinary instruction preempts only the unclaimed start. */
function continuationQueue(session: QueueSession, agent: QueueAgent) {
	let pending: { stop(): void; released: Promise<void> } | undefined;
	let disposed = false;

	async function run(
		receiver: Receiver, reports: Emitter, guards: readonly object[], notice: ContinuationNotice, signal?: AbortSignal,
	): Promise<ContinuationResult> {
		const idle = () => !disposed && !signal?.aborted && session.isIdle && !session._isEmittingAgentSettled &&
			!session._deferredSettledActions.length && Reflect.get(session, "_promptPreflightCount") === 0 &&
			agent.steeringQueue?.messages.length === 0 && agent.followUpQueue?.messages.length === 0;
		if (pending || !receiver.supportsHandoff || !idle() || notice.display !== false ||
			typeof session.sendCustomMessage !== "function" || typeof Reflect.get(session, "_prepareRun") !== "function" ||
			typeof Reflect.get(session, "_emitExtensionEvent") !== "function") return "unavailable";
		const live = receiver.pinContinuation(guards);
		if (!live) return "unavailable";
		const controller = new AbortController();
		const stopped = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const release = Promise.withResolvers<void>();
		const reservation = { stop: () => controller.abort(), released: release.promise };
		pending = reservation;
		const cleanup: Array<() => void> = [];
		const unhook = () => {
			for (const restore of cleanup.splice(0)) restore();
		};
		const unlock = () => {
			unhook();
			if (pending === reservation) pending = undefined;
			release.resolve();
		};
		let taken = false;
		let claimed = false;
		let handle: ContinuationHandle | undefined;
		try {
			cleanup.push(wrapMethod<QueueSession, [], Promise<void>>(session, "abort", next => {
				reservation.stop();
				return next();
			}));
			const ticket = receiver.requestContinuation(guards);
			if (!ticket) return "unavailable";
			handle = ticket;
			const offered = Promise.withResolvers<void>();
			const confirmed = Promise.withResolvers<void>();
			let taking = false;
			cleanup.push(ticket.onChange(() => (taking ? confirmed : offered).resolve()));
			// Even explicit local cancellation cannot prove whether a grant
			// has already been written to the pipe by the other endpoint.
			if (!await received(offered.promise, stopped)) return "unconfirmed";
			if (!idle() || stopped.aborted || !live()) return "withdrawn";

			// sendCustomMessage creates a fresh application object synchronously.
			// Bind it before _startRun marks the session busy, and remove the
			// start wrapper before any extension or nested send can run.
			let start: Start | undefined;
			let message: object | undefined;
			const check = () => {
				if (!message || start?.message !== message || Reflect.get(message, "role") !== "custom" || stopped.aborted || disposed ||
					Reflect.get(session, "_agentRunAbortRequested") || !live()) throw new Error("Expired worker continuation.");
			};
			const prepared = (messages: { role?: string }[]) => {
				check();
				if (messages.find(item => item.role !== "system") !== message ||
					messages.filter(item => item === message).length !== 1) throw new Error("Changed worker continuation.");
			};
			cleanup.push(wrapMethod<QueueSession, [Start], Promise<object[]>>(session, "_prepareRun", async (next, trigger) => {
				if (trigger !== start) return next(trigger);
				check();
				const messages = await next(trigger);
				prepared(messages);
				return messages;
			}));
			cleanup.push(wrapMethod<QueueAgent, [object[]], Promise<void>>(agent, "prompt", (next, messages) => {
				try { prepared(messages); }
				catch (error) {
					unhook();
					throw error;
				}
				return next(messages);
			}));

			// Pi awaits the real session event after setting streamingMessage,
			// before extension consumers, message_end persistence or the model.
			// A rejected extension listener alone would NOT stop the agent loop.
			const interrupt = (): never => {
				// Let Pi perform its own abort and settlement. Do not retain these
				// guards across unrelated native actions inside that settlement.
				unhook();
				agent.abort();
				throw new Error("Operation aborted");
			};
			cleanup.push(wrapMethod<QueueSession, [MessageEvent], Promise<void>>(session, "_emitExtensionEvent", async (next, event) => {
				if (event.type !== "message_start" || event.message?.role === "system" || event.message?.role === "assistant") {
					return next(event);
				}
				try {
					check();
					if (!message || event.message !== message || agent.state.streamingMessage !== message ||
						!agent.signal || agent.signal.aborted) throw new Error();
					taking = true;
					taken = ticket.taken(message);
					if (!taken || !await received(confirmed.promise, AbortSignal.any([stopped, agent.signal]))) throw new Error();
					check();
					if (agent.signal.aborted || agent.state.streamingMessage !== message || !reports.adoptContinuation(ticket, message)) {
						throw new Error();
					}
					claimed = true;
					unlock();
				} catch { return interrupt(); }
				return next(event);
			}));
			// The loop captures prepareRequest before dispatching any event.
			// Even a missing delivery hook must fail closed on this one run.
			cleanup.push(wrapMethod<QueueAgent, unknown[], unknown>(agent, "prepareRequest", (next, ...args) => {
				if (!claimed) return interrupt();
				return next(...args);
			}));
			const restore = wrapMethod<QueueSession, [Start], Promise<void>>(session, "_startRun", (next, trigger) => {
				restore();
				if (trigger.messageType !== "custom" || !idle() || stopped.aborted || !live() || !ticket.arm(trigger.message)) {
					return Promise.reject(new Error("Unarmed worker continuation."));
				}
				start = trigger;
				message = trigger.message;
				return next(trigger);
			});
			try {
				const completion = session.sendCustomMessage(notice, { triggerTurn: true, deliverAs: "steer" });
				restore();
				await completion;
			} finally { restore(); }
		} catch { /* Never pass private validation failures to Pi's public error channel. */ }
		finally {
			try { if (!taken) handle?.withdraw(); }
			finally { unlock(); }
		}
		return claimed ? "claimed" : taken ? "unconfirmed" : "withdrawn";
	}

	function preempt() {
		const attempt = pending;
		attempt?.stop();
		return attempt?.released;
	}
	return { run, preempt, dispose() { disposed = true; preempt(); } };
}

/** An RPC preflight can start before the tool executes and finish after Pi has
 * gone idle. Carry its own options to the atomic start-vs-queue decision; an
 * input source, body or global "next prompt" flag cannot identify that call. */
function bindCompactionQueue(ctx: ExtensionContext) {
	const session = probeSession(ctx).session as QueueSession | undefined;
	const agent = session?.agent as QueueAgent | undefined;
	const queue = agent?.followUpQueue;
	const steering = agent?.steeringQueue;
	if (!session || !queue || !Array.isArray(queue.messages) ||
		typeof Reflect.get(queue, "peek") !== "function" || typeof Reflect.get(queue, "hasItems") !== "function" ||
		typeof session._startRun !== "function" || typeof session._queuePrompt !== "function" ||
		!Array.isArray(session._deferredSettledActions)) return;

	const channel = readAskChannel(process.env);
	const answers = channel && agent && steering && Array.isArray(steering.messages) && typeof Reflect.get(queue, "drain") === "function"
		? bindAskHandoff(session, agent, queue as PendingQueue & { peek(): object[] }, steering, channel, message =>
			"role" in message && message.role === "user" && shared.deliveries.get(message) === "followUp")
		: undefined;
	const settled = bindSettledPrompts(session);
	const continuation = agent && continuationQueue(session, agent);
	const prompts = new AsyncLocalStorage<PromptOptions | undefined>();
	let admission: ReturnType<typeof reportAdmission>;
	let restoreSettlement: (() => void) | undefined;
	let settlement: { expire?: () => void } | undefined;
	let held = false;
	const restorePrompt = wrapMethod<QueueSession, Parameters<AgentSession["prompt"]>, Promise<void>>(
		session, "prompt", (next, text, options) => {
			// Use Pi's real queue (including input processing and receipts) during
			// the idle gap. Slash commands such as queue withdrawal must run now.
			const queueOnly = held && !session.isStreaming && options?.source === "rpc" && !text.startsWith("/")
				? options.streamingBehavior : undefined;
			const authorized = admission?.owns(options) ? admission : undefined;
			// B arriving during custom preparation must not be queued into a
			// start which can still fail. Keep its original preflight and promise.
			const barrier = authorized && continuation?.preempt();
			const dispatch = () => queueOnly && options
				? session[queueOnly](text, options.images, { source: "rpc" }).then(result => options.preflightResult?.(result))
				: next(text, options);
			const invoke = () => barrier ? barrier.then(dispatch) : dispatch();
			const submit = queueOnly && authorized ? () => authorized.reserve(invoke) : invoke;
			// Reserved compaction submissions already have a queue and receipt.
			// Re-enter this wrapper for the actual deferred preflight, including
			// the Ask owner check, rather than retaining a stale queue decision.
			const deferred = !queueOnly && settled?.defer(text, options, !!authorized);
			if (deferred) return deferred;
			const checkDeferred = settled?.checkFor(options);
			const answer = answers?.guardFor(text, options);
			if (!answer && !checkDeferred) return prompts.run(options, submit);
			const check = () => {
				checkDeferred?.();
				answer?.check();
			};

			// An input hook can suspend a submission across a drain, abort or rebind.
			// Check again in the same stack as Pi's actual write, before it even
			// updates the text mirror. A parked answer may start instead of queue.
			return prompts.run(options, async () => {
				check();
				const write = !queueOnly ? "_queuePrompt" : queueOnly === "steer" ? "_queueSteer" : "_queueFollowUp";
				const restoreQueue = wrapMethod<QueueSession, Parameters<QueueSession["_queuePrompt"]>, Promise<void>>(
					session, write, (commit, ...args) => {
						if (prompts.getStore() !== options || (!queueOnly && args[2] !== options)) return commit(...args);
						check();
						return answer ? answer.recordEnqueue(() => commit(...args)) : commit(...args);
					},
				);
				const restoreStart = wrapMethod<QueueSession, Parameters<QueueSession["_startRun"]>, Promise<void>>(
					session, "_startRun", (commit, trigger, started) => {
						if (trigger.messageType === "user" && prompts.getStore() === options) {
							check();
							// An idle start owns a whole run, not just this preflight.
							restore();
						}
						return commit(trigger, started);
					},
				);
				function restore() {
					restoreQueue();
					restoreStart();
				}
				try { await submit(); }
				finally { restore(); }
			});
		},
	);
	function dispose() {
		continuation?.dispose();
		restoreSettlement?.();
		admission?.dispose();
		settled?.dispose();
		answers?.dispose();
		restorePrompt();
	}

	function hold() {
		if (held || !session?.isStreaming || !queue) return;
		held = true;
		// drain() uses peek(); Pi also asks hasItems() before and after settling.
		// Leave messages and text mirrors intact for withdrawal and queue_update.
		const restorePeek = wrapMethod(queue, "peek", () => []);
		const restoreItems = wrapMethod(queue, "hasItems", () => false);
		let released = false;
		let continuation: PromptOptions | undefined;
		let dispatch: "waiting" | "preflight" | "starting" = "waiting";
		let abortDuringStart = false;
		let withdrawalNonce: string | undefined;
		const restoreStart = wrapMethod<QueueSession, Parameters<QueueSession["_startRun"]>, Promise<void>>(
			session, "_startRun", (next, trigger, started) => {
				const options = prompts.getStore();
				if (options && options === continuation) {
					if (released) return Promise.resolve();
					dispatch = "starting";
				} else if (!released && trigger.messageType === "user" && options?.streamingBehavior) {
					return session._queuePrompt(trigger.prompt, trigger.images, options);
				}
				return next(trigger, started);
			},
		);
		let restoreAbort: (() => void) | undefined;
		return {
			requestId: ++ordering.sequence,
			onlyDeferred: () => session.pendingMessageCount === queue.messages.filter(item =>
				(item as { role?: unknown })?.role === "user").length,
			// _startRun marks this exact continuation active before awaiting
			// before_agent_start. Withdrawal still clears both queues, but only
			// Pi can settle that run. A rejected preparation has no such event.
			get starting() { return dispatch === "starting"; },
			markWithdrawal(nonce: string) { withdrawalNonce = nonce; },
			release() {
				released = true;
				held = false;
				restorePeek();
				restoreItems();
				restoreAbort?.();
				// A cancelled input hook may still reach _startRun. Keep its exact
				// call fenced until the preflight unwinds, even across a rebind.
				if (dispatch !== "preflight") restoreStart();
			},
			resume(text: string, done: (result: "resume" | "failed" | "aborted") => void, attach?: (message: object) => void) {
				restoreAbort = wrapMethod(session, "abort", next => {
					if (dispatch === "starting") abortDuringStart = true;
					else if (!session.isStreaming) done("aborted");
					return next();
				});
				const submit = async () => {
					if (released) return;
					if (!session.isIdle) return done("failed");
					// As for sendUserMessage, but an unexpected concurrent start must
					// reject rather than enqueue an obsolete notice behind a real task.
					let restorePrompt: (() => void) | undefined;
					continuation = {
						source: "extension", expandPromptTemplates: false,
						preflightResult: result => {
							if (result !== "started") return done("failed");
							// Only a verified start can produce the prepared prompt. A
							// failed/rebound preparation must not arm any future event.
							if (!released && (withdrawalNonce || attach) && dispatch === "starting") {
								restorePrompt = markResume(session, withdrawalNonce, () => prompts.getStore() === continuation, attach);
							}
							done("resume");
						},
					};
					dispatch = "preflight";
					try { await session.prompt(text, continuation); }
					catch { /* No preflight receipt: rejected rather than started. */ }
					finally {
						restorePrompt?.();
						restoreStart();
						if (!released) done(abortDuringStart ? "aborted" : "failed");
					}
				};
				// prompt() itself resolves immediately inside agent_settled, losing
				// any eventual rejection. Defer the guarded submission, not its result.
				if (session._isEmittingAgentSettled) session._deferredSettledActions.unshift(submit);
				else void submit();
			},
		};
	}
	return {
		hold, dispose, answers, continuation,
		supplement(parked: () => boolean, attach: (message: object) => void, done: (result: SupplementResult) => void) {
			const batch = settlement;
			if (!batch || batch.expire || held || answers?.unanswered) return;
			const claim = reserveSupplement(session, prompts, parked, attach, result => {
				batch.expire = undefined;
				done(result);
			});
			batch.expire = claim?.dispose;
			return claim;
		},
		reportAdmission() {
			if (channel && !answers) return;
			admission ??= agent && reportAdmission(session, agent, () => prompts.getStore());
			if (!admission) return;
			// Pi skips the rest of this particular FIFO if an earlier action
			// throws. A future prompt cannot decide that abandoned claim.
			restoreSettlement ??= wrapMethod<QueueSession, [], Promise<void>>(session, "_emitAgentSettled", async next => {
				const parent = settlement;
				const batch: NonNullable<typeof settlement> = {};
				settlement = batch;
				try { await next(); }
				finally {
					settlement = parent;
					batch.expire?.();
				}
			});
			return admission.admit;
		},
	};
}

export function installWorkerTaskQueue(observeReports = false) {
	const observe = (proto: object | undefined) => {
		observeSession(proto);
		if (observeReports && reviewedReportRuntime) observeReportTransport(proto);
	};
	observe(AgentSession?.prototype);
	const { activeCli, root } = inspectPiRuntime();
	if (root && activeCli?.bundle && (activeCli.kind === "node-dist" || activeCli.kind === "bun-dist")) {
		try {
			const host = createRequire(activeCli.file);
			observe(host("./index.js").AgentSession?.prototype);
		} catch { /* A foreign prototype cannot witness the live context. */ }
	}
	return {
		bindCompactionQueue,
		reportSession(ctx: ExtensionContext) {
			if (ctx.mode !== "rpc" || !reviewedReportRuntime) return;
			const session = probeSession(ctx).session;
			const transport = session && shared.reportTransports?.get(session);
			if (session?.agent && transport?.subscribers === 1) return { session, agent: session.agent, transport };
		},
		configure(ctx: ExtensionContext): boolean {
			const { agent } = probeSession(ctx);
			return !!agent && configureAgent(agent);
		},
		withdraw(ctx: ExtensionContext, withdrawn?: (message: object) => void): WithdrawnInstruction[] | undefined {
			const { session } = probeSession(ctx);
			return session && withdrawQueue(session, withdrawn);
		},
		delivery(message: object): Delivery | undefined {
			return shared.deliveries.get(message);
		},
	};
}
