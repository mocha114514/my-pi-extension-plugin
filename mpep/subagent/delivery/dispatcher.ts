import { randomUUID } from "node:crypto";
import {
	lostRpcContact, RpcFrameTooLargeError, RpcSessionMismatchError, RpcSubprocess, RpcTransportError,
} from "../rpc/client.ts";
import type { AskBridge } from "../../shared/ask.ts";
import type { RecordSubagentSource } from "../../shared/subagent-continuation.ts";
import { AnswerWait, type QuestionContext } from "./answer-wait.ts";
import { watchSilence } from "./stall.ts";
import { snapshotTerminal } from "./terminal-snapshot.ts";
import { committedRunRef } from "../mailbox/run-ref.ts";
import { COMMAND_WORK_EVENT } from "../rpc/command-work.ts";
import { REPORT_EVENT } from "../rpc/report.ts";
import type { DeleteApprovalBroker } from "../delete-approval/broker.ts";
import type { SubagentNoticeGuard } from "./notices.ts";
import type { Instance, InstancePool } from "../pool.ts";
import {
	aggregateUsage, formatToolCallItem, snapshotProgress, truncate,
	type SubagentRenderDetails,
} from "../ui/render.ts";
import { finalizeOutcome, TOKEN_LIMIT_NOTICE, withDeliveryLease, type PromptOutcome } from "./outcome.ts";

export { TOKEN_LIMIT_NOTICE } from "./outcome.ts";

export function startUnconfirmedNotice(id: string): string {
	return `Subagent "${id}" [start_unconfirmed]: startup is still unconfirmed after 120s without progress. ` +
		"The original request is still monitored. Do not dispatch it again. Use subagent_abort with its current runRef from subagent_list to interrupt it.";
}

type ProgressUpdate = (partial: {
	content: Array<{ type: "text"; text: string }>;
	details: SubagentRenderDetails;
}) => void;

interface DeliveryControls {
	activePool(): InstancePool | undefined;
	askBridge?(): AskBridge | undefined;
	questions?: QuestionContext;
	deleteApprovals: DeleteApprovalBroker;
	generations: WeakMap<Instance, number>;
	needsReap: WeakSet<RpcSubprocess>;
	pendingPrompts: WeakSet<RpcSubprocess>;
	queueNotice(content: string, guard?: SubagentNoticeGuard): void;
}

type Delivery = NonNullable<Instance["delivery"]>;
const sources = new WeakMap<Delivery, (guard: SubagentNoticeGuard) => void>();

/** The dispatcher has installed its delivery synchronously but completion
 * awaits the prompt and then the mailbox. Pin the committed selector in
 * that gap, after trackStartup has released its original reservation. */
export function bindDispatchSource(
	record: RecordSubagentSource, pool: InstancePool, instance: Instance, runRef: string | undefined,
): void {
	try {
		const { delivery, meta } = instance;
		const { id: instanceId, sessionId, dispatchId } = meta;
		if (!delivery || !instance.client || instance.starting || meta.status !== "running") return;
		if (!runRef || !dispatchId || delivery.dispatchId !== dispatchId) return;
		// require() pins the exact lease and holding. Resolving a fresh guard
		// at completion could silently accept a reacquired lease instead.
		const verify = pool.runs.require(instance, runRef);
		sources.set(delivery, guard => {
			const { isLive } = guard;
			record(guard, { instanceId, sessionId, dispatchId, runRef }, () => {
				if (!isLive() || instance.meta.status === "running" || instance.starting || instance.delivery !== delivery ||
					pool.ownershipState(instance) !== "owned") return false;
				verify();
				return true;
			});
		});
	} catch { /* A committed dispatch is never rolled back for missing provenance. */ }
}

