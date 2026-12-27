import * as path from "node:path";
import type { ChristinaRpcClient, RpcEvent } from "../../rpc-client.ts";
import {
	workerText,
	type ChristinaWorkerEventPayload,
} from "../../protocol.ts";
import type { WorkerCompletionOutput } from "../../storage/output-store.ts";
import { readChildAsk, type AskBridge } from "../../../shared/ask.ts";
import { WorkerQuestions, type DispatchAnswer } from "./ask.ts";
import type { DeliveryCheck, LiveReport } from "../reports/dispatch.ts";
import { readReportSignal } from "../reports/emission.ts";
import { completionNotice, reportedTask } from "./completion.ts";
import { terminalStopError, WorkerTasks, type CompletedWorkerTask } from "./tasks.ts";
import { DirectApprovalLifetime, type DirectRetirement } from "../approvals/lifetime.ts";
import type { WorkerTaskBoundary } from "../task-queue/boundaries.ts";
import {
	HEARTBEAT_TICK_MS, MAX_ACTIVITY_ITEMS, MAX_SETTLE_RETRIES, RPC_PROBE_INTERVAL_MS, SETTLE_CONFIRM_MS,
	sanitizeControlText, truncateLine, type ChristinaWorkerHooks, type WorkerActivityItem, type WorkerMeta, type WorkerStatus,
} from "../types.ts";

const TEXT_PREVIEW_LIMIT = 200;
const MAX_STATS_HYDRATION_RETRIES = 6;
const HEARTBEAT_FAILURE = "Worker stopped responding to RPC health probes.";

function formatToolCallSummary(toolName: string, args: Record<string, unknown>): string {
	const pathArg = typeof args.path === "string" ? args.path : "";
	switch (toolName) {
		case "bash":
		case "powershell":
			return `$ ${truncateLine(String(args.command ?? ""), 100)}`;
		case "read": {
			const offset = Number(args.offset);
			const limit = Number(args.limit);
			const range = offset > 0 ? `:${offset}${limit > 0 ? `-${offset + limit - 1}` : ""}` : "";
			return `read ${pathArg}${range}`;
		}
		case "write":
		case "edit":
			return `${toolName} ${pathArg}`;
		case "grep":
			return `grep /${String(args.pattern ?? "")}/ ${pathArg || "."}`;
		case "find":
			return `find ${String(args.pattern ?? "")} in ${pathArg || "."}`;
		case "ls":
			return `ls ${pathArg || "."}`;
		default:
			return toolName;
	}
}

function isStateBusy(state: Record<string, unknown>): boolean {
	// Pi 1.8 keeps isStreaming true through retry backoff and continuation.
	return Boolean(state.isStreaming) || Boolean(state.isCompacting) || Number(state.pendingMessageCount ?? 0) > 0;
}

interface ActivitySample {
	sequence: number;
	generation: number;
	branch: number;
	run: number;
	compaction: number;
	approval: number;
}

interface StateSample extends ActivitySample {
	identitySequence: number;
}

interface SettlementSample extends ActivitySample {
	client: ChristinaRpcClient;
}

interface RunSettlement {
	aborted: boolean;
	error?: string;
	checkCompactionQueue?: boolean;
}

export interface WorkerActivityPort {
	askBridge?(): AskBridge | undefined;
	dispatchAnswer?: DispatchAnswer;
	abortBlocked?(): boolean;
	currentClient(): ChristinaRpcClient | undefined;
	generation(): number;
	backgroundAllowed(client: ChristinaRpcClient): boolean;
	meta(): WorkerMeta;
	persistMeta(): void;
	refreshIdentity(state: Record<string, unknown>): boolean;
	cancelPendingApprovals(toolCallId?: string, retirement?: DirectRetirement): void;
	clearSeenApprovals(): void;
	approvalSize(): number;
	approvalRevision(): number;
	deferSettlement(): void;
	deferCompaction(): void;
	onPromptError(event: RpcEvent, formatted: string): boolean | undefined;
	promptDispatch(): { abort(reason: Error): void } | undefined;
	stallTimeoutSeconds(): number;
	workerId(): string;
	statusCall(view?: "summary" | "tree"): string;
	restartCall(): string;
	recordRunCompletion(event: ChristinaWorkerEventPayload, output?: WorkerCompletionOutput): (() => void) | void;
	hooks: ChristinaWorkerHooks;
}

/** Tracks the live run and its observational probes; does not own, launch or replace the client. */
export class WorkerActivity {
	readonly directApprovals = new DirectApprovalLifetime();
	status: WorkerStatus = "starting";
	activeTools = new Map<string, string>();
	private syntheticToolSeq = 0;
	lastActivityAt: number = Date.now();
	private lastProbeAt = 0;
	private probeFailStreak = 0;
	private pulseRevision = 0;
	private heartbeatProbe?: object;
	private silenceWarnedForRun = false;
	private currentTextItem = "";
	private previewComplete = false;
	recentItems: WorkerActivityItem[] = [];
	finalOutput = "";
	// Keep the terminal error in the existing retry/reset shape, never a
	// reference to the RPC batch, its assistant object or any content blocks.
	lastMessages: [{ role: "assistant"; stopReason: "error"; errorMessage: string; content: [] }] | undefined;
	contextTokens: number | null = 0;
	contextWindow: number | undefined;
	turns = 0;
	retryAttempt: number | undefined;
	retryReason: string | undefined;
	sawAgentEnd = false;
	private endedReport?: string;
	abortRequested = false;
	private receivedSettlement = false;
	// A Pi run can settle while its user task is waiting for one requested
	// compaction. Serials increase within this worker process, including rebinds.
	private lastCompactionRequest = 0;
	private requested?: {
		sessionId: string;
		requestId: number;
		settled: boolean;
		stop?: "aborted" | "failed";
	};
	private runSettlement?: RunSettlement;
	// A stopped task and an empty instruction queue are separate facts. A
	// positive queue observation is latched until a correlated C1 withdrawal.
	private retainedQueue?: string;
	private readonly completionWakeups: Array<() => void> = [];
	private readonly tasks = new WorkerTasks();
	private questions?: WorkerQuestions;
	private checkReplacement = false;
	private questionLoss?: "revoked" | "undeliverable";
	runGeneration = 0;
	pendingStatsHydration = false;
	private statsHydrationRetries = 0;
	branchGeneration = 0;
	private stateSample = 0;
	private identitySequence = 0;
	private identityRevision = 0;
	private observedIdentity?: ActivitySample;
	private slashIdentityRefresh?: object;
	private compactionRevision = 0;
	private compactionEnded = false;
	private compactionSample = 0;
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	settleTimer: ReturnType<typeof setTimeout> | undefined;
	private settleGeneration = 0;
	private pendingSettlement?: SettlementSample;
	private compactionTimer: ReturnType<typeof setTimeout> | undefined;
	private statsHydrationTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly notifiedExtensionErrors = new Set<string>();

