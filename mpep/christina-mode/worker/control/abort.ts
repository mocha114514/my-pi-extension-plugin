import { randomUUID } from "node:crypto";
import type { ChristinaRpcClient } from "../../rpc-client.ts";
import { RESUME_WITHDRAWAL, type QueueBinding, type WithdrawnInstruction } from "../task-queue/withdrawal.ts";
import type { WorkerMutationQueue } from "./queue.ts";

type Instruction = { mode: "prompt" | "steer" | "followUp"; text: string };
type Withdrawal = ReturnType<ChristinaRpcClient["abortQueue"]["prepare"]>;

interface AbortScope {
	client: ChristinaRpcClient;
	sessionId: string;
	binding?: QueueBinding;
	current(): boolean;
	pending?: Promise<WorkerAbortResult>;
	late?: Withdrawal;
	earlierDeliveryUnknown?: boolean;
}

export interface WorkerAbortResult {
	message: string;
	abortAcknowledged: boolean;
	queueCleared: boolean;
	/** Delivery may remain ambiguous even after the transport receives an ACK. */
	promptUnconfirmed: boolean;
	notDispatched: Instruction[];
	withdrawn: WithdrawnInstruction[];
	/** Called only if the complete tool envelope would exceed the normal byte budget. */
	retain(text: string): string | undefined;
}

const BLOCKED = "Worker interruption is not confirmed. Inspect christina_status, retry abort after outstanding commands settle, or explicitly restart the worker.";

/** This is a fence on the existing mutation queue, not a second scheduler.
 * Local reservations end immediately before RPC dispatch. From that point on,
 * only a correlated worker receipt can identify a withdrawn instruction. */
export class WorkerAbort {
	private readonly waiting = new Map<Instruction, AbortController>();
	private scope?: AbortScope;
	private receipt?: { id: string; text: string; scope: AbortScope };

	get phase(): "pending" | "unknown" | undefined {
		return this.scope && (this.scope.pending ? "pending" : "unknown");
	}

	/** The manager already cancels old operations with its generation signal. */
	reset(): void {
		this.scope = undefined;
		this.receipt = undefined;
		// Do not discard reservations made against a new startup barrier. Old
		// reservations are removed synchronously by their generation signal.
	}

	readReceipt(id: string): string | undefined {
		const saved = this.receipt;
		if (saved?.id === id && this.sameBinding(saved.scope)) return saved.text;
	}

	async enqueue<T>(
		mutations: WorkerMutationQueue,
		instruction: Instruction,
		signal: AbortSignal,
		dispatch: (signal: AbortSignal, markDispatched: () => void) => Promise<T>,
	): Promise<T> {
		if (this.scope) throw new Error(BLOCKED);
		signal.throwIfAborted();
		const cancel = new AbortController();
		const combined = AbortSignal.any([signal, cancel.signal]);
		const leave = () => { this.waiting.delete(instruction); };
		this.waiting.set(instruction, cancel);
		signal.addEventListener("abort", leave, { once: true });
		try {
			return await mutations.run(() => dispatch(combined, leave), combined);
		} finally {
			signal.removeEventListener("abort", leave);
			leave();
		}
	}

	private sameBinding(scope: AbortScope): boolean {
		return scope.current() && scope.client.alive && scope.binding !== undefined &&
			scope.binding.sessionId === scope.sessionId && scope.client.abortQueue.binding === scope.binding;
	}

	interrupt(client: ChristinaRpcClient, sessionId: string, current: () => boolean): Promise<WorkerAbortResult> {
		const previous = this.scope;
		if (previous?.pending && previous.client === client && previous.current()) return previous.pending;
		if (previous && (previous.client !== client || !this.sameBinding(previous) || client.hasOutstandingRemoteCommands())) {
			return Promise.reject(new Error(BLOCKED));
		}
		const scope: AbortScope = previous ?? { client, sessionId, current, binding: client.abortQueue?.binding };
		this.scope = scope;
		const notDispatched = [...this.waiting.keys()];
		for (const cancel of this.waiting.values()) {
			cancel.abort(new Error("Worker instruction was cancelled before dispatch by abort."));
		}
		this.waiting.clear();
		scope.pending = this.stop(scope, notDispatched);
		return scope.pending;
	}

