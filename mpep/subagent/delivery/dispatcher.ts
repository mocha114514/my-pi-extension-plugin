import { randomUUID } from "node:crypto";
import {
	lostRpcContact, RpcFrameTooLargeError, RpcPromptUnconfirmedError, RpcSessionMismatchError, RpcSubprocess, RpcTransportError,
} from "../rpc/client.ts";
import type { AskBridge } from "../../shared/ask.ts";
import type { RecordSubagentSource } from "../../shared/subagent-continuation.ts";
import { AnswerWait, type QuestionContext } from "./answer-wait.ts";
import { snapshotTerminal } from "./terminal-snapshot.ts";
import { committedRunRef } from "../mailbox/run-ref.ts";
import { COMMAND_WORK_EVENT } from "../rpc/command-work.ts";
import type { DeleteApprovalBroker } from "../delete-approval/broker.ts";
import type { SubagentNoticeGuard } from "./notices.ts";
import type { Instance, InstancePool } from "../pool.ts";
import {
	aggregateUsage, formatToolCallItem, snapshotProgress, truncate,
	type SubagentRenderDetails,
} from "../ui/render.ts";
import { finalizeOutcome, HANDLED_NOTICE, readSubmission, TOKEN_LIMIT_NOTICE, withDeliveryLease, type PromptOutcome } from "./outcome.ts";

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
		instance: Instance, expectsOutput: boolean, task: string, currentPool: InstancePool, onUpdate?: ProgressUpdate,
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
		const onStartUnconfirmed = (until: AbortSignal) => {
			if (!running() || currentPool.ownershipState(instance) === "lost") return;
			// Revoking a warning is not cancellation of a prompt. The RPC receipt
			// and pendingPrompts still belong to the original abort/retirement path.
			const lifetime = AbortSignal.any([until, delivery.cancel.signal]);
			lifetime.addEventListener("abort", () => currentPool.setStartUnconfirmed(instance, delivery, false), { once: true });
			currentPool.setStartUnconfirmed(instance, delivery, true);
			queueNotice(startUnconfirmedNotice(id), {
				key: noticeKey,
				isLive: () => !lifetime.aborted && running() && currentPool.ownershipState(instance) === "owned",
			});
		};
		let warned = false;
		const onDelayed = () => {
			if (warned) return;
			warned = true;
			queueNotice(`Delivery for "${instance.meta.id}" is waiting for mailbox storage; it will retry without rerunning the task.`, {
				key: noticeKey, isLive: () => current() && instance.meta.status === "running",
			});
		};
		const withLease = <T,>(attempt: () => T, retryIo = false) =>
			withDeliveryLease(currentPool, instance, current, delivery.cancel.signal, attempt, onDelayed, retryIo);
		instance.runPromise = (async () => {
			let observed: PromptOutcome = { output: "" };
			let acceptSubmission = expectsOutput;
			const read = () => withLease(() => acceptSubmission ? readSubmission(instance) : undefined, true);
			// Only the active dispatch may stage an observation. Retirement can take
			// it synchronously, but publication still belongs to the lease holder.
			const stage = (outcome: PromptOutcome | undefined) => {
				if (client && generations.get(instance) === generation && sameDispatch() && !instance.abortInitiated) {
					delivery.staged = outcome && { client, observed: outcome, expectsOutput: acceptSubmission };
				}
			};
			const timedPrompt = async (message: string, followUp = false): Promise<void> => {
				const previousEnd = delivery.promptEndedAt;
				let sent = false;
				let candidate: PromptOutcome | undefined;
				// Use the same precedence for a nudge's interrupted fallback and its
				// confirmed outcome. Only confirmation replaces the original answer.
				const combine = (outcome: PromptOutcome): PromptOutcome => followUp ? {
					...observed,
					output: outcome.aborted ? "" : observed.output.trim() ? observed.output : outcome.output,
					problem: outcome.problem ?? observed.problem,
					aborted: outcome.aborted,
					truncated: observed.truncated || outcome.truncated,
				} : outcome;
				const observe = (outcome: PromptOutcome) => {
					observed = combine(outcome);
					stage(observed);
				};
				try {
					await runPrompt(instance, message, undefined, onUpdate, {
						dispatchSignal: delivery.cancel.signal,
						taskId: delivery.dispatchId,
						isCurrent: running,
						onStartUnconfirmed: followUp ? undefined : onStartUnconfirmed,
						ownership: () => currentPool.ownershipState(instance),
						setWaiting: waiting => currentPool.setWaitingAnswer(instance, delivery, waiting),
						onCandidate: next => {
							// A structured body lives outside the assistant message. Stage its
							// terminal metadata even when there is no usable prose.
							if (next && !next.output && !acceptSubmission) return;
							if (!next && !candidate) return;
							candidate = next;
							// A nudge must not erase an already confirmed original answer.
							stage(next ? combine(next) : followUp ? observed : undefined);
						},
						onInvalidResult: problem => {
							// No payload is authoritative after a session mismatch or loss of a required answer.
							acceptSubmission = false;
							observed = { output: "", problem };
							stage(observed);
						},
						onSent: () => {
							if (sent || !sameDispatch()) return;
							sent = true;
							delivery.promptEndedAt = undefined;
						},
						onSettled: (preflightRejected) => {
							if (!sameDispatch()) return;
							// A failed write or explicit preflight rejection did not add another run.
							delivery.promptEndedAt = !followUp || (sent && !preflightRejected) ? Date.now() : previousEnd;
							currentPool.observePromptEnd(instance, delivery);
						},
					}, observe);
				} catch (error) {
					// Transport interruption during retirement does not create a terminal
					// observation; the reaper can still deliver an already observed body.
					const detail = error instanceof Error ? error.message : String(error);
					if (current()) observe({
						output: candidate?.output ?? "",
						truncated: candidate?.truncated,
						problem: candidate?.problem ? `${candidate.problem}\n${detail}` : detail,
					});
				}
			};
			await timedPrompt(task);
			let submission = expectsOutput ? await read() : undefined;
			if (expectsOutput && !submission) return;
			if (submission?.value?.state === "missing" && observed.mayNudge && !observed.truncated && !observed.problem) {
				// A handled command owns its derived turns. Do not send another prompt
				// on its behalf, or replay the nudge to cope with a storage failure.
				const nudge = await withLease(() => timedPrompt(
					"You finished without calling submit_result. Call submit_result exactly once now, with the required fields.", true,
				));
				if (!nudge) return;
				await nudge.value;
				submission = await read();
				if (!submission) return;
			}
			const result = finalizeOutcome(observed, submission?.value, currentPool.metaWithRunTiming(instance).runEndedAt);
			const committed = await withLease(() => currentPool.finishDelivery(instance, result), true);
			if (!committed || !current()) return;
			const summary = result.lastError ? `was interrupted: ${truncate(result.lastError, 200)}.`
				: observed.handled && !observed.ran && result.output === HANDLED_NOTICE ? "handled the input locally; no model turn started."
					: result.outputTruncated ? `has completed with partial output ${TOKEN_LIMIT_NOTICE}.` : "has completed.";
			const runRef = committedRunRef(currentPool.sessionKey, instance.meta);
			const check = JSON.stringify({ instance: instance.meta.id, runRef });
			const guard = { key: noticeKey, isLive: () => current() && instance.meta.unread === true };
			// Keep observation outside the retryable write and off warning paths.
			// Do not modify the guard or let a failed check suppress its notice.
			const observe = sources.get(delivery);
			sources.delete(delivery);
			try { observe?.(guard); }
			catch { /* Ordinary delivery is independent of provenance. */ }
			queueNotice(`Subagent "${instance.meta.id}" (agent: ${instance.meta.agent}) ${summary} ` +
				`Call subagent_check(${check}) for details before continuing or dropping it.`, guard);
		})().catch((error: unknown) => {
			if (current()) queueNotice(`Subagent "${instance.meta.id}" could not deliver its mailbox: ${String(error)}`, {
				key: noticeKey, isLive: current,
			});
		});
	}

	/** Run one prompt on a live client, streaming progress via onUpdate. */
	function runPrompt(
		instance: Instance,
		task: string,
		signal: AbortSignal | undefined,
		onUpdate: ProgressUpdate | undefined,
		hooks: {
			dispatchSignal: AbortSignal;
			taskId: string | undefined;
			isCurrent(): boolean;
			onStartUnconfirmed?: (until: AbortSignal) => void;
			ownership(): ReturnType<InstancePool["ownershipState"]>;
			setWaiting(waiting: boolean): void;
			onSent(): void;
			onSettled(preflightRejected: boolean): void;
			onCandidate(outcome: PromptOutcome | undefined): void;
			onInvalidResult(problem: string): void;
		},
		onCompleted: (outcome: PromptOutcome) => void,
	): Promise<void> {
		const client = instance.client;
		// An already-aborted signal (e.g. Esc during startup) must not send the task.
		if (!client || signal?.aborted) {
			hooks.onSettled(false);
			return Promise.reject(new Error(!client ? "instance has no live process" : "aborted by user"));
		}
		// Usage is per-task and reset by the dispatch site; nudge rounds of the
		// same delivery must accumulate onto it.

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
			let preflightRejected = false;
			let settledAborted: boolean | undefined;
			let idleStreak = 0;
			let failStreak = 0;
			let turn = 0;
			let awaitingReplyTurn = false;
			const answers = new AnswerWait({
				client, promptId, source: instance.meta.id, taskId: hooks.taskId,
				signal: hooks.dispatchSignal, isCurrent: hooks.isCurrent, ownership: hooks.ownership,
				lookup: controls.askBridge, questions: controls.questions, display: hooks.setWaiting,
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
					commandError || workError || askError || answers.hasPending) return;
				if (!terminal) return;
				const { reason, error: failure, output } = terminal;
				if (reason !== "stop" && reason !== "length" && reason !== "error") return;
				hooks.onCandidate({
					output,
					problem: failure ? `Subagent run ended on a provider error: ${failure}` :
						"Subagent interrupted before stable idle was confirmed.",
					truncated: reason === "length" ? true : undefined,
				});
			};
			const touchActivity = () => {
				// Any new work revokes the candidate before a synchronous retirement.
				hooks.onCandidate(undefined);
				activity++;
				idleStreak = 0;
				failStreak = 0;
				// Deferred child work can resume independently of a parent answer.
				if (answers.active()) confirmIdle();
			};
			const approvalRun = deleteApprovals.openRun({
				instanceId: instance.meta.id,
				agent: instance.meta.agent,
				client,
				// The original dispatch must still own this prompt before its lease
				// can matter. A replacement may use the very same resident client.
				dispatchSignal: hooks.dispatchSignal,
				isCurrent: () => hooks.isCurrent() ? hooks.ownership() : "lost",
				onPending: touchActivity,
			});
			// Reset only the incoming line. The displayed row stays intact until
			// the next assistant actually emits previewable text.
			const resetPreview = () => {
				currentTextItem = "";
				previewComplete = false;
			};
			const report = (note: string) => {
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
				if (event.type === COMMAND_WORK_EVENT) {
					if (event.promptId !== promptId) return;
					scoped = true;
					promptScopeOpen = event.open === true;
					pendingWork = Number(event.pending);
					sawDerivedWork ||= pendingWork > 0;
					if (typeof event.error === "string") workError ??= `Child prompt work failed: ${event.error}`;
					touchActivity();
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
					touchActivity();
					terminal = undefined;
					settledAborted = undefined;
					// A command handler can await a model turn before replying to prompt.
					// Its run watchdog must take over before that reply, not after it.
					confirmIdle();
				} else if (event.type === "message_start") {
					// One dispatch can span several answers (e.g. Ask). A text block,
					// queued user message or retry signal is not an assistant boundary.
					if ((event.message as { role?: unknown } | undefined)?.role === "assistant") resetPreview();
				} else if (event.type === "message_update") {
					ran = true;
					touchActivity();
					const delta = (event.assistantMessageEvent as { type?: string; delta?: string } | undefined);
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
						report("subagent running");
					}
				} else if (event.type === "tool_execution_start") {
					ran = true;
					touchActivity();
					resetPreview();
					const text = formatToolCallItem(String(event.toolName ?? "?"), (event.args ?? {}) as Record<string, unknown>);
					instance.displayItems.push({ type: "toolCall", text });
					report("subagent running");
				} else if (event.type === "auto_retry_start") {
					// The retry may start before the next agent_start arrives.
					touchActivity();
					terminal = undefined;
					settledAborted = undefined;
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
					touchActivity();
					ran = true;
					settledAborted = awaitingReplyTurn && !event.aborted ? undefined : event.aborted;
					protectAnswer();
					confirmIdle();
				}
			});

			// Pi can run deferred actions after emitting agent_settled. Confirm stable
			// idle and wait for scoped work; a quiet but busy child is not wedged.
			const waitForApproval = () => {
				if (!approvalRun.hasPending()) return false;
				touchActivity();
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
							// Do not seal, nudge for submit_result, or stage an intermediate answer.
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
								// Close the child-side submission gate before publishing a result.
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
									if (!sealed && activity === probeActivity) touchActivity();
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
				const aborted = settledAborted === true;
				const problem = commandError ?? (aborted ? "subagent run was aborted internally before finishing"
					: stopError ? `subagent run ended on a provider error: ${stopError}` : workError);
				if (askError) {
					// An orphaned question cannot turn a waiting message or an early
					// structured submission into a completed task.
					hooks.onInvalidResult(problem ?? askError);
					resolve();
					return;
				}
				const handled = disposition === "handled";
				onCompleted({
					output: aborted ? "" : terminal?.output ?? "",
					problem,
					aborted: aborted ? true : undefined,
					handled: handled ? true : undefined,
					ran: ran ? true : undefined,
					mayNudge: ran && !handled ? true : undefined,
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
					hooks.onInvalidResult(failure ? `${error.message}\n${failure.message}` : error.message);
					resolve();
				} else reject(failure ?? error);
			};

			const offExit = client.onExit((code, cause) => {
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

			const onAbort = () => {
				done = true;
				cleanup();
				void client.abort().catch(() => undefined);
				client.kill();
				reject(new Error("aborted by user"));
			};
			const cleanup = () => {
				// Record now, before reaping or any mailbox I/O (including sync shutdown).
				answers.close();
				hooks.onSettled(preflightRejected);
				approvalRun.close("Child prompt retired.");
				offEvent();
				offExit();
				if (settleTimer) clearTimeout(settleTimer);
				pollActive = false;
				signal?.removeEventListener("abort", onAbort);
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			pendingPrompts.add(client);
			client.prompt(task, {
				promptId,
				onSent: () => { if (!done && !preflightRejected) hooks.onSent(); },
				onPreflightRejected: () => { preflightRejected = true; },
				onStartUnconfirmed: hooks.onStartUnconfirmed,
			}).then(
				reply => {
					pendingPrompts.delete(client);
					if (done) return;
					disposition = reply.disposition;
					touchActivity();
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
						// Only a bounded follow-up can expire here. It may still write its session.
						if (error instanceof RpcPromptUnconfirmedError) needsReap.add(client);
						// An explicit business rejection needs no such quarantine.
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