	private readonly port: WorkerActivityPort;

	constructor(port: WorkerActivityPort) {
		this.port = port;
	}

	/** Task start shared by live snapshots and completion events, not an attempt start. */
	get runStartedAt(): number | undefined {
		return this.tasks.currentStartedAt;
	}

	get hasPendingAnswers(): boolean {
		return !!this.questions?.waiting;
	}

	/** A valid result may already be in the pipe when the parent detaches.
	 * It is neither an answerable card nor a completed task. Warn through the
	 * existing durable notice path without copying the question into it. */
	private undeliverableQuestion(): void {
		if (this.questionLoss === "undeliverable") return;
		this.questionLoss = "undeliverable";
		this.port.hooks.onWakeup({
			eventType: "worker_extension_error",
			summary: "A worker question could not reach the direct parent. The task is not complete.",
			workerError: workerText("Ask was unavailable when the worker reported a question."),
		});
	}

	private observeQuestion(client: ChristinaRpcClient, event: RpcEvent): void {
		const card = readChildAsk(event, client.askChannel);
		const dispatch = this.port.dispatchAnswer;
		if (!card || this.runStartedAt === undefined || this.receivedSettlement || this.sawAgentEnd) return;
		const generation = this.port.generation();
		const lookup = () => this.port.currentClient() === client && this.port.generation() === generation
			? this.port.askBridge?.() : undefined;
		const bridge = lookup();
		if (!dispatch || !bridge || bridge.signal.aborted) return this.undeliverableQuestion();
		const questions: WorkerQuestions = this.questions ?? new WorkerQuestions({
			client, bridge, lookup, dispatch, workerId: this.port.workerId(),
			sessionId: this.tasks.settledResult().sessionId ?? this.port.meta().sessionId,
			retire: () => { if (this.questions === questions) this.revokeQuestions(true); },
			resuming: () => {
				// The ACK can precede agent_start and race a previous idle sample.
				if (this.questions !== questions || !this.receivedSettlement) return;
				this.invalidateSettlement();
				this.setStatus("running");
			},
		});
		if (questions.register(card)) this.questions = questions;
		else if (bridge.signal.aborted || lookup() !== bridge) this.undeliverableQuestion();
	}

	/** Losing the provider invalidates its cards, not the worker process. A
	 * parked task has no future settlement event to clear its passive status. */
	revokeQuestions(interrupted = false): void {
		const questions = this.questions;
		// Detachment is not a task boundary. Keep the loss until a genuine
		// task split, but still report a later undeliverable card once.
		if (!interrupted || this.receivedSettlement) this.questionLoss = undefined;
		else if (questions?.waiting) this.questionLoss ??= "revoked";
		if (!questions) return;
		this.questions = undefined;
		this.checkReplacement = false;
		questions.close();
		if (this.status === "waiting_answer") {
			this.tasks.clear();
			this.setStatus("idle");
		}
	}

	prepareForLaunch(): void {
		this.directApprovals.resetClient();
		this.lastCompactionRequest = 0;
		this.retainedQueue = undefined;
		this.requested = undefined;
		// A stopped process cannot produce another settle event. Its half-finished turn must
		// not keep the replacement worker permanently ineligible for idle-only navigation.
		this.sawAgentEnd = false;
		this.abortRequested = false;
		this.receivedSettlement = false;
		this.runSettlement = undefined;
		this.completionWakeups.length = 0;
		this.revokeQuestions();
		this.tasks.clear();
		this.activeTools.clear();
		this.notifiedExtensionErrors.clear();
		this.retryAttempt = undefined;
		this.retryReason = undefined;
		this.lastProbeAt = 0;
		this.heartbeatProbe = undefined;
		this.invalidateSettlement();
		this.clearCompactionTimer();
		this.touchHeartbeat();
		this.stateSample++;
		this.compactionSample++;
		this.statsHydrationRetries = 0;
	}

	refreshStateFromRpc(
		client: ChristinaRpcClient,
		options?: { includeStats?: boolean; requireIdle?: boolean },
	): Promise<void> {
		const includeStats = options?.includeStats !== false;
		if (includeStats && this.port.backgroundAllowed(client)) this.requestStatsHydration();
		return this.sampleStateFromRpc(client, includeStats, options?.requireIdle === true);
	}

	private async sampleStateFromRpc(client: ChristinaRpcClient, includeStats: boolean, requireIdle: boolean): Promise<void> {
		if (!this.port.backgroundAllowed(client)) return;
		const sample = this.beginStateSample();
		try {
			const state = await client.getState();
			if (!this.isLatestState(client, sample)) return;
			await this.applyStateSample(client, state, sample, includeStats, requireIdle);
		} catch {
			// An observational RPC can fail; the pending hydration can retry.
		} finally {
			// An identity-only refresh can supersede a stats read. Do not lose
			// the pending hydration merely because the newer read needed no stats.
			if (this.isLatestState(client, sample)) this.retryStatsHydration(client);
		}
	}

	async refreshSlashIdentity(client: ChristinaRpcClient): Promise<void> {
		if (!this.port.backgroundAllowed(client)) return;
		const generation = this.port.generation();
		const refresh = this.slashIdentityRefresh = {};
		const isCurrent = () => this.slashIdentityRefresh === refresh && generation === this.port.generation() &&
			this.port.backgroundAllowed(client);
		try {
			while (isCurrent()) {
				const sample = this.captureActivity(++this.identitySequence);
				const state = await client.getState().catch(() => undefined);
				if (!isCurrent()) return;
				const newer = this.observedIdentity;
				if (newer && newer.sequence > sample.sequence && this.isCurrentActivity(client, newer)) return;
				// Activity may have changed the identity after this request. Re-read on
				// this writer without invalidating a newer status/stats observation.
				if (!this.isCurrentActivity(client, sample) || (newer && newer.sequence > sample.sequence)) continue;
				if (state && this.applyObservedIdentity(state, sample)) {
					this.requestStatsHydration();
					this.retryStatsHydration(client);
				}
				return;
			}
		} catch {
			// This observation cannot change the acknowledgement of the slash command.
		} finally {
			if (this.slashIdentityRefresh === refresh) this.slashIdentityRefresh = undefined;
		}
	}

	private beginStateSample(): StateSample {
		// A newer in-flight read owns the retry; do not let a timer supersede it.
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
		return { ...this.captureActivity(++this.stateSample), identitySequence: ++this.identitySequence };
	}

