import type { InstancePool } from "../pool.ts";
import { readChildAsk, type AskBridge, type AskCard, type AskReceipt } from "../../shared/ask.ts";
import { RpcSessionMismatchError, type AskReplyState, type RpcEvent, type RpcSubprocess } from "../rpc/client.ts";

interface PromptScope {
	client: RpcSubprocess;
	promptId: string;
	source: string;
	taskId: string | undefined;
	signal: AbortSignal;
	lookup?: () => AskBridge | undefined;
	isCurrent(): boolean;
	ownership(): ReturnType<InstancePool["ownershipState"]>;
	display(waiting: boolean): void;
	turn(): number;
	resume(sentAtTurn?: number): void;
	interrupted(reason: string): void;
	mismatch(error: RpcSessionMismatchError): void;
}

/** Questions belong to a prompt, not to the tool invocation or assistant turn
 * that asked them. The shared provider owns their content and parent notices. */
export class AnswerWait {
	private readonly pending = new Map<string, (cancel: boolean) => void>();
	private readonly deferred = new Map<string, { card: AskCard; bridge: AskBridge }>();
	private readonly seen = new Set<string>();
	private parked = false;
	private closed = false;

	constructor(private readonly scope: PromptScope) {}

	get hasPending(): boolean {
		return this.pending.size !== 0 || this.deferred.size !== 0;
	}

	observe(event: RpcEvent): void {
		// An invalidated parent can reject a synchronous sendMessage from
		// register(). Do not let a provider error escape the JSONL reader.
		try {
			const { client, taskId, signal, lookup } = this.scope;
			if (!lookup || !taskId || this.closed || signal.aborted) return;
			const card = readChildAsk(event, client.askChannel);
			if (!card || this.seen.has(card.questionId) || this.deferred.has(card.questionId) || !this.scope.isCurrent()) return;
			const bridge = lookup();
			if (!bridge || bridge.signal.aborted) {
				this.scope.interrupted("Parent Ask provider is no longer available.");
				return;
			}
			// The tool result is not replayed. Keep its original provider and block
			// settlement until this dispatch can prove ownership again.
			if (!this.hasPending) signal.addEventListener("abort", this.cancel, { once: true });
			this.deferred.set(card.questionId, { card, bridge });
			this.retryRegistrations();
		} catch (error) {
			this.scope.interrupted(`Could not route the subagent question: ${String(error)}`);
		}
	}

	/** Reuse the run watchdog; never park it with an unregistered question. */
	retryRegistrations(): void {
		for (const [id, { card, bridge }] of this.deferred) {
			if (!this.scope.isCurrent() || !this.scope.client.alive) return this.cancel();
			if (!this.canSend()) return;
			this.deferred.delete(id);
			try {
				this.register(card, bridge);
			} catch (error) {
				this.scope.interrupted(`Could not route the subagent question: ${String(error)}`);
			}
			if (!this.hasPending) this.scope.signal.removeEventListener("abort", this.cancel);
		}
	}

	private canSend(): boolean {
		const ownership = this.scope.ownership();
		if (ownership === "lost") this.cancel();
		return ownership === "owned";
	}

