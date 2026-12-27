import { isDeepStrictEqual } from "node:util";
import type { ContextEvent, ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { InstancePool } from "../pool.ts";
import { committedRunRef } from "../mailbox/run-ref.ts";
import {
	getAskBridge, readChildAsk, type AskBridge, type AskCard, type AskReceipt, type ChildRegistration,
} from "../../shared/ask.ts";
import { RpcSessionMismatchError, type AskReplyState, type RpcEvent, type RpcSubprocess } from "../rpc/client.ts";

interface PromptScope {
	client: RpcSubprocess;
	promptId: string;
	source: string;
	taskId: string | undefined;
	signal: AbortSignal;
	lookup?: () => AskBridge | undefined;
	questions?: QuestionContext;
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
		// A write with an unknown or late positive receipt still owns the answer.
		// Only a definite rejection permits presenting the question as unanswered again.
		const unanswered = () => !sending && (!attempt || attempt.state.outcome === "rejected");
		const release = this.scope.questions?.track(this.scope, card, bridge, cancel, unanswered);
		this.pending.set(id, revoke => {
			release?.();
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

type Messages = ContextEvent["messages"];

interface QuestionProof {
	bridge: AskBridge;
	customType: string;
	content: string;
	payload: AskCard & { source: string; taskId: string };
	state(): "ready" | "skip" | "expired";
}

/** One parent runtime, not a second inbox. The identity key is the exact details
 * object sent by Ask, which Pi 1.11 retains in the formal custom_message entry.
 * Only the request is cloned; neither a copied envelope nor ordinary text proves delivery. */
export class QuestionContext {
	private readonly pending = new Map<object, QuestionProof>();

	constructor(pi: ExtensionAPI, private readonly pool: () => InstancePool | undefined) {
		pi.on("session_tree", ({ oldLeafId, newLeafId }) => {
			if (oldLeafId !== newLeafId) this.clear();
		});
		// Run after conversation transforms, including Ask's own first-delivery path.
		pi.on("context_with_system", ({ messages }, ctx) => {
			if (!this.pending.size) return;
			const bridge = getAskBridge(pi, ctx);
			if (!bridge) return;
			const ready = new Map<object, QuestionProof>();
			for (const [ticket, proof] of this.pending) {
				const state = proof.state();
				if (state === "expired" || bridge !== proof.bridge) this.pending.delete(ticket);
				else if (state === "ready") ready.set(ticket, proof);
			}
			if (!ready.size || !messages.some(message => message.role === "compactionSummary")) return;
			const branch = ctx.sessionManager.getBranch();
			if (branch.at(-1)?.id !== ctx.sessionManager.getLeafId()) return;
			return projectQuestions(branch, messages, ready);
		});
	}

	track(
		scope: PromptScope, card: AskCard, bridge: AskBridge, registration: ChildRegistration, unanswered: () => boolean,
	): (() => void) | undefined {
		const { source, taskId, client } = scope;
		const notice = registration.pendingNotice?.();
		const pool = this.pool();
		const instance = pool?.get(source);
		if (!notice || !pool || !instance || !taskId || instance.meta.dispatchId !== taskId || instance.client !== client) return;

		// Pin this holding once. A later lookup by instance name could select a
		// replacement lease even if the IDs still match. Never disturb normal delivery.
		let verify: () => void;
		try {
			verify = pool.runs.require(instance, committedRunRef(pool.sessionKey, instance.meta));
		} catch {
			return;
		}
		const { details: ticket, customType, content } = notice;
		const payload = { source, taskId, ...card, options: [...card.options] };
		this.pending.set(ticket, {
			bridge, customType, content, payload,
			state: () => {
				if (this.pool() !== pool || !scope.isCurrent() || !client.alive || scope.signal.aborted ||
					bridge.signal.aborted || instance.client !== client || instance.meta.status !== "running") return "expired";
				if (!unanswered() || registration.pendingNotice?.() !== notice) return "skip";
				const ownership = scope.ownership();
				if (ownership !== "owned") return ownership === "retry" ? "skip" : "expired";
				try { verify(); } catch { return "expired"; }
				return "ready";
			},
		});
		return () => { this.pending.delete(ticket); };
	}

	clear(): void {
		this.pending.clear();
	}
}

function projectQuestions(branch: SessionEntry[], messages: Messages, ready: Map<object, QuestionProof>) {
	// The event's summary text is not a unique key. Use the latest checkpoint
	// on the actual leaf path. Its own ID is Pi's sentinel for an empty kept tail.
	const cut = branch.findLastIndex(entry => entry.type === "compaction");
	const checkpoint = branch[cut];
	if (checkpoint?.type !== "compaction") return;
	const kept = branch.findIndex(entry => entry.id === checkpoint.firstKeptEntryId);
	if (kept < 1 || kept > cut || !messages.some(message => message.role === "compactionSummary" &&
		message.timestamp === Date.parse(checkpoint.timestamp) && message.summary === checkpoint.summary &&
		message.tokensBefore === checkpoint.tokensBefore)) return;

	// Edits are branch-local and may themselves have been summarized. Never
	// regenerate a deleted or replaced source, even if its replacement was identical.
	const edits = new Set<string>();
	for (const entry of branch) {
		if (entry.type === "context_edit") edits.add(entry.targetId);
	}
	const additions: Messages = [];
	for (let index = 0; index < kept; index++) {
		const entry = branch[index];
		if (entry.type !== "custom_message" || !entry.details || typeof entry.details !== "object") continue;
		const proof = ready.get(entry.details);
		if (!proof) continue;
		ready.delete(entry.details);
		const { customType, content, payload } = proof;
		if (edits.has(entry.id) || entry.display !== false || entry.customType !== customType ||
			entry.content !== content || !isDeepStrictEqual(entry.details, payload)) continue;
		if (messages.some(message => message.role === "custom" && message.customType === customType &&
			(message.content === content || (message.details as Partial<AskCard> | undefined)?.questionId === payload.questionId))) continue;
		additions.push({
			role: "custom", customType, content, display: false,
			details: structuredClone(payload), timestamp: Date.parse(entry.timestamp),
		});
	}
	if (additions.length) return { messages: messages.concat(additions) };
}