	private applyObservedIdentity(state: Record<string, unknown>, sample: ActivitySample): boolean {
		if (typeof state.sessionId !== "string" || typeof state.sessionFile !== "string" || !state.sessionFile ||
			(this.observedIdentity && this.observedIdentity.sequence > sample.sequence)) return false;
		this.observedIdentity = sample;
		const switched = this.port.refreshIdentity(state);
		if (switched) this.identityRevision++;
		return switched;
	}

	private captureActivity(sequence: number): ActivitySample {
		return {
			sequence,
			generation: this.port.generation(),
			branch: this.branchGeneration,
			run: this.runGeneration,
			compaction: this.compactionRevision,
			approval: this.port.approvalRevision(),
		};
	}

	private isCurrentBranch(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.port.backgroundAllowed(client) && sample.generation === this.port.generation() &&
			sample.branch === this.branchGeneration;
	}

	private isLatestState(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.isCurrentBranch(client, sample) && sample.sequence === this.stateSample;
	}

	private isCurrentActivity(client: ChristinaRpcClient, sample: ActivitySample): boolean {
		return this.isCurrentBranch(client, sample) && sample.run === this.runGeneration &&
			sample.compaction === this.compactionRevision && sample.approval === this.port.approvalRevision();
	}

	private async applyStateSample(
		client: ChristinaRpcClient,
		state: Record<string, unknown>,
		sample: StateSample,
		includeStats: boolean,
		requireIdle: boolean,
	): Promise<void> {
		if (!this.isLatestState(client, sample) || !this.isCurrentActivity(client, sample)) return;
		const switchedSession = this.applyObservedIdentity(state, { ...sample, sequence: sample.identitySequence });
		const model = state.model as { provider?: unknown; id?: unknown; contextWindow?: unknown } | undefined;
		if (typeof model?.provider === "string" && typeof model.id === "string") {
			this.port.meta().model = `${model.provider}/${model.id}`;
		}
		if (typeof model?.contextWindow === "number") this.contextWindow = model.contextWindow;
		if (typeof state.thinkingLevel === "string") this.port.meta().thinking = state.thinkingLevel;

		// A slash command may switch sessions without starting a turn. Even on
		// identity-only refreshes, eventually hydrate that session's own stats.
		if (!includeStats && !switchedSession) return;
		if (switchedSession) this.requestStatsHydration();
		const identityRevision = this.identityRevision;
		const canHydrate = () => this.isLatestState(client, sample) && this.isCurrentActivity(client, sample) &&
			identityRevision === this.identityRevision && this.port.approvalSize() === 0 &&
			!this.sawAgentEnd && !client.hasUnconfirmedPrompt() &&
			(this.isQuiescent() || (!requireIdle && this.status === "starting"));
		if (!canHydrate() || isStateBusy(state)) return;
		const sessionId = this.port.meta().sessionId;
		if (typeof state.sessionId === "string" && state.sessionId !== sessionId) return;
		const stats = await client.getSessionStats();
		// Never let an older read replace the output from a newer state sample,
		// a new session/branch, or a turn whose `turn_end` owns the increment.
		if (!canHydrate() || this.port.meta().sessionId !== sessionId) return;
		this.pendingStatsHydration = false;
		this.statsHydrationRetries = 0;
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
		const contextUsage = stats.contextUsage as { tokens?: unknown; contextWindow?: unknown } | undefined;
		if (typeof contextUsage?.tokens === "number" || contextUsage?.tokens === null) {
			this.contextTokens = contextUsage.tokens;
		}
		if (typeof contextUsage?.contextWindow === "number") this.contextWindow = contextUsage.contextWindow;
		if (typeof stats.assistantMessages === "number") this.turns = stats.assistantMessages;
	}

	private isQuiescent(): boolean {
		return this.status === "idle" || this.status === "waiting_answer" || this.status === "error";
	}

	private requestStatsHydration(): void {
		this.pendingStatsHydration = true;
		this.statsHydrationRetries = 0;
	}

	private retryStatsHydration(client: ChristinaRpcClient): void {
		if (this.pendingStatsHydration && this.isQuiescent()) this.schedulePendingStatsHydration(client);
	}

	pushActivity(item: WorkerActivityItem): void {
		this.recentItems.push(item);
		if (this.recentItems.length > MAX_ACTIVITY_ITEMS) {
			this.recentItems.splice(0, this.recentItems.length - MAX_ACTIVITY_ITEMS);
		}
	}

	touchHeartbeat(): void {
		this.pulseRevision++;
		this.lastActivityAt = Date.now();
		this.silenceWarnedForRun = false;
		this.probeFailStreak = 0;
	}

	schedulePendingStatsHydration(client: ChristinaRpcClient): void {
		if (!this.port.backgroundAllowed(client) || this.statsHydrationTimer ||
			this.statsHydrationRetries >= MAX_STATS_HYDRATION_RETRIES) return;
		const delay = Math.min(250 * 2 ** this.statsHydrationRetries, 5_000);
		this.statsHydrationTimer = setTimeout(() => {
			this.statsHydrationTimer = undefined;
			if (!this.port.backgroundAllowed(client) || !this.pendingStatsHydration || !this.isQuiescent()) return;
			// Keep the need for hydration after the retry burst, but don't keep
			// sending reads to a worker that cannot supply a usable snapshot.
			this.statsHydrationRetries++;
			void this.sampleStateFromRpc(client, true, true);
		}, delay);
		this.statsHydrationTimer.unref?.();
	}

	setStatus(next: WorkerStatus, scheduleHydration = true): void {
		// Idle Pi can still own a suspended task. Leave active runs, approval
		// pauses and transport failures authoritative over the passive wait.
		if (next === "idle" && this.questions?.resuming) next = "running";
		if (next === "idle" && this.hasPendingAnswers) next = "waiting_answer";
		if (next !== "crashed" && this.retainedQueue) next = "stalled";
		if (next !== "crashed" && this.port.approvalSize() > 0) next = "waiting_approval";
		if (this.status === next) return;
		this.status = next;
		this.port.hooks.onStateChange();
		const client = this.port.currentClient();
		if (scheduleHydration && this.isQuiescent() && this.pendingStatsHydration && client) {
			this.statsHydrationRetries = 0;
			this.retryStatsHydration(client);
		}
	}

	getActiveToolSummary(): string | undefined {
		if (this.activeTools.size === 0) return undefined;
		const values = [...this.activeTools.values()];
		const latest = values[values.length - 1]!;
		return values.length === 1 ? latest : `${latest} (+${values.length - 1} more)`;
	}

	private resetTextPreview(): void {
		this.currentTextItem = "";
		this.previewComplete = false;
	}