	private async stop(scope: AbortScope, notDispatched: Instruction[]): Promise<WorkerAbortResult> {
		const { client, binding } = scope;
		const current = () => this.scope === scope && this.sameBinding(scope);
		const late = scope.late?.items ?? [];
		// Snapshot before writing either control. Pi can finish an old input hook,
		// enqueue, ACK and consume the message before abort returns. Neither a
		// later empty queue nor matching receipt text identifies that dispatch.
		let deliveryUnknown = client.hasUnconfirmedPrompt("instruction");
		// Submit both writes without waiting for the mutation queue, a prompt ACK,
		// or an idle probe. The helper removes queued users before tools unwind;
		// native abort must still run when a helper is unavailable or rejected.
		const request = binding && current() ? client.abortQueue.prepare(binding) : undefined;
		const clear = async () => {
			if (!request) return false;
			const ack = await client.prompt(request.command, undefined, undefined, 5_000);
			return (ack as { disposition?: unknown } | undefined)?.disposition === "handled";
		};
		// Missing helpers still permit a soft stop. A known foreign binding does not.
		const abort = async () => {
			if (!scope.current() || (binding && !current())) return false;
			await client.abort();
			return true;
		};
		// Cover the writes as well as the idle probe. Our own withdrawal emits
		// queue_update([], []); that is not evidence of another user delivery.
		let sawResume = false;
		let probing = false;
		let disturbed = false;
		const detach = client.onEvent(event => {
			if (event.type === "message_start" && (event.message as { role?: unknown } | undefined)?.role === "user") {
				// Pi can publish the reserved continuation between withdrawal and
				// abort ACK. Only its exact, single-use envelope is exempt. Never
				// undo uncertainty from another delivery or an in-flight dispatch.
				if (!sawResume && request?.items && current() && event[RESUME_WITHDRAWAL] === request.nonce) {
					sawResume = true;
				} else deliveryUnknown = true;
			}
			if (event.type === "queue_update" && (
				!Array.isArray(event.steering) || !Array.isArray(event.followUp) || event.steering.length || event.followUp.length
			)) deliveryUnknown = true;
			if (probing && (event.type === "agent_start" || event.type === "compaction_start" || event.type === "queue_update")) {
				disturbed = true;
			}
		});
		const [cleanup, stop] = await Promise.allSettled([clear(), abort()]);
		const abortAcknowledged = stop.status === "fulfilled" && stop.value;
		const handled = cleanup.status === "fulfilled" && cleanup.value;
		let queueCleared = false;
		try {
			if (!deliveryUnknown && current() && abortAcknowledged && handled && request?.items &&
				!client.hasOutstandingRemoteCommands()) {
				probing = true;
				const state = await client.getState();
				queueCleared = !deliveryUnknown && !disturbed && current() && !client.hasOutstandingRemoteCommands() &&
					state.sessionId === scope.sessionId && state.isStreaming === false &&
					state.isCompacting === false && state.pendingMessageCount === 0;
			}
		} catch { /* A failed probe cannot remove the fence. */ }
		finally { detach(); }
		const promptUnconfirmed = deliveryUnknown || client.hasUnconfirmedPrompt();
		if (deliveryUnknown) scope.earlierDeliveryUnknown = true;
		const withdrawn = late.concat(request?.items ?? []);
		// A detached helper may still return the exact removed items. Never let a
		// late ACK alone open the gate or schedule a clear against a future run.
		scope.late = request?.items ? undefined : request;
		scope.pending = undefined;
		if (queueCleared) this.scope = undefined;
		const timedOut = [cleanup, stop].some(reply => reply.status === "rejected" && /timed out/i.test(String(reply.reason)));
		const reason = !this.sameBinding(scope) ? "Original worker session binding unavailable or changed."
			: timedOut ? "Timed out waiting for abort or queue acknowledgement."
			: !abortAcknowledged ? "Abort acknowledgement missing."
			: deliveryUnknown ? "A dispatch overlapped the interruption."
			: promptUnconfirmed ? "A prompt acknowledgement is missing; execution is unknown."
			: !handled || !request?.items ? "No confirmed queue withdrawal receipt."
			: "Could not verify an idle worker with an empty instruction queue.";
		const message = queueCleared
			? `Worker stopped. Withdrew ${withdrawn.length} queued instruction(s); cancelled ${notDispatched.length} before dispatch. History was not rolled back.`
			: `${reason} ${BLOCKED}`;
		// Explicit recovery proves current quiescence, never past non-execution.
		return {
			abortAcknowledged, queueCleared, promptUnconfirmed, notDispatched, withdrawn,
			message: message + (scope.earlierDeliveryUnknown
				? " Earlier delivery remains unknown; an instruction may already have entered history or executed. Check history before resending."
				: ""),
			retain: text => {
				if (!this.sameBinding(scope)) return;
				if (this.receipt?.scope === scope && this.receipt.text === text) return this.receipt.id;
				const id = randomUUID();
				this.receipt = { id, text, scope };
				return id;
			},
		};
	}
}