	private register(card: AskCard, bridge: AskBridge): void {
		const { client, source, taskId, signal, lookup, promptId } = this.scope;
		if (!taskId || !lookup || bridge.signal.aborted || lookup() !== bridge) {
			this.scope.interrupted("Parent Ask provider is no longer available.");
			return;
		}
		const id = card.questionId;
		let sending = false;
		let attempt: { answer: string; turn: number; state: AskReplyState } | undefined;
		const live = () => !this.closed && !signal.aborted && !bridge.signal.aborted &&
			this.pending.has(id) && client.alive && this.scope.isCurrent();
		const onLost = () => {
			if (!this.pending.has(id)) return;
			// The old provider cannot migrate a question into a replacement session.
			// Do not turn the child's unfinished answer into a successful result.
			this.scope.interrupted("Parent Ask provider closed with unanswered questions.");
			this.remove(id, true);
		};
		const deliver = async (answer: string, callSignal?: AbortSignal): Promise<AskReceipt> => {
			if (!live() || sending) throw new Error("The subagent question is no longer available for a reply.");
			const verifyOwnership = () => {
				if (!this.canSend()) throw new Error("Cannot verify ownership of the original subagent question. No answer was sent.");
			};
			verifyOwnership();
			if (attempt?.state.outcome === "rejected") attempt = undefined;
			if (attempt && attempt.answer !== answer) throw new Error("A different answer already owns this question.");
			if (attempt && !attempt.state.outcome) throw new Error("The original Ask reply is still awaiting confirmation.");
			if (!attempt) callSignal?.throwIfAborted();
			sending = true;
			try {
				// The process may have been idle indefinitely. Verify its bound session
				// and recheck the dispatch after the asynchronous RPC boundary.
				await client.getState();
				if (!live() || lookup() !== bridge) throw new Error("The original subagent question is no longer active.");
				verifyOwnership();
				// Keep the original turn with the original request ID. A late ACK
				// may arrive after a complete response; consuming it must not clear
				// that result or wait for a fictitious next turn. Only a definite
				// rejection above authorizes a new write with a new turn anchor.
				let receipt: AskReceipt;
				if (attempt) {
					const { outcome } = attempt.state;
					if (outcome !== "queued" && outcome !== "started") throw new Error("Ask reply not confirmed.");
					receipt = outcome;
				} else {
					// Cancellation during getState must not reserve an answer. Once
					// written, only the original RPC receipt can settle this attempt.
					callSignal?.throwIfAborted();
					attempt = { answer, turn: this.scope.turn(), state: {} };
					receipt = await client.replyToAsk(promptId, card, answer, attempt.state);
				}
				// A positive receipt is final for this dispatch, even when storage is
				// temporarily unreadable. It is not authorization for another write.
				if (!live() || this.scope.ownership() === "lost") {
					if (!this.closed) this.cancel();
					throw new Error("The original subagent task ended during reply delivery.");
				}
				// The shared Ask tool removes a successfully answered card itself.
				// Keep it pending through preflight, including failed/unknown receipts.
				this.remove(id, false, attempt.turn);
				return receipt;
			} catch (error) {
				if (error instanceof RpcSessionMismatchError && !this.closed) this.scope.mismatch(error);
				throw error;
			} finally {
				sending = false;
			}
		};

		const cancel = bridge.register({ source, taskId, card, deliver });
		if (!cancel) return;
		this.seen.add(id);
		if (this.closed || signal.aborted || bridge.signal.aborted) {
			cancel();
			return;
		}
		this.pending.set(id, revoke => {
			bridge.signal.removeEventListener("abort", onLost);
			if (revoke) cancel();
		});
		bridge.signal.addEventListener("abort", onLost, { once: true });
	}

	private remove(id: string, cancel: boolean, sentAtTurn?: number): void {
		const detach = this.pending.get(id);
		if (!detach) return;
		this.pending.delete(id);
		if (!this.hasPending) this.scope.signal.removeEventListener("abort", this.cancel);
		detach(cancel);
		this.active();
		this.scope.resume(sentAtTurn);
	}

	/** Park the watchdog only after stable natural idle. RPC events remain attached. */
	park(): boolean {
		if (this.deferred.size || !this.hasPending) return false;
		this.parked = true;
		this.scope.display(true);
		return true;
	}

	active(): boolean {
		if (!this.parked) return false;
		this.parked = false;
		this.scope.display(false);
		return true;
	}

	private readonly cancel = () => {
		this.scope.interrupted("Subagent task was cancelled with unanswered questions.");
		this.close();
		// The abort owner joins this run. An already idle child need not emit
		// another agent_settled, so explicitly restart its settlement check.
		this.scope.resume();
	};

	close(): void {
		this.closed = true;
		this.scope.signal.removeEventListener("abort", this.cancel);
		for (const detach of this.pending.values()) detach(true);
		this.pending.clear();
		this.deferred.clear();
		this.active();
	}
}