	/** Match truncateLine's UTF-16 and LF semantics. A line of exactly 200
	 * units still fits, so wait for one more non-LF unit before truncating.
	 * Copy only those units: a substring of one large delta can retain its
	 * entire backing string. WorkerTasks obtains the full report separately. */
	private appendTextPreview(delta: string): void {
		if (this.previewComplete) return;
		for (let i = 0; i < delta.length; i++) {
			const unit = delta[i];
			if (unit === "\n") {
				this.previewComplete = true;
				return;
			}
			this.currentTextItem += unit;
			if (this.currentTextItem.length > TEXT_PREVIEW_LIMIT) {
				this.currentTextItem = truncateLine(this.currentTextItem, TEXT_PREVIEW_LIMIT);
				this.previewComplete = true;
				return;
			}
		}
	}

	private closeDirectTurn(): void {
		this.directApprovals.closeTurn();
		if (this.port.approvalSize()) this.port.cancelPendingApprovals(undefined, "boundary");
	}

	private beginDirectTurn(): void {
		// Do not orphan a previous tree if Pi proceeds without a turn_end.
		if (this.directApprovals.hasOpenTree) this.closeDirectTurn();
		this.directApprovals.beginTurn();
		this.port.clearSeenApprovals();
	}

	handleRpcEvent(client: ChristinaRpcClient, event: { type: string; [key: string]: unknown }): void {
		// Pi can resume before the post-compaction get_state reply. Routed requests
		// may even compact after turn_start, just before the assistant starts.
		if (this.status === "compacting" && this.compactionEnded &&
			(event.type === "turn_start" || (event.type === "message_start" &&
				(event.message as { role?: unknown } | undefined)?.role === "assistant"))) {
			this.clearCompactionTimer();
			this.setStatus("running");
		}
		switch (event.type) {
			case "agent_start": {
				if (client.reportTask !== undefined && this.collectPrevious(client) === "settled") {
					this.receivedSettlement = true;
				}
				this.runGeneration += 1;
				this.invalidateSettlement();
				this.notifiedExtensionErrors.clear();
				this.touchHeartbeat();
				// A reply or a child notice can wake a parked worker. Only a new
				// ordinary user task supersedes unanswered questions; an idle probe
				// that belongs to the preceding Pi run cannot decide this.
				this.checkReplacement = this.receivedSettlement && !!this.questions?.waiting && !this.questions.resuming;
				if (this.receivedSettlement && !this.hasPendingAnswers && !this.questions?.resuming) this.tasks.clear();
				this.questions?.consumeStart();
				this.tasks.agentStarted(Date.now());
				this.sawAgentEnd = false;
				this.abortRequested = false;
				this.receivedSettlement = false;
				this.runSettlement = undefined;
				this.activeTools.clear();
				this.retryAttempt = undefined;
				this.retryReason = undefined;
				this.resetTextPreview();
				this.finalOutput = "";
				this.lastMessages = undefined;
				this.port.meta().lastError = undefined;
				this.setStatus(this.port.approvalSize() > 0 ? "waiting_approval" : "running");
				break;
			}
			case "turn_start":
			case "message_end":
			case "summarization_retry_scheduled":
			case "summarization_retry_attempt_start":
			case "summarization_retry_finished": {
				if (event.type === "summarization_retry_scheduled") client.excludeParkedAsk?.();
				// Advance `runGeneration` only on real run activity (not passive custom
				// messages emitted via `message_end` while idle).
				if (event.type === "turn_start") {
					// A provider may reuse call IDs in the next turn of this same run.
					// Only direct calls reset; relay IDs remain independent.
					this.beginDirectTurn();
					this.runGeneration += 1;
				} else if (event.type === "message_end") {
					const role = (event.message as { role?: unknown } | undefined)?.role;
					if (role === "assistant") {
						this.runGeneration += 1;
					}
				}
				this.touchHeartbeat();
				break;
			}
			case "turn_end": {
				this.closeDirectTurn();
				this.runGeneration += 1;
				this.touchHeartbeat();
				const msg = event.message as Record<string, unknown> | undefined;
				if (msg && msg.role === "assistant") {
					if (client.reportTask === undefined) this.tasks.assistant(msg);
					this.turns += 1;
					const usage = msg.usage as Record<string, unknown> | undefined;
					if (usage) {
						const total = Number(usage.totalTokens) ||
							(Number(usage.input) || 0) +
								(Number(usage.output) || 0) +
								(Number(usage.cacheRead) || 0) +
								(Number(usage.cacheWrite) || 0);
						if (total > 0) this.contextTokens = total;
					}
					this.port.hooks.onStateChange();
				}
				break;
			}
			case "message_update": {
				this.touchHeartbeat();
				const delta = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
				if (delta?.type === "text_delta" && typeof delta.delta === "string") {
					this.appendTextPreview(delta.delta);
					const last = this.recentItems.at(-1);
					if (last?.type === "text") last.text = this.currentTextItem;
					else this.pushActivity({ type: "text", text: this.currentTextItem });
					this.port.hooks.onStateChange();
				}
				break;
			}
			case "tool_execution_start": {
				this.touchHeartbeat();
				this.resetTextPreview();
				const toolName = String(event.toolName ?? "tool");
				const args = (event.args ?? {}) as Record<string, unknown>;
				const summary = formatToolCallSummary(toolName, args);
				const callKey = typeof event.toolCallId === "string"
					? event.toolCallId
					: `tool-${++this.syntheticToolSeq}`;
				if (typeof event.toolCallId === "string") {
					this.directApprovals.start(event.toolCallId, event.parentToolCallId);
				}
				this.activeTools.set(callKey, summary);
				this.pushActivity({ type: "toolCall", text: summary });
				this.port.hooks.onStateChange();
				break;
			}
			case "tool_execution_update": {
				this.touchHeartbeat();
				break;
			}
			case "tool_execution_end": {
				this.touchHeartbeat();
				if (event.toolName === "ask" && client.askChannel) {
					try { this.observeQuestion(client, event); }
					catch { this.undeliverableQuestion(); }
				}
				if (typeof event.toolCallId === "string") {
					this.activeTools.delete(event.toolCallId);
					const ended = this.directApprovals.end(event.toolCallId, event.parentToolCallId);
					if (ended !== false) this.port.cancelPendingApprovals(event.toolCallId, ended);
				} else {
					this.activeTools.clear();
				}
				const toolName = String(event.toolName ?? "tool");
				if (event.isError) {
					this.pushActivity({ type: "toolResult", text: `${toolName} failed`, isError: true });
				}
				this.port.hooks.onStateChange();
				break;
			}
			case "auto_retry_start": {
				client.excludeParkedAsk?.();
				this.touchHeartbeat();
				this.retryAttempt = typeof event.attempt === "number" ? event.attempt : (this.retryAttempt ?? 0) + 1;
				this.retryReason = typeof event.errorMessage === "string" ? event.errorMessage : undefined;
				this.pushActivity({
					type: "event",
					text: `retrying (#${this.retryAttempt})${this.retryReason ? `: ${truncateLine(this.retryReason, 80)}` : ""}`,
				});
				this.setStatus("retrying");
				break;
			}
			case "auto_retry_end": {
				this.touchHeartbeat();
				if (event.success) {
					this.retryAttempt = undefined;
					this.retryReason = undefined;
					if (this.port.approvalSize() === 0) this.setStatus("running");
				} else if (typeof event.finalError === "string") {
					this.retryReason = event.finalError;
				}
				break;
			}
			case "compaction_start": {
				client.excludeParkedAsk?.();
				this.compactionEnded = false;
				this.clearCompactionTimer();
				this.compactionRevision++;
				this.touchHeartbeat();
				this.pushActivity({ type: "event", text: "compacting worker context" });
				this.setStatus("compacting");
				break;
			}
			case "compaction_end": {
				this.compactionEnded = true;
				this.compactionRevision++;
				this.touchHeartbeat();
				this.pushActivity({
					type: "event",
					text: event.aborted ? "worker compaction aborted" : "worker compaction finished",
				});
				void this.reconcileAfterCompaction(client);
				break;
			}
			case "agent_end": {
				this.touchHeartbeat();
				this.activeTools.clear();
				if (client.reportTask === undefined) {
					this.rememberError(terminalStopError(event.messages));
					this.tasks.agentEnded(event.messages);
				}
				this.endedReport = client.reportTask ?? undefined;
				this.sawAgentEnd = true;
				this.updateUsageFromMessages(event.messages);
				this.closeDirectTurn();
				this.port.clearSeenApprovals();
				break;
			}
			case "extension_error": {
				this.touchHeartbeat();
				const extErr = typeof event.error === "string" && event.error.trim()
					? event.error.trim()
					: "Worker extension error.";
				const origin = typeof event.extensionPath === "string" ? event.extensionPath.trim() : "";
				const extName = origin ? path.basename(origin) : undefined;
				const formatted = extName ? `${extName}: ${extErr}` : extErr;
				this.pushActivity({ type: "event", text: `extension error: ${truncateLine(formatted, 120)}` });
				if (this.port.onPromptError(event, formatted)) {
					break;
				}
				this.port.meta().lastError = formatted;
				if (this.runStartedAt !== undefined && !this.sawAgentEnd) {
					// Only deduplicate within an execution. There is no shared execution
					// boundary for unattributed idle errors, so do not suppress them.
					const eventName = typeof event.event === "string" ? event.event : "";
					const key = JSON.stringify([origin, eventName, extErr]);
					if (this.notifiedExtensionErrors.has(key)) break;
					this.notifiedExtensionErrors.add(key);
				}
				this.port.hooks.onWakeup({
					eventType: "worker_extension_error",
					summary: "Worker reported an extension error.",
					workerError: workerText(sanitizeControlText(formatted, 240)),
				});
				break;
			}
			case "agent_settled": {
				// Reset at settlement: hooks can fail before agent_start, and retries can start again within one prompt.
				this.notifiedExtensionErrors.clear();
				this.touchHeartbeat();
				const canInspect = this.sawAgentEnd && !this.receivedSettlement && !this.requested && !this.questionLoss &&
					!this.abortRequested && event.aborted === false && this.retryAttempt === undefined;
				const hint = canInspect ? readReportSignal(event.report) : undefined;
				const delivery = hint?.state === "unconfirmed" && hint.reportId && hint.reportId === this.endedReport &&
					this.status === "running" && this.runStartedAt !== undefined && !this.questions &&
					!this.port.abortBlocked?.() && !this.port.approvalSize()
					? { reportId: hint.reportId, warn: false } : undefined;
				this.recordSettlement(client, {
					reportedAborted: typeof event.aborted === "boolean" ? event.aborted : undefined,
					delivery,
				});
				if (hint?.state === "waiting" && this.receivedSettlement && this.status === "waiting_answer") {
					this.questions?.observeParkedAsk(hint.reportId);
				}
				if (delivery?.warn) this.warnUnconfirmedDelivery();
				break;
			}
		}
	}

