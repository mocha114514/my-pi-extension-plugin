import { randomUUID } from "node:crypto";
import {
	askReplyPrompt, requireAskReceipt, type AskBridge, type AskCard, type AskReceipt,
} from "../../../shared/ask.ts";
import type { ChristinaRpcClient } from "../../rpc-client.ts";
import { PROMPT_ACK_TIMEOUT_MS } from "./prompt.ts";

/** Enter the same mutation and interruption fences as an ordinary instruction.
 * The manager checks process ownership again after waiting for the queue. */
export type DispatchAnswer = (
	message: string,
	signal: AbortSignal,
	send: (client: ChristinaRpcClient, signal: AbortSignal) => Promise<AskReceipt>,
) => Promise<AskReceipt>;

interface QuestionOwner {
	client: ChristinaRpcClient;
	sessionId: string;
	workerId: string;
	bridge: AskBridge;
	lookup(): AskBridge | undefined;
	dispatch: DispatchAnswer;
	retire(): void;
	resuming(): void;
}

/** One logical worker task. The parent owns card contents and notifications;
 * the worker owns only the registrations and their lifetime. No polling or
 * outstanding RPC request is needed while the assistant considers a question. */
export class WorkerQuestions {
	private readonly taskId = randomUUID();
	private readonly seen = new Set<string>();
	private readonly pending = new Map<string, () => void>();
	private readonly binding: ChristinaRpcClient["abortQueue"]["binding"];
	private readonly reportTask: ChristinaRpcClient["reportTask"];
	private closed = false;
	// Pi emits the started ACK before agent_start, possibly in the same read.
	// Keep the old task's cursor through this gap even for its final answer.
	private starting = false;

	constructor(private readonly owner: QuestionOwner) {
		this.binding = owner.client.abortQueue?.binding;
		this.reportTask = owner.client.reportTask;
	}

	get waiting(): boolean { return this.pending.size > 0; }
	get resuming(): boolean { return this.starting; }
	get sessionId(): string { return this.owner.sessionId; }

	consumeStart(): void { this.starting = false; }

	observeParkedAsk(reportId: string): void {
		if (!this.waiting || this.starting || this.reportTask !== reportId) return;
		try {
			if (this.current()) this.owner.client.parkedAsk?.(reportId);
		} catch { /* A retiring Ask provider cannot establish a wait. */ }
	}

	private current(): boolean {
		const { client, bridge, lookup, sessionId } = this.owner;
		return !this.closed && client.alive && !bridge.signal.aborted &&
			this.reportTask !== null && client.reportTask === this.reportTask &&
			client.abortQueue?.binding === this.binding && (!this.binding || this.binding.sessionId === sessionId) &&
			lookup() === bridge;
	}

	private requireActive(id: string): void {
		if (!this.pending.has(id) || !this.current()) {
			throw new Error("The original Christina worker question is no longer active.");
		}
	}

	private async send(
		id: string, prompt: ReturnType<typeof askReplyPrompt>, client: ChristinaRpcClient,
		signal: AbortSignal, detachCaller: () => void,
	): Promise<AskReceipt> {
		this.requireActive(id);
		if (client !== this.owner.client) throw new Error("The Christina worker was replaced.");

		// Commit in the RPC parser, before subsequent events from the same read.
		// The promise path repeats validation because the parser isolates callback
		// exceptions. A successful commit must not recheck a task already settled.
		let accepted: AskReceipt | undefined;
		const accept = (data: unknown, detached = false): AskReceipt => {
			if (accepted) return accepted;
			const receipt = requireAskReceipt(data);
			this.requireActive(id);
			accepted = receipt;
			const cancel = this.pending.get(id)!;
			this.pending.delete(id);
			if (receipt === "started") {
				this.starting = true;
				this.owner.resuming();
			}
			// Normally ask_reply removes its own card. A late wire ACK has
			// no waiting caller, so retire that exact registration here.
			if (detached) cancel();
			return receipt;
		};
		// prompt checks the signal and submits the write synchronously. Once it
		// returns, only the transport knows whether the employee took the reply.
		signal.throwIfAborted();
		const response = client.prompt(
			prompt.message, prompt.streamingBehavior, signal, PROMPT_ACK_TIMEOUT_MS,
			undefined, data => accept(data, true), data => accept(data),
			this.reportTask ? { reportId: this.reportTask, questionId: id } : undefined,
		);
		detachCaller();
		return accept(await response);
	}

	register(card: AskCard): boolean {
		const { bridge, workerId, dispatch } = this.owner;
		const id = card.questionId;
		if (this.seen.has(id) || !this.current()) return false;
		let sending = false;
		const deliver = async (answer: string, callSignal?: AbortSignal): Promise<AskReceipt> => {
			this.requireActive(id);
			if (sending) throw new Error("This worker answer is already being delivered.");
			callSignal?.throwIfAborted();

			// A shared tool signal may cancel several queued answers, but must not
			// detach an earlier RPC waiting for its ACK. Relay it per attempt so
			// bridge and worker retirement still reach the RPC after submission.
			const beforeWrite = new AbortController();
			const cancelWait = () => beforeWrite.abort(callSignal?.reason);
			const detachCaller = () => callSignal?.removeEventListener("abort", cancelWait);
			const signal = callSignal ? AbortSignal.any([bridge.signal, beforeWrite.signal]) : bridge.signal;
			// Include the local mutation wait. Even a rejected caller can leave an
			// outstanding wire command; never re-arm the optimization on timeout.
			this.owner.client.excludeParkedAsk?.();
			sending = true;
			try {
				callSignal?.addEventListener("abort", cancelWait, { once: true });
				const prompt = askReplyPrompt("Christina", card, answer);
				return await dispatch(prompt.message, signal, (client, operation) =>
					this.send(id, prompt, client, operation, detachCaller));
			} finally {
				detachCaller();
				sending = false;
			}
		};

		const cancel = bridge.register({ card, source: `Christina worker ${workerId}`, taskId: this.taskId, deliver });
		if (!cancel) return false;
		if (!this.current()) {
			cancel();
			return false;
		}
		if (!this.seen.size) bridge.signal.addEventListener("abort", this.owner.retire, { once: true });
		this.seen.add(id);
		this.pending.set(id, cancel);
		return true;
	}

	close(): void {
		this.closed = true;
		this.owner.bridge.signal.removeEventListener("abort", this.owner.retire);
		for (const cancel of this.pending.values()) {
			try { cancel(); } catch { /* A retired parent must not block worker teardown. */ }
		}
		this.pending.clear();
	}
}
