import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { askReplyPrompt, readChildAsk, type AskCard, type AskReceipt } from "../../shared/ask.ts";

export const ASK_SUPERVISOR = "subagent supervisor";

type Reply = { message: string; receipt?: AskReceipt };
type Question = { card: AskCard; reply?: Reply };

// Derive the fixed label from the shared formatter. An unrelated steer can
// end in JSON too; only the exact private reply envelope belongs here.
const envelope = askReplyPrompt(ASK_SUPERVISOR, { questionId: "", question: "", options: [] }, "").message;
const replyPrefix = envelope.slice(0, envelope.indexOf("\n") + 1);

function identifyReply(message: string, questions: Map<string, Question>): Question | undefined {
	if (!message.startsWith(replyPrefix)) return;
	let body: unknown;
	try { body = JSON.parse(message.slice(replyPrefix.length)); }
	catch { throw new Error("Malformed Ask reply."); }
	if (body && typeof body === "object" && "questionId" in body && "answer" in body &&
		typeof body.questionId === "string" && typeof body.answer === "string") {
		const question = questions.get(body.questionId);
		// Reconstruct with the actual channel observation, not the claimed question.
		if (question && askReplyPrompt(ASK_SUPERVISOR, question.card, body.answer).message === message) return question;
	}
	throw new Error("The Ask reply does not match an observed question in this prompt.");
}

// The managed runtime and child-output can be loaded by separate extension
// loaders. Share only a weak membership test, never question data or callbacks.
const KEY = Symbol.for("mpep.subagent.ask-submission.v1");
const host = globalThis as typeof globalThis & { [KEY]?: WeakSet<object> };

export function hasUnansweredAsk(manager: object): boolean {
	return host[KEY]?.has(manager) ?? false;
}

/** Protect the one-shot output file. The parent owns waiting and routing; this
 * child-side guard only prevents premature publication, including an ask and
 * submit_result issued in parallel in one assistant message. */
export function watchAskSubmission(session: AgentSession, channel: string, live: () => boolean) {
	const blocked = host[KEY] ??= new WeakSet<object>();
	const manager = session.sessionManager;
	const questions = new Map<string, Question>();
	const replies = new Set<string>();
	let consumed = 0;
	let mixedBatch = false;
	let newQuestion = false;
	const refresh = () => {
		if (mixedBatch || consumed < questions.size) blocked.add(manager);
		else blocked.delete(manager);
	};

	session.subscribe(event => {
		if (!live()) return;
		if (event.type === "tool_execution_end") {
			const card = readChildAsk(event, channel);
			if (!card) return;
			// Repeated tool events must not reset an existing delivery receipt.
			if (!questions.has(card.questionId)) questions.set(card.questionId, { card });
			newQuestion = true;
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const calls = event.message.content.filter(part => part.type === "toolCall");
			mixedBatch = calls.some(call => call.name === "ask") && calls.some(call => call.name === "submit_result");
		} else if (event.type === "message_start" && event.message.role === "user") {
			// Only an authenticated, same-root steer can add an entry. A queued
			// receipt by itself does not mean the model has received the answer.
			const content = event.message.content;
			const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
			if (!text || !replies.delete(text)) return;
			consumed++;
		} else return;
		refresh();
	});

	return {
		begin() {
			questions.clear();
			replies.clear();
			consumed = 0;
			mixedBatch = false;
			newQuestion = false;
			refresh();
		},
		/** An entire deferred turn can fit between the parent's last state probe
		 * and its seal. Yield one ordered RPC round trip so the parent sees the
		 * tool result before committing the seal. The parent alone knows whether
		 * registration succeeded; cancellation must not keep rejecting seals. */
		deferSeal() {
			if (!newQuestion || consumed >= questions.size) return false;
			newQuestion = false;
			return true;
		},
		/** Reserve synchronously, before invoking any Pi hooks. Keep this data out
		 * of the command-work state, which is serialized to the parent. */
		claim(message: string) {
			const question = identifyReply(message, questions);
			if (!question) return;
			const previous = question.reply;
			if (previous) {
				if (previous.message !== message) throw new Error("A different answer already owns this question.");
				if (!previous.receipt) throw new Error("The original Ask reply is still awaiting confirmation.");
				return { receipt: previous.receipt } as const;
			}

			const reply: Reply = { message };
			question.reply = reply;
			replies.add(message);
			return {
				accept(receipt: AskReceipt) { reply.receipt = receipt; },
				reject() {
					// A late callback must not remove an identical reply in a newer root.
					if (reply.receipt || questions.get(question.card.questionId) !== question || question.reply !== reply) return;
					question.reply = undefined;
					replies.delete(message);
				},
			};
		},
	};
}