	/** A diagnostic only, after settlement bookkeeping. A failed wake must not
	 * change the task outcome, consume the ticket or interrupt the RPC reader. */
	private warnUnconfirmedDelivery(): void {
		try {
			this.port.hooks.onWakeup({
				eventType: "worker_extension_error",
				summary: "This worker report's delivery is unconfirmed.",
				workerError: workerText("No confirmed receipt for this report."),
			});
		} catch { /* The original inbox can still collect a late confirmation. */ }
	}

	private rememberError(error: string | undefined): void {
		this.lastMessages = error === undefined ? undefined : [
			{ role: "assistant", stopReason: "error", errorMessage: error, content: [] },
		];
	}

	async reconcileAfterCompaction(client: ChristinaRpcClient, retry = 0): Promise<void> {
		this.clearCompactionTimer();
		if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
		const sample = this.beginStateSample();
		const reconciliation = ++this.compactionSample;
		const previousStatus = this.status;
		if (retry === 0) this.requestStatsHydration();
		const isCurrent = () => reconciliation === this.compactionSample && this.isCurrentActivity(client, sample) &&
			this.status === previousStatus;
		const recheck = () => {
			if (this.status !== "compacting" || retry >= MAX_SETTLE_RETRIES) return;
			this.compactionTimer = setTimeout(() => {
				this.compactionTimer = undefined;
				if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
				if (isCurrent()) void this.reconcileAfterCompaction(client, retry + 1);
			}, 500);
			this.compactionTimer.unref?.();
		};
		try {
			const state = await client.getState();
			if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
			if (!isCurrent()) return;
			if (!this.isLatestState(client, sample)) return recheck();
			if (state.isCompacting) {
				// Pi can emit compaction_end before it clears isCompacting, e.g.
				// while delivering extension failure hooks. Check again instead of
				// inventing a running turn or leaving the status stuck immediately.
				recheck();
			} else {
				if (this.status === "compacting") {
					if (isStateBusy(state)) this.setStatus("running");
					else if (!this.sawAgentEnd) this.setStatus("idle", false);
				}
				// Compaction invalidates the pre-compaction settle sample. Re-arm even
				// if another queue item is pending; the new probe must prove quiescence.
				if (this.runSettlement) this.scheduleSettleConfirm(client);
			}
			// The same observation drives status and stats eligibility. No second
			// get_state can race the first and change the meaning of the result.
			await this.applyStateSample(client, state, sample, true, true);
		} catch {
			if (!this.port.backgroundAllowed(client)) return this.port.deferCompaction();
			if (!isCurrent()) return;
			if (this.runSettlement) this.scheduleSettleConfirm(client);
			else recheck();
		} finally {
			if (this.isLatestState(client, sample)) this.retryStatsHydration(client);
		}
	}