/** Each runner owns its own RPC listeners, prompt generations and publication authority. */
export function createRunDispatcher(controls: DeliveryControls) {
	const { activePool, deleteApprovals, generations, needsReap, pendingPrompts, queueNotice } = controls;
	/**
	 * Async completion path (mailbox model). The dispatch tool call has already
	 * returned; the full result waits in the instance until the main agent
	 * fetches it via subagent_check. Only a LIGHT steer notification is pushed:
	 * it lands at the next tool boundary mid-run, or wakes the main agent when
	 * idle. Results are never pushed in full — the main agent pulls them.
	 */
	function runInBackground(
		instance: Instance,
		task: string,
		currentPool: InstancePool,
		stallTimeoutSeconds: number = 600,
		onUpdate?: ProgressUpdate,
	): void {
		const generation = generations.get(instance);
		const { id, sessionId } = instance.meta;
		const client = instance.client;
		const delivery: NonNullable<Instance["delivery"]> = { dispatchId: instance.meta.dispatchId, cancel: new AbortController() };
		instance.delivery = delivery;
		// Drop revokes publication before it stops the client. That stop can still
		// settle this exact prompt: keep its timestamp, never its write authority.
		const sameDispatch = () => instance.delivery === delivery && instance.meta.dispatchId === delivery.dispatchId &&
			instance.client === client && instance.meta.id === id && instance.meta.sessionId === sessionId;
		const current = () => activePool() === currentPool && generations.get(instance) === generation && sameDispatch() &&
			!instance.abortInitiated && !delivery.cancel.signal.aborted;
		const running = () => current() && instance.meta.status === "running";
		const noticeKey = `delivery:${sessionId}:${delivery.dispatchId}`;
		const runRef = committedRunRef(currentPool.sessionKey, instance.meta);
		const source = { instance: id, agent: instance.meta.agent, runRef };
		const ownedRun = () => running() && currentPool.ownershipState(instance) === "owned";
		const onStartUnconfirmed = (until: AbortSignal) => {
			if (!running() || currentPool.ownershipState(instance) === "lost") return;
			// Revoking a warning is not cancellation of a prompt. The RPC receipt
			// and pendingPrompts still belong to the original abort/retirement path.
			const lifetime = AbortSignal.any([until, delivery.cancel.signal]);
			lifetime.addEventListener("abort", () => currentPool.setStartUnconfirmed(instance, delivery, false), { once: true });
			currentPool.setStartUnconfirmed(instance, delivery, true);
			queueNotice(startUnconfirmedNotice(id), {
				key: noticeKey,
				event: { eventType: "start_unconfirmed", ...source },
				isLive: () => !lifetime.aborted && ownedRun(),
			});
		};
		const onReport = (text: string) => {
			// Separate keys keep two supplements distinct through batching. A
			// subsequent completion does not erase an already accepted message.
			queueNotice(`Subagent "${id}" sent a one-way supplement, not a final result.`, {
				key: `${noticeKey}:report:${randomUUID()}`,
				event: { eventType: "report", ...source, message: { origin: "subagent", text } },
				isLive: () => current() && currentPool.ownershipState(instance) === "owned",
			});
		};
		const onSilent = (stillSilent: () => boolean) => {
			if (!ownedRun()) return;
			queueNotice(`Subagent "${id}" has made no observable progress for ${stallTimeoutSeconds}s. The task is still running.`, {
				key: `${noticeKey}:stall`,
				event: { eventType: "stall", ...source, silenceSeconds: stallTimeoutSeconds },
				isLive: () => stillSilent() && ownedRun(),
			});
		};
		let warned = false;
		const onDelayed = () => {
			if (warned) return;
			warned = true;
			queueNotice(`Delivery for "${instance.meta.id}" is waiting for mailbox storage; it will retry without rerunning the task.`, {
				key: noticeKey, event: { eventType: "delivery_delayed", ...source }, isLive: running,
			});
		};
		instance.runPromise = (async () => {
			let observed: PromptOutcome = { output: "" };
			let candidate: PromptOutcome | undefined;
			// Only the active dispatch may stage an observation. Retirement can take
			// it synchronously, but publication still belongs to the lease holder.
			const stage = (outcome: PromptOutcome | undefined) => {
				if (client && generations.get(instance) === generation && sameDispatch() && !instance.abortInitiated) {
					delivery.staged = outcome && { client, observed: outcome };
				}
			};
			const observe = (outcome: PromptOutcome) => {
				observed = outcome;
				stage(outcome);
			};
			try {
				await runPrompt(instance, task, onUpdate, {
					dispatchSignal: delivery.cancel.signal,
					taskId: delivery.dispatchId,
					isCurrent: running,
					onStartUnconfirmed,
					onReport,
					onSilent,
					stallTimeoutSeconds,
					ownership: () => currentPool.ownershipState(instance),
					setWaiting: waiting => currentPool.setWaitingAnswer(instance, delivery, waiting),
					onCandidate: next => {
						if (!next && !candidate) return;
						candidate = next;
						stage(next);
					},
					onSettled: () => {
						if (!sameDispatch()) return;
						delivery.promptEndedAt = Date.now();
						currentPool.observePromptEnd(instance, delivery);
					},
				}, observe);
			} catch (error) {
				// Only an already settled candidate can survive a transport loss.
				// Retirement owns its own copy and must not have it overwritten.
				const detail = error instanceof Error ? error.message : String(error);
				if (current()) observe({
					output: candidate?.output ?? "",
					truncated: candidate?.truncated,
					problem: candidate?.problem ? `${candidate.problem}\n${detail}` : detail,
				});
			}
			const result = finalizeOutcome(observed, currentPool.metaWithRunTiming(instance).runEndedAt);
			const committed = await withDeliveryLease(
				currentPool, instance, current, delivery.cancel.signal,
				() => currentPool.finishDelivery(instance, result), onDelayed, true,
			);
			if (!committed || !current()) return;
			const summary = result.lastError ? `was interrupted: ${truncate(result.lastError, 200)}.`
				: result.handledLocally ? "handled the input locally; no model turn started."
					: result.outputTruncated ? `has completed with partial output ${TOKEN_LIMIT_NOTICE}.` : "has completed.";
			const check = JSON.stringify({ instance: instance.meta.id, runRef });
			const guard: SubagentNoticeGuard = {
				key: noticeKey,
				event: {
					eventType: "completion", ...source,
					...(result.handledLocally && { handledLocally: result.handledLocally }),
				},
				isLive: () => current() && instance.meta.unread === true,
			};
			// Keep observation outside the retryable write and off warning paths.
			// Do not modify the guard or let a failed check suppress its notice.
			const recordSource = sources.get(delivery);
			sources.delete(delivery);
			try { recordSource?.(guard); }
			catch { /* Ordinary delivery is independent of provenance. */ }
			queueNotice(`Subagent "${instance.meta.id}" (agent: ${instance.meta.agent}) ${summary} ` +
				`Call subagent_check(${check}) for details before continuing or dropping it.`, guard);
		})().catch((error: unknown) => {
			if (current()) queueNotice(`Subagent "${instance.meta.id}" could not deliver its mailbox: ${String(error)}`, {
				key: noticeKey, event: { eventType: "delivery_failed", ...source }, isLive: current,
			});
		});
	}

	/** Run one prompt on a live client, streaming progress via onUpdate. */
	function runPrompt(
		instance: Instance,
		task: string,
		onUpdate: ProgressUpdate | undefined,
		hooks: {
			dispatchSignal: AbortSignal;
			taskId: string | undefined;
			isCurrent(): boolean;
			onStartUnconfirmed(until: AbortSignal): void;
			onReport(text: string): void;
			onSilent(stillSilent: () => boolean): void;
			stallTimeoutSeconds: number;
			ownership(): ReturnType<InstancePool["ownershipState"]>;
			setWaiting(waiting: boolean): void;
			onSettled(): void;
			onCandidate(outcome: PromptOutcome | undefined): void;
		},
		onCompleted: (outcome: PromptOutcome) => void,
	): Promise<void> {
		const client = instance.client;
		// An already-aborted signal (e.g. Esc during startup) must not send the task.
		if (!client || hooks.dispatchSignal.aborted) {
			hooks.onSettled();
			return Promise.reject(new Error(!client ? "instance has no live process" : "aborted by user"));
		}

		return new Promise<void>((resolve, reject) => {
			const promptId = randomUUID();
			// Pi command failures have a command name but no request ID. Only the
			// exact command this serialized prompt invoked can explain its receipt.
			const commandPath = task.startsWith("/") ? `command:${task.slice(1).split(" ", 1)[0]}` : undefined;
			let commandError: string | undefined;
			const previewLimit = 200;
			let currentTextItem = "";
			let previewComplete = false;
			let terminal: ReturnType<typeof snapshotTerminal> | undefined;
			let done = false;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			let pollActive = false;
			let scoped = false;
			let promptScopeOpen = false;
			let sawDerivedWork = false;
			let pendingWork = 0;
			let workError: string | undefined;
			let askError: string | undefined;
			let disposition: Awaited<ReturnType<RpcSubprocess["prompt"]>>["disposition"] | undefined;
			let ran = false;
			let activity = 0;
			let settledAborted: boolean | undefined;
			let idleStreak = 0;
			let failStreak = 0;
			let turn = 0;
			let awaitingReplyTurn = false;
			const silence = watchSilence(hooks.stallTimeoutSeconds, hooks.dispatchSignal, hooks.onSilent);
			let waitingAnswer = false;
			let waitingApproval = false;
			// Only a real wait suspends the reminder. A registered question does
			// not prevent the child from continuing unrelated work. Settlement
			// probes and mailbox I/O are not work the child can make progress on.
			const progress = () => {
				const settling = settledAborted !== undefined && !promptScopeOpen && pendingWork === 0;
				if (waitingAnswer || waitingApproval || settling) silence.pause();
				else silence.progress();
			};
			const answers = new AnswerWait({
				client, promptId, source: instance.meta.id, taskId: hooks.taskId,
				signal: hooks.dispatchSignal, isCurrent: hooks.isCurrent, ownership: hooks.ownership,
				lookup: controls.askBridge, questions: controls.questions,
				display: waiting => {
					waitingAnswer = waiting;
					progress();
					hooks.setWaiting(waiting);
				},
				interrupted: reason => { askError ??= reason; },
				mismatch: error => retire(error),
				turn: () => turn,
				resume: sentAtTurn => {
					if (done) return;
					// A successful preflight may precede agent_start, or both the new
					// turn and its settlement may have arrived before the receipt.
					if (sentAtTurn === turn) {
						awaitingReplyTurn = true;
						settledAborted = undefined;
						terminal = undefined;
					}
					touchActivity();
					confirmIdle();
				},
			});
			// Pi can close the prompt scope before or after agent_settled. Protect
			// only a terminal answer with both signals and an accepted prompt. This
			// is an interruption fallback, never permission to skip stable idle.
			const protectAnswer = () => {
				if (disposition === undefined || settledAborted !== false || promptScopeOpen || pendingWork !== 0 ||
					commandError || workError || askError || answers.hasPending || waitingApproval) return;
				if (!terminal?.output || client.hasPendingSteer) return;
				const { reason, output } = terminal;
				hooks.onCandidate({
					output,
					problem: "Subagent interrupted before stable idle was confirmed.",
					truncated: reason === "length" ? true : undefined,
				});
			};
			const touchActivity = (workProgress = true) => {
				// Any new work revokes the candidate before a synchronous retirement.
				hooks.onCandidate(undefined);
				activity++;
				idleStreak = 0;
				failStreak = 0;
				// Deferred child work can resume independently of a parent answer.
				if (answers.active()) confirmIdle();
				if (workProgress) progress();
			};
			const approvalRun = deleteApprovals.openRun({
				instanceId: instance.meta.id,
				agent: instance.meta.agent,
				client,
				// The original dispatch must still own this prompt before its lease
				// can matter. A replacement may use the very same resident client.
				dispatchSignal: hooks.dispatchSignal,
				isCurrent: () => hooks.isCurrent() ? hooks.ownership() : "lost",
				onPending: () => {
					waitingApproval = true;
					touchActivity();
				},
			});
			// Reset only the incoming line. The displayed row stays intact until
			// the next assistant actually emits previewable text.
			const resetPreview = () => {
				currentTextItem = "";
				previewComplete = false;
			};
			const updatePreview = (note: string) => {
				onUpdate?.({
					content: [{ type: "text", text: note }],
					details: {
						instanceId: instance.meta.id,
						agent: instance.meta.agent,
						...snapshotProgress(instance),
						finalOutput: "",
					},
				});
			};

			const offEvent = client.onEvent((event) => {
				if (done) return;
				if (event.type === REPORT_EVENT) {
					if (event.promptId !== promptId || typeof event.message !== "string" || !event.message.trim() ||
						!hooks.isCurrent() || !client.alive || hooks.ownership() !== "owned") return;
					// The RPC layer has authenticated the sender. Never interpret the
					// body as a command, a question, a settlement or a new turn.
					hooks.onReport(event.message);
					progress();
					return;
				}
				if (event.type === COMMAND_WORK_EVENT) {
					if (event.promptId !== promptId) return;
					const changed = !scoped || promptScopeOpen !== event.open || pendingWork !== event.pending;
					scoped = true;
					promptScopeOpen = event.open === true;
					pendingWork = Number(event.pending);
					sawDerivedWork ||= pendingWork > 0;
					if (typeof event.error === "string") workError ??= `Child prompt work failed: ${event.error}`;
					touchActivity(changed);
					protectAnswer();
					confirmIdle();
				} else if (event.type === "extension_error" && event.event === "command" && commandPath && event.extensionPath === commandPath) {
					const detail = typeof event.error === "string" && event.error.trim() ? event.error : "unknown extension error";
					commandError = `Child command /${commandPath.slice("command:".length)} failed: ${detail}`;
					touchActivity();
				} else if (event.type === "agent_start" || event.type === "turn_start") {
					turn++;
					awaitingReplyTurn = false;
					ran = true;
					terminal = undefined;
					settledAborted = undefined;
					touchActivity();
					// A command handler can await a model turn before replying to prompt.
					// Its run watchdog must take over before that reply, not after it.
					confirmIdle();
				} else if (event.type === "message_start") {
					// One dispatch can span several answers (e.g. Ask). A text block,
					// queued user message or retry signal is not an assistant boundary.
					const role = (event.message as { role?: unknown } | undefined)?.role;
					if (role === "assistant") {
						resetPreview();
						progress();
					} else if (role === "user" && settledAborted !== undefined) {
						// An ordinary steer can be taken after the previous segment settled.
						// The old text cannot cover newly consumed input, even while idle.
						terminal = undefined;
						settledAborted = undefined;
						touchActivity();
					}
				} else if (event.type === "message_update") {
					ran = true;
					const delta = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
					touchActivity(delta?.delta !== "");
					if (delta?.type === "text_delta" && typeof delta.delta === "string") {
						// Keep one lookahead character to distinguish exactly-full from
						// truncated lines. Only agent_end supplies the delivery payload.
						if (!previewComplete) {
							const prefix = currentTextItem + delta.delta.slice(0, previewLimit + 1 - currentTextItem.length);
							previewComplete = prefix.length > previewLimit || prefix.includes("\n");
							currentTextItem = previewComplete ? truncate(prefix, previewLimit) : prefix;
						}
						// Neither whitespace nor a synthetic truncation marker is content.
						if (currentTextItem.slice(0, previewLimit).trim()) {
							const last = instance.displayItems.at(-1);
							if (last?.type === "text") last.text = currentTextItem;
							else instance.displayItems.push({ type: "text", text: currentTextItem });
						}
						updatePreview("subagent running");
					}
				} else if (event.type === "tool_execution_start") {
					ran = true;
					touchActivity();
					resetPreview();
					const text = formatToolCallItem(String(event.toolName ?? "?"), (event.args ?? {}) as Record<string, unknown>);
					instance.displayItems.push({ type: "toolCall", text });
					updatePreview("subagent running");
				} else if (event.type === "auto_retry_start") {
					// The retry may start before the next agent_start arrives.
					terminal = undefined;
					settledAborted = undefined;
					touchActivity();
				} else if (event.type === "tool_execution_update" || event.type === "turn_end" ||
					event.type === "auto_retry_end" || event.type === "compaction_start" ||
					event.type === "compaction_end" || event.type === "summarization_retry_scheduled" ||
					event.type === "summarization_retry_attempt_start" || event.type === "summarization_retry_finished") {
					touchActivity();
				} else if (event.type === "tool_execution_end") {
					touchActivity();
					if (event.toolName === "ask") {
						answers.observe(event);
						if (answers.hasPending) ran = true;
					}
					if (event.isError) {
						instance.displayItems.push({ type: "toolResult", text: String(event.toolName ?? ""), isError: true });
					}
				} else if (event.type === "agent_end") {
					ran = true;
					touchActivity();
					// NOT the finish line: retries and compaction continuations (e.g.
					// the injected compact-forewarn) resume the child after agent_end.
					// Accumulate usage per segment; the run truly ends at agent_settled.
					settledAborted = undefined;
					// Ask and approval waits can outlive this segment indefinitely.
					terminal = snapshotTerminal(event.messages);
					const segment = aggregateUsage(event.messages);
					instance.usage.turns += segment.turns;
					instance.usage.input += segment.input;
					instance.usage.output += segment.output;
					instance.usage.cacheRead += segment.cacheRead;
					instance.usage.cacheWrite += segment.cacheWrite;
					instance.usage.cost += segment.cost;
					instance.usage.contextTokens = segment.contextTokens;
				} else if (event.type === "agent_settled") {
					if (typeof event.aborted !== "boolean") {
						retire(new RpcTransportError("Invalid RPC agent_settled event: expected boolean aborted"));
						return;
					}
					ran = true;
					settledAborted = awaitingReplyTurn && !event.aborted ? undefined : event.aborted;
					touchActivity();
					protectAnswer();
					confirmIdle();
				}
			});

			// Pi can run deferred actions after emitting agent_settled. Confirm stable
			// idle and wait for scoped work; a quiet but busy child is not wedged.
			const waitForApproval = () => {
				const pending = approvalRun.hasPending();
				if (pending !== waitingApproval) {
					waitingApproval = pending;
					progress();
				}
				if (!pending) return false;
				touchActivity(false);
				pollActive = false;
				confirmIdle();
				return true;
			};
			const confirmIdle = () => {
				// Hold the single-chain guard across the probe as well as the timer.
				// Start events can arm liveness before receipt; stable idle cannot
				// complete a command whose handler hasn't returned its receipt yet.
				if (done || pollActive || (disposition === undefined && !ran && !sawDerivedWork)) return;
				pollActive = true;
				settleTimer = setTimeout(() => {
					void (async () => {
						if (done) {
							pollActive = false;
							return;
						}
						answers.retryRegistrations();
						if (waitForApproval()) return;
						const probeActivity = activity;
						try {
							const state = await client.getState();
							if (done || waitForApproval()) return;
							failStreak = 0;
							if (state.isStreaming) ran = true;
							const busy = promptScopeOpen || pendingWork > 0 || state.isStreaming ||
								state.isCompacting || state.pendingMessageCount > 0;
							// A busy reply predating a newer settlement cannot revoke that answer.
							if (busy && activity === probeActivity) hooks.onCandidate(undefined);
							idleStreak = busy || activity !== probeActivity ? 0 : idleStreak + 1;
							// Handled input may never start a run. Once work starts, only
							// agent_settled can finish it; idle alone cannot replace it.
							const delivered = disposition !== undefined && (
								(disposition === "handled" && !ran && idleStreak >= 1) ||
								(settledAborted !== undefined && idleStreak >= 2));
							// Do not seal or stage an intermediate answer.
							// No timer runs while parked. A reply, RPC activity, exit or cancellation
							// will resume or retire this exact prompt, without a new dispatch.
							if (answers.hasPending && disposition !== undefined && idleStreak >= 2 &&
								!settledAborted && !commandError && !workError && !terminal?.error) {
								pollActive = false;
								if (!answers.park()) confirmIdle();
								return;
							}
							if (!delivered && disposition !== undefined && idleStreak >= 20) {
								retire(new RpcTransportError("Subagent became idle without an RPC agent_settled event"));
								return;
							}
							if (delivered && scoped) {
								// Seal the original prompt before publishing a result.
								// A legal callback racing the probe must settle before we can finish.
								let sealed: boolean;
								try { sealed = await client.sealPrompt(promptId); }
								catch (error) {
									if (!done) retire(error instanceof RpcSessionMismatchError ? error :
										new RpcTransportError(`Could not seal subagent prompt: ${String(error)}`), lostRpcContact(error));
									return;
								}
								if (done) return;
								if (!sealed || activity !== probeActivity) {
									if (!sealed && activity === probeActivity) touchActivity(false);
									pollActive = false;
									confirmIdle();
									return;
								}
							}
							if (!delivered) {
								pollActive = false;
								confirmIdle();
								return;
							}
						} catch (error) {
							if (done) return;
							if (error instanceof RpcSessionMismatchError) {
								retire(error);
								return;
							}
							if (waitForApproval()) return;
							if (!lostRpcContact(error) && probeActivity === activity) hooks.onCandidate(undefined);
							// Probe failed. Process gone -> offExit rejects. But a LIVE
							// child that stops servicing RPC (stalled event loop) must not
							// hang this handler forever: three consecutive failures with a
							// live process = wedged, retire as an interruption.
							pollActive = false;
							if (!client.alive) return;
							if (probeActivity !== activity || ++failStreak < 3) {
								confirmIdle();
								return;
							}
							retire(new RpcTransportError("subagent stopped servicing RPC (wedged child)"), lostRpcContact(error));
							return;
						}
						finish();
					})();
				}, 500);
			};
			const finish = () => {
				if (done) return;
				done = true;
				cleanup();
				// Pi reports provider failures through agent_end. Do not mistake prose
				// from a prior turn for a successful outcome after a provider failure.
				const stopError = terminal?.error;
				const aborted = settledAborted === true || terminal?.reason === "aborted";
				const problem = commandError ?? (aborted ? "subagent run was aborted internally before finishing"
					: stopError ? `subagent run ended on a provider error: ${stopError}` : workError);
				// An orphaned question cannot promote a waiting message to a result.
				const handled = disposition === "handled";
				onCompleted({
					output: problem || askError ? "" : terminal?.output ?? "",
					problem: problem ?? askError,
					aborted: aborted ? true : undefined,
					handled: handled ? true : undefined,
					ran: ran ? true : undefined,
					truncated: terminal?.reason === "length" ? true : undefined,
				});
				resolve();
			};

			const retire = (error: RpcTransportError | RpcSessionMismatchError, lostContact = false) => {
				done = true;
				// A missed liveness probe is not evidence of a new turn or writer.
				// Protocol and identity failures, by contrast, invalidate attribution.
				if (!lostContact) hooks.onCandidate(undefined);
				cleanup();
				// A broken or replaced child must be reaped before resuming this mailbox.
				needsReap.add(client);
				const failure = client.alive ? client.killSync() : undefined;
				if (error instanceof RpcSessionMismatchError) {
					onCompleted({ output: "", problem: failure ? `${error.message}\n${failure.message}` : error.message });
					resolve();
				} else reject(failure ?? error);
			};

			const offExit = client.onExit((code, cause) => {
				// Transport close rejects all outstanding requests before this event.
				// Release the preflight fence now, not when its promise chain catches
				// up. Cancellation alone must never release a live writer's fence.
				pendingPrompts.delete(client);
				if (cause instanceof RpcSessionMismatchError) {
					retire(cause);
					return;
				}
				if (cause && !lostRpcContact(cause)) hooks.onCandidate(undefined);
				done = true;
				cleanup();
				// Only this local protocol failure has a safe, specific explanation.
				if (cause instanceof RpcFrameTooLargeError) reject(cause);
				else reject(new Error(`subagent process exited mid-run (code ${code}). ${client.stderrText()}`.trim()));
			});

			const cleanup = () => {
				// Record now, before reaping or any mailbox I/O (including sync shutdown).
				silence.close();
				answers.close();
				hooks.onSettled();
				approvalRun.close("Child prompt retired.");
				offEvent();
				offExit();
				if (settleTimer) clearTimeout(settleTimer);
				pollActive = false;
			};

			let sent = false;
			pendingPrompts.add(client);
			client.prompt(task, {
				promptId,
				onSent: () => {
					// The write callback and the matching receipt can both signal dispatch.
					if (sent || done) return;
					sent = true;
					progress();
				},
				onPreflightRejected: silence.pause,
				onStartUnconfirmed: hooks.onStartUnconfirmed,
			}).then(
				reply => {
					pendingPrompts.delete(client);
					if (done) return;
					disposition = reply.disposition;
					touchActivity(!sent);
					protectAnswer();
					confirmIdle();
				},
				(error: unknown) => {
					pendingPrompts.delete(client);
					if (done) return;
					if (error instanceof RpcTransportError || error instanceof RpcSessionMismatchError) {
						retire(error);
					} else {
						done = true;
						cleanup();
						if (commandError) {
							onCompleted({ output: "", problem: commandError });
							resolve();
						} else reject(error);
					}
				},
			);
		});
	}

	return runInBackground;
}
