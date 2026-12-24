import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { readChildAsk } from "../../shared/ask.ts";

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
export function watchAskSubmission(session: AgentSession, channel: string) {
	const blocked = host[KEY] ??= new WeakSet<object>();
	const manager = session.sessionManager;
	const questions = new Set<string>();
	const replies = new Set<string>();
	let consumed = 0;
	let mixedBatch = false;
	let newQuestion = false;
	const refresh = () => {
		if (mixedBatch || consumed < questions.size) blocked.add(manager);
		else blocked.delete(manager);
	};

	session.subscribe(event => {
		if (event.type === "tool_execution_end") {
			const card = readChildAsk(event, channel);
			if (!card) return;
			questions.add(card.questionId);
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
		track(message: string) {
			replies.add(message);
			return () => { replies.delete(message); };
		},
	};
}