	private updateUsageFromMessages(messages: unknown): void {
		if (!Array.isArray(messages)) return;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (!msg || typeof msg !== "object") continue;
			const rec = msg as Record<string, unknown>;
			if (rec.role !== "assistant") continue;
			const usage = rec.usage as Record<string, unknown> | undefined;
			if (!usage) continue;
			const total = Number(usage.totalTokens) ||
				(Number(usage.input) || 0) +
					(Number(usage.output) || 0) +
					(Number(usage.cacheRead) || 0) +
					(Number(usage.cacheWrite) || 0);
			if (total > 0) {
				this.contextTokens = total;
				break;
			}
		}
	}

	private handleCompactionBoundary(input: Extract<WorkerTaskBoundary, { kind: "compaction" }>): void {
		const { requestId, sessionId, phase } = input;
		if (phase === "accepted") {
			if (this.requested || requestId <= this.lastCompactionRequest || this.runStartedAt === undefined ||
				sessionId !== (this.tasks.settledResult().sessionId ?? this.port.meta().sessionId)) return;
			this.lastCompactionRequest = requestId;
			this.requested = { sessionId, requestId, settled: false };
			return;
		}
		const request = this.requested;
		if (!request || request.sessionId !== sessionId || request.requestId !== requestId || request.stop) return;
		if (phase === "resume" || phase === "continued") {
			// Pi either accepted the continuation or continued natively. Leaving
			// receivedSettlement false preserves the original task's start time.
			this.requested = undefined;
			return;
		}
		// Cancellation can precede the public settlement (extension handlers
		// run first) or arrive later, during manual compaction or preflight.
		request.stop = phase;
		if (!request.settled) return;
		this.requested = undefined;
		const client = this.port.currentClient();
		if (client) this.recordSettlement(client, { stop: phase });
	}

	handleTaskBoundary(input: WorkerTaskBoundary): void {
		if (input.kind === "compaction") this.port.currentClient()?.excludeParkedAsk?.();
		if (this.receivedSettlement) return;
		if (input.kind === "compaction") return this.handleCompactionBoundary(input);
		const completedAt = Date.now();
		const previousSession = this.tasks.settledResult().sessionId;
		if (this.tasks.currentStartedAt !== undefined && (
			input.kind === "followUp" || (previousSession !== undefined && previousSession !== input.sessionId)
		)) {
			// A delivered follow-up may run inside the same agent segment. Neither
			// a queued message nor a compaction/retry is itself a task handoff.
			this.closeDirectTurn();
			this.beginDirectTurn();
		}
		if (this.questions && (this.questions.sessionId !== input.sessionId ||
			(this.checkReplacement && input.kind === "start"))) {
			this.revokeQuestions();
			this.tasks.clear();
			this.tasks.agentStarted(completedAt);
			this.tasks.boundary({ kind: "start", sessionId: input.sessionId }, completedAt);
			return;
		}
		this.checkReplacement = false;
		const previous = this.tasks.boundary(input, completedAt);
		if (!previous) return;
		this.resetTextPreview();
		this.touchHeartbeat();
		// A delivered follow-up owns the worker now. Never route a late reply
		// into it or publish the previous task's waiting text as a report.
		const unanswered = this.hasPendingAnswers || this.questionLoss;
		this.revokeQuestions();
		const client = this.port.currentClient();
		if (client && client.reportTask !== undefined) {
			this.collectPrevious(client);
			return;
		}
		if (unanswered && !previous.error && !previous.aborted) return;
		// The next user task already started. Its eventual quiescence must not
		// gate visibility of the preceding task's conclusive result.
		try { this.recordTask(previous, completedAt)?.(); }
		catch { /* A notification cannot affect the new task. */ }
	}

	private collectPrevious(client: ChristinaRpcClient) {
		// Another task has started. A may wake immediately, but may never
		// supply B's status, error or final text.
		const report = client.collectReport("previous");
		if (!report) return;
		try { report.wake(); }
		catch { /* A notification cannot affect the new task. */ }
		return report.terminal.boundary;
	}

	private legacyResult(reportedAborted?: boolean, stop?: "aborted" | "failed"): CompletedWorkerTask {
		const task = this.tasks.settledResult();
		// An abort request can race a natural finish or be rejected. Prefer Pi's
		// explicit verdict and use local intent only on older event shapes.
		const aborted = stop === "aborted" || (reportedAborted ?? this.abortRequested) || task.aborted;
		if (stop === "failed" && !aborted) task.error ??= "Requested compaction did not resume the task.";
		// During retry backoff the last assistant still describes the failed attempt.
		// Only a confirmed full abort supersedes it, never abort_retry or intent alone.
		// Change only the settlement snapshot, not the terminal error or retry log.
		if (this.abortRequested && reportedAborted === true && this.retryAttempt !== undefined) {
			task.error = undefined;
		}
		task.aborted = aborted;
		return task;
	}

	holdsCompletion(wake: () => void): boolean {
		return this.completionWakeups.includes(wake);
	}

	/** A missing RPC frame may leave this run active. Only the original
	 * authenticated cursor can turn its seal into a live settlement. */
	recoverReport(client: ChristinaRpcClient): boolean {
		const report = client.collectReport("settled");
		if (!report) return false;
		this.recordSettlement(client, { recovered: report });
		return true;
	}

	private recordSettlement(
		client: ChristinaRpcClient,
		{ reportedAborted, stop, recovered, delivery }: {
			reportedAborted?: boolean;
			stop?: "aborted" | "failed";
			recovered?: LiveReport;
			delivery?: DeliveryCheck;
		},
	): void {
		const protectedRun = client.reportTask !== undefined;
		// A whole follow-up notification can be lost. Check the displaced
		// ticket first so a later claim cannot replace the newer output.
		if (protectedRun) this.collectPrevious(client);
		const report = recovered ?? (protectedRun ? client.collectReport("settled", delivery) : undefined);
		if (this.receivedSettlement && !report) return;

		const request = this.requested;
		if (request && !request.stop && (protectedRun ? !report : reportedAborted !== true)) {
			// An idle probe cannot decide whether a reserved continuation ran.
			request.settled = true;
			return;
		}
		stop ??= request?.stop;
		if (protectedRun && !report && !this.sawAgentEnd && !stop) return;
		this.requested = undefined;
		this.receivedSettlement = true;
		this.closeDirectTurn();

		// Transport quiescence and task completion are distinct. A parked
		// Ask or an unconfirmed candidate can become idle without a result.
		const task = report ? reportedTask(report.terminal)
			: protectedRun ? undefined : this.legacyResult(reportedAborted, stop);
		if (protectedRun) this.rememberError(task?.error);
		const aborted = task?.aborted ?? false;
		this.runSettlement = {
			aborted, error: task?.error,
			checkCompactionQueue: !!stop && !this.abortRequested && !this.port.abortBlocked?.(),
		};
		// Record now; a stalled probe or the next run can defer quiescence indefinitely.
		try {
			// Settlement can beat a reply that starts the next run. Never journal
			// waiting text as a final report; keep the normal probe so prior tasks'
			// real completion wakes still drain.
			if (!report && (this.hasPendingAnswers || this.questions?.resuming) && !task?.error && !aborted) {
				this.finalOutput = "";
				this.setStatus(this.questions?.resuming ? "running" : "waiting_answer");
				return;
			}
			const interrupted = this.questionLoss;
			this.revokeQuestions();
			if (!task || (!report && interrupted && !task.error && !aborted)) {
				this.finalOutput = "";
				return;
			}
			this.finalOutput = task.text;
			const wake = report ? report.wake : this.recordTask(task, Date.now());
			if (wake) this.completionWakeups.push(wake);
		} finally {
			this.scheduleSettleConfirm(client);
		}
	}

	private recordTask(task: CompletedWorkerTask, completedAt: number): (() => void) | void {
		const { error, aborted, startedAt, text, sessionId } = task;
		const elapsedSec = startedAt === undefined ? 0 : Math.max(1, Math.round((completedAt - startedAt) / 1000));
		const truncation = task.modelTruncated ? { modelTruncated: true as const } : {};
		const output = !error && !aborted && text.trim() ? { text, sessionId, completedAt, ...truncation } : undefined;
		const event = completionNotice(this.port.workerId(), elapsedSec, task, !!output);
		return this.port.recordRunCompletion(event, output);
	}

	get settlementPending(): boolean { return this.runSettlement !== undefined; }

	get compactionQueueWarning(): string | undefined { return this.retainedQueue; }

	get checkingCompactionQueue(): boolean { return !!this.runSettlement?.checkCompactionQueue; }

	/** Only the manager's verified withdrawal path can reopen this gate. A
	 * heartbeat, queue_update or an older idle reply is not a receipt. */
	confirmQueueWithdrawal(): void {
		if (this.runSettlement) this.runSettlement.checkCompactionQueue = false;
		if (!this.retainedQueue) return;
		this.retainedQueue = undefined;
		this.touchHeartbeat();
		this.setStatus("idle");
	}

	scheduleSettleConfirm(client: ChristinaRpcClient): void {
		if (!this.runSettlement) return;
		if (!this.port.backgroundAllowed(client)) {
			this.port.deferSettlement();
			return;
		}
		this.invalidateSettlement();
		this.queueSettleConfirm({ client, ...this.captureActivity(this.settleGeneration) }, 0);
	}

	private invalidateSettlement(): void {
		this.settleGeneration++;
		this.pendingSettlement = undefined;
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
	}

	private isCurrentSettlement(sample: SettlementSample): boolean {
		return sample.sequence === this.settleGeneration && this.port.approvalSize() === 0 &&
			this.isCurrentActivity(sample.client, sample);
	}

	private queueSettleConfirm(sample: SettlementSample, attempt: number): void {
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = setTimeout(() => {
			this.settleTimer = undefined;
			void this.confirmSettled(sample.client, attempt, sample);
		}, attempt === 0 ? SETTLE_CONFIRM_MS : 500);
		this.settleTimer.unref?.();
	}

	private retrySettlement(sample: SettlementSample, attempt: number): void {
		if (!this.isCurrentSettlement(sample)) return;
		if (attempt < MAX_SETTLE_RETRIES) {
			this.queueSettleConfirm(sample, attempt + 1);
		} else {
			// Stop the rapid retry burst, but retain the event's run/approval
			// identity. A later successful heartbeat can re-arm this settlement.
			this.pendingSettlement = sample;
		}
	}

	async confirmSettled(
		client: ChristinaRpcClient,
		attempt: number,
		sample: SettlementSample = { client, ...this.captureActivity(this.settleGeneration) },
	): Promise<void> {
		const isCurrent = () => this.isCurrentSettlement(sample);
		if (!isCurrent()) return;
		try {
			const state = await client.getState();
			// The reply describes an earlier observation, not a newer run or approval pause.
			const settlement = this.runSettlement;
			if (!isCurrent() || !settlement) return;
			if (this.settlementBusy(state)) return this.retrySettlement(sample, attempt);

			this.finishSettlement(settlement, Number(state.pendingMessageCount ?? 0));
		} catch {
			// A failed probe cannot establish idleness, but neither can it
			// indefinitely suppress an independently sealed completion. Keep
			// probing normally; this neither changes status nor confirms delivery.
			if (isCurrent() && client.reportTask !== undefined) this.flushCompletions();
			this.retrySettlement(sample, attempt);
		}
	}

	private finishSettlement(settlement: RunSettlement, pending: number): void {
		// Only an interrupted continuation can finish with queued work. End
		// A (including its wakeup) now; never submit or withdraw B/C here.
		if (settlement.checkCompactionQueue && pending > 0) {
			this.retainedQueue = `Compaction continuation stopped with ${pending} queued instruction(s). ` +
				"Use christina_control abort to withdraw them and inspect the receipt before sending more work.";
			this.touchHeartbeat();
			this.pushActivity({ type: "event", text: this.retainedQueue });
		}
		this.invalidateSettlement();
		this.runSettlement = undefined;
		this.activeTools.clear();
		this.retryAttempt = undefined;
		this.retryReason = undefined;
		if (!this.hasPendingAnswers && !this.questions?.resuming) this.tasks.clear();
		this.sawAgentEnd = false;
		this.abortRequested = false;
		if (settlement.error) {
			this.port.meta().lastError = settlement.error;
			this.port.persistMeta();
		} else if (this.port.meta().lastError === HEARTBEAT_FAILURE) {
			this.port.meta().lastError = undefined;
			this.port.persistMeta();
		}
		const wakeups = this.completionWakeups.splice(0);
		try { this.setStatus(this.retainedQueue ? "stalled" : settlement.error ? "error" : "idle"); }
		finally { this.flushCompletions(wakeups); }
	}

	private flushCompletions(wakeups = this.completionWakeups.splice(0)): void {
		for (const wake of wakeups) {
			try { wake(); } catch { /* A notification cannot undo the record or block the others. */ }
		}
	}

	invalidateBranch(client: ChristinaRpcClient, clearOutput: boolean): void {
		this.branchGeneration++;
		this.invalidateSettlement();
		if (clearOutput) {
			// Leave real activity intact if a session_tree handler already started a new turn.
			if (this.status === "error" && this.port.meta().lastError === this.lastMessages?.[0].errorMessage) {
				this.port.meta().lastError = undefined;
				this.setStatus("idle");
			}
			this.lastMessages = undefined;
			this.finalOutput = "";
			this.resetTextPreview();
			this.recentItems = [];
		}
		this.contextTokens = null;
		this.requestStatsHydration();
		// A session_tree hook can finish a run on the target before the navigation
		// receipt arrives. Replace its observation, not its terminal event.
		this.scheduleSettleConfirm(client);
	}

	private settlementBusy(state: Record<string, unknown>): boolean {
		if (this.port.abortBlocked?.()) return true;
		// An interrupted continuation has no remaining consumer. Do not keep
		// retrying an idle Pi just because it is retaining independent work.
		if (this.checkingCompactionQueue) {
			return state.isStreaming !== false || state.isCompacting !== false ||
				!Number.isSafeInteger(state.pendingMessageCount) || Number(state.pendingMessageCount) < 0;
		}
		return isStateBusy(state);
	}

	private clearCompactionTimer(): void {
		if (!this.compactionTimer) return;
		clearTimeout(this.compactionTimer);
		this.compactionTimer = undefined;
	}

	clearTimers(): void {
		this.retainedQueue = undefined;
		this.requested = undefined;
		this.invalidateSettlement();
		this.runSettlement = undefined;
		this.completionWakeups.length = 0;
		this.revokeQuestions();
		this.tasks.clear();
		this.clearCompactionTimer();
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
		if (this.statsHydrationTimer) {
			clearTimeout(this.statsHydrationTimer);
			this.statsHydrationTimer = undefined;
		}
	}

	startHeartbeatMonitor(): void {
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = setInterval(() => {
			void this.checkHeartbeat();
		}, HEARTBEAT_TICK_MS);
		this.heartbeatTimer.unref?.();
	}

	private async checkHeartbeat(): Promise<void> {
		const client = this.port.currentClient();
		if (!client || !this.port.backgroundAllowed(client)) return;
		const pending = this.pendingSettlement;
		const canRecoverSettlement = () => pending !== undefined && pending.client === client &&
			this.pendingSettlement === pending && this.isCurrentSettlement(pending);
		if (pending && !canRecoverSettlement()) this.pendingSettlement = undefined;
		const shouldMonitor = () => this.port.backgroundAllowed(client) &&
			(canRecoverSettlement() || (this.status !== "stalled" &&
				(this.port.promptDispatch() !== undefined || client.hasUnconfirmedPrompt() ||
					this.status === "running" || this.status === "retrying" || this.status === "compacting")));
		if (!shouldMonitor()) return;
		this.port.hooks.onStateChange();
		if (this.port.approvalSize() > 0 || !shouldMonitor()) return;

		const now = Date.now();
		if (!this.heartbeatProbe && now - this.lastProbeAt >= RPC_PROBE_INTERVAL_MS) {
			const probe = this.heartbeatProbe = {};
			const pulse = this.pulseRevision;
			const generation = this.port.generation();
			const approval = this.port.approvalRevision();
			const isCurrent = () => this.heartbeatProbe === probe && this.pulseRevision === pulse &&
				this.port.generation() === generation && this.port.approvalRevision() === approval && shouldMonitor();
			this.lastProbeAt = now;
			try {
				const state = await client.getState();
				if (!isCurrent()) return;
				this.probeFailStreak = 0;
				if (canRecoverSettlement() && !this.settlementBusy(state)) {
					// A positive observation already proves there is work to withdraw.
					// Do not let a later empty poll erase it before C1 has a receipt.
					if (this.runSettlement?.checkCompactionQueue && Number(state.pendingMessageCount) > 0) {
						this.finishSettlement(this.runSettlement, Number(state.pendingMessageCount));
					} else this.scheduleSettleConfirm(client);
				}
			} catch {
				if (!isCurrent()) return;
				this.probeFailStreak += 1;
				if (this.probeFailStreak >= 3 && this.status !== "stalled") {
					this.port.meta().lastError = HEARTBEAT_FAILURE;
					this.port.persistMeta();
					this.setStatus("stalled");
					this.port.promptDispatch()?.abort(
						new Error(
							`Worker stopped responding to 3 consecutive RPC health probes before acknowledging the prompt; delivery status is unknown. Inspect ${this.port.statusCall()} before retrying or restarting.`,
						),
					);
					const workerId = this.port.workerId();
					this.port.hooks.onWakeup({
						eventType: "worker_unresponsive",
						failedProbes: 3,
						summary:
							"Worker process is alive but stopped responding to 3 consecutive RPC health probes. " +
							"Inspect status and coordinate with the user before restarting.",
						nextActions: [
							{ tool: "christina_status", args: { workerId } },
							{ tool: "christina_control", args: { action: "restart", workerId } },
						],
					});
					return;
				}
			} finally {
				if (this.heartbeatProbe === probe) this.heartbeatProbe = undefined;
			}
		}

		if (this.status === "stalled") return;
		const timeoutMs = this.port.stallTimeoutSeconds() * 1000;
		const silenceStart = this.lastActivityAt;
		if (timeoutMs > 0 && !this.silenceWarnedForRun && now - silenceStart >= timeoutMs) {
			this.silenceWarnedForRun = true;
			const silenceSec = Math.round((now - silenceStart) / 1000);
			const activeTool = this.getActiveToolSummary();
			const awaitingPromptAck = !activeTool && Boolean(client.hasUnconfirmedPrompt() || this.port.promptDispatch());
			const activityDesc = activeTool
				? ` currently on "${activeTool}"`
				: awaitingPromptAck
					? " awaiting prompt acknowledgement"
					: "";
			const workerId = this.port.workerId();
			this.port.hooks.onWakeup({
				eventType: "worker_heartbeat_silence",
				silenceSeconds: silenceSec,
				...(activeTool ? { activeTool } : {}),
				...(awaitingPromptAck ? { awaitingPromptAck: true } : {}),
				summary:
					`No new output or tool progress received from the worker for ${silenceSec}s${activityDesc}. ` +
					"This is not automatically an error; inspect status before deciding whether to wait, steer, or interrupt.",
				nextActions: [{ tool: "christina_status", args: { workerId } }],
			});
		}
	}

}
