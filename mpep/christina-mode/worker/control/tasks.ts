import type { WorkerTaskBoundary } from "../task-queue/boundaries.ts";

interface AssistantResult {
	text: string;
	error?: string;
	aborted: boolean;
	modelTruncated: boolean;
}

export interface CompletedWorkerTask extends AssistantResult {
	startedAt?: number;
	sessionId?: string;
}

function emptyResult(): AssistantResult {
	return { text: "", aborted: false, modelTruncated: false };
}

function stopError(message: Record<string, unknown>): string | undefined {
	if (message.stopReason !== "error") return;
	return (typeof message.errorMessage === "string" && message.errorMessage.trim()) || "provider error (no errorMessage reported)";
}

function applyAssistant(result: AssistantResult, value: unknown): boolean {
	const message = value as Record<string, unknown> | undefined;
	if (message?.role !== "assistant") return false;
	result.error = stopError(message);
	result.aborted = message.stopReason === "aborted";
	// A retry can replace a length stop. Only the final candidate at a task
	// boundary or settlement determines whether the report is incomplete.
	result.modelTruncated = message.stopReason === "length";
	// Ignore tool-turn narration. A length stop can include an unfinished call;
	// keep only its text, marked partial, in case no later turn replaces it.
	const toolTurn = message.stopReason === "toolUse" || (!result.modelTruncated && Array.isArray(message.content) &&
		message.content.some(block => block?.type === "toolCall"));
	const { content } = message;
	result.text = toolTurn || result.error || result.aborted ? ""
		: typeof content === "string" ? content
		: Array.isArray(content) ? content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n")
		: "";
	return true;
}

export function terminalStopError(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return;
	const last = messages.findLast(message => message?.role === "assistant") as Record<string, unknown> | undefined;
	return last && stopError(last);
}

/** An agent run can include several queued user tasks and several provider attempts.
 * A separate cursor prevents a follow-up with no text inheriting an earlier report. */
export class WorkerTasks {
	private result = emptyResult();
	private previousAttempt?: AssistantResult;
	private startedAt?: number;
	private sessionId?: string;
	private splitSinceAgentStart = false;

	get currentStartedAt(): number | undefined {
		return this.startedAt;
	}

	clear(): void {
		this.result = emptyResult();
		this.previousAttempt = undefined;
		this.startedAt = undefined;
		this.sessionId = undefined;
		this.splitSinceAgentStart = false;
	}

	agentStarted(now: number): void {
		if (this.startedAt === undefined) this.startedAt = now;
		else this.previousAttempt = this.result;
		this.result = emptyResult();
		this.splitSinceAgentStart = false;
	}

	boundary(input: WorkerTaskBoundary, now: number): CompletedWorkerTask | undefined {
		if (this.startedAt === undefined) return;
		let completed: CompletedWorkerTask | undefined;
		if (input.kind === "followUp") {
			// Some hosts continue through a new agent_start before delivering the
			// queued message. Until that delivery we cannot distinguish it from retry.
			completed = this.snapshot(this.previousAttempt ?? this.result);
			this.result = emptyResult();
			this.previousAttempt = undefined;
			this.splitSinceAgentStart = true;
			this.startedAt = now;
		}
		this.sessionId = input.sessionId;
		return completed;
	}

	assistant(message: unknown): void {
		if (applyAssistant(this.result, message)) this.previousAttempt = undefined;
	}

	agentEnded(messages: unknown): void {
		if (!this.splitSinceAgentStart && Array.isArray(messages)) {
			// Older RPC traces may report only the aggregated terminal messages.
			// Once split, that array also contains the previous tasks: use turn_end.
			for (const message of messages) this.assistant(message);
		}
	}

	settledResult(): CompletedWorkerTask {
		return this.snapshot(this.result);
	}

	private snapshot(result: AssistantResult): CompletedWorkerTask {
		return { ...result, startedAt: this.startedAt, sessionId: this.sessionId };
	}
}
