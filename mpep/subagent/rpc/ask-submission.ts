import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { askReplyPrompt, readChildAsk, type AskCard, type AskReceipt } from "../../shared/ask.ts";

export const ASK_SUPERVISOR = "subagent supervisor";

type Reply = { message: string; receipt?: AskReceipt };
type Question = { card: AskCard; reply?: Reply };

// The frame selects the Ask channel before this parser runs. Validate the
// entire canonical envelope against a question observed on this exact task.
function identifyReply(message: string, questions: Map<string, Question>): Question {
	let body: unknown;
	try { body = JSON.parse(message.slice(message.indexOf("\n") + 1)); }
	catch { throw new Error("Malformed Ask reply."); }
	if (body && typeof body === "object" && "questionId" in body && "answer" in body &&
		typeof body.questionId === "string" && typeof body.answer === "string") {
		const question = questions.get(body.questionId);
		// Reconstruct with the actual channel observation, not the claimed question.
		if (question && askReplyPrompt(ASK_SUPERVISOR, question.card, body.answer).message === message) return question;
	}
	throw new Error("The Ask reply does not match an observed question in this prompt.");
}

const unanswered = new WeakSet<object>();

export function hasUnansweredAsk(manager: object): boolean {
	return unanswered.has(manager);
}

/** The parent owns waiting and routing. Track actual answer consumption here
 * so a queued receipt cannot erase a question racing the parent's seal. */
export function watchAskSubmission(session: AgentSession, channel: string, live: () => boolean) {
	const manager = session.sessionManager;
	const questions = new Map<string, Question>();
	const replies = new Set<string>();
	let consumed = 0;
	let newQuestion = false;
	const refresh = () => {
		if (consumed < questions.size) unanswered.add(manager);
		else unanswered.delete(manager);
	};

	session.subscribe(event => {
		if (!live()) return;
		if (event.type === "tool_execution_end") {
			const card = readChildAsk(event, channel);
			if (!card) return;
			// Repeated tool events must not reset an existing delivery receipt.
			if (!questions.has(card.questionId)) questions.set(card.questionId, { card });
			newQuestion = true;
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
			newQuestion = false;
			refresh();
		},
		/** An entire deferred turn can fit between the parent's last state probe
		 * and its seal. Yield one ordered RPC round trip so the parent sees the
		 * tool result before committing the seal. The parent alone knows whether
		 * registration succeeded; cancellation must not keep rejecting seals. */
		deferSeal() {
			if (!newQuestion || !hasUnansweredAsk(manager)) return false;
			newQuestion = false;
			return true;
		},
		/** Reserve synchronously, before invoking any Pi hooks. Keep this data out
		 * of the command-work state, which is serialized to the parent. */
		claim(message: string) {
			const question = identifyReply(message, questions);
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
