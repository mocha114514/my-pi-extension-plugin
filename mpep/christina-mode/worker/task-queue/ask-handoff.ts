import { createHash } from "node:crypto";
import type { AgentSession, ExtensionContext, PromptOptions } from "@earendil-works/pi-coding-agent";
import { askReplyPrompt, readChildAsk } from "../../../shared/ask.ts";
import { wrapMethod } from "../../../shared/method-wrappers.ts";

const sample = askReplyPrompt("Christina", { questionId: "", question: "", options: [] }, "").message;
const prefix = sample.slice(0, sample.indexOf("\n") + 1);

// The parent may not have read *any* of the later boundaries yet. Retain
// only a fixed-size witness per observed card, not question or answer text.
function witness(id: string, question: string): string {
	return createHash("sha256").update(JSON.stringify([id, question])).digest("base64url");
}

function replyWitness(text: string, options: PromptOptions | undefined): string | undefined {
	if (options?.source !== "rpc" || options.streamingBehavior !== "steer" || options.images?.length ||
		!text.startsWith(prefix)) return;
	let body: { questionId?: unknown; question?: unknown; answer?: unknown } | null;
	try { body = JSON.parse(text.slice(prefix.length)); }
	catch { return; }
	if (typeof body?.questionId !== "string" || typeof body.question !== "string" || typeof body.answer !== "string") return;
	const card = { questionId: body.questionId, question: body.question, options: [] };
	if (askReplyPrompt("Christina", card, body.answer).message !== text) return;
	return witness(card.questionId, card.question);
}

type Session = Pick<AgentSession, "subscribe"> & { sessionManager: ExtensionContext["sessionManager"] };
type Queue = { messages: unknown[]; peek(): object[] };

/** A negative admission check only. Neither seeing an envelope nor draining a
 * follow-up is a receipt. The manager still owns the card until a correlated
 * ACK or the normal message_start boundary, including on failed compaction. */
export function bindAskHandoff(
	session: Session,
	agent: object,
	queue: Queue,
	steering: { messages: unknown[] },
	channel: string,
	independent: (message: object) => boolean,
) {
	const manager = session.sessionManager;
	const sessionId = manager.getSessionId();
	const observed = new Map<string, number>();
	// Only a negotiated, actually delivered report task needs affirmative
	// answer evidence. The legacy envelope check below remains negative only.
	let pending: Set<string> | undefined;
	const queued = new WeakMap<object, number>();
	let task = 0;
	let closed = false;
	const current = () => !closed && session.sessionManager === manager && manager.getSessionId() === sessionId;
	const unsubscribe = session.subscribe(event => {
		if (event.type !== "tool_execution_end" || !current()) return;
		const card = readChildAsk(event, channel);
		if (!card) return;
		pending?.add(card.questionId);
		const key = witness(card.questionId, card.question);
		if (!observed.has(key)) observed.set(key, task);
	});

	const restoreDrain = wrapMethod<object, [], object[]>(queue, "drain", next => {
		// Pi awaits the last empty steer poll. A preflight may enqueue an
		// answer in that microtask gap. Leave BOTH queues untouched for Pi's
		// normal continuation, which polls steering first. No persistent hold:
		// a withdrawal or consumption removes the only reason to defer.
		if (steering.messages.some(item => typeof item === "object" && item && queued.get(item) === task)) {
			const [head] = queue.peek();
			if (head && independent(head)) return [];
		}

		// Only the synchronous drain result transfers ownership. A preview,
		// an empty reservation or a withdrawn user never does.

		const drained = next();
		if (drained.some(independent)) task++;
		return drained;
	});

	// Pi 1.11 calls agent.steer synchronously inside the accepted queue
	// write. Observe that invocation only, not the queue_update text mirror
	// (which is emitted earlier), and never substitute a lookalike object.
	function recordEnqueue(commit: () => Promise<void>) {
		let inserted: object | undefined;
		const restore = wrapMethod<object, [object], void>(agent, "steer", (push, message) => {
			push(message);
			inserted = message;
		});
		try {
			const result = commit();
			if (inserted && steering.messages.at(-1) === inserted) queued.set(inserted, task);
			return result;
		} finally { restore(); }
	}

	return {
		beginReport() { pending = new Set(); },
		get unanswered() { return !!pending?.size; },
		ownsQuestion(id: string) { return current() && !!pending?.has(id); },
		answered(id: string) { return current() && !!pending?.delete(id); },
		guardFor(text: string, options: PromptOptions | undefined) {
			const key = replyWitness(text, options);
			if (!key || !current()) return;
			const owner = observed.get(key);
			if (owner === undefined) return;
			const check = () => {
				if (!current() || task !== owner) throw new Error("The original Christina worker question is no longer active.");
			};
			return { check, recordEnqueue };
		},
		dispose() {
			closed = true;
			unsubscribe();
			restoreDrain();
			observed.clear();
			pending = undefined;
		},
	};
}
