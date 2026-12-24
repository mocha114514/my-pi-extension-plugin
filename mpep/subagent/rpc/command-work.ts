import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { watchAskSubmission } from "./ask-submission.ts";

const NOTICE = "mpep:subagent-command-work:";
const PROMPT = "mpep:subagent-prompt:";
const PROMPT_ID = /^[a-f0-9-]{36}$/;
export const COMMAND_WORK_EVENT = "mpep_command_work";
export interface CommandWorkState {
	promptId: string;
	open: boolean;
	pending: number;
	error?: string;
}

/** Native RPC forwards only the prompt text and known options. Unwrap this private
 * frame at the session boundary, before input hooks, command parsing or persistence. */
export function framePrompt(token: string, promptId: string, text: string): string {
	return `${PROMPT}${token}:${promptId}\n${text}`;
}

/** Private control frame, consumed before Pi's input hooks, queues or history. */
export function framePromptSeal(token: string, promptId: string): string {
	return `${PROMPT}${token}:seal:${promptId}`;
}

function unframePrompt(token: string, text: string): { promptId: string; text: string } | undefined {
	const prefix = `${PROMPT}${token}:`;
	if (!text.startsWith(prefix)) return;
	const promptId = text.slice(prefix.length, prefix.length + 36);
	const separator = prefix.length + promptId.length;
	if (PROMPT_ID.test(promptId) && text[separator] === "\n") return { promptId, text: text.slice(separator + 1) };
}

/** The launch token identifies the writer; the prompt ID identifies the scope.
 * Notifications and native prompt receipts share ordered RPC stdout. */
export function readCommandWork(token: string | undefined, message: unknown): CommandWorkState | undefined {
	if (!token || typeof message !== "string" || !message.startsWith(`${NOTICE}${token}:`)) return;
	try {
		const value = JSON.parse(message.slice(NOTICE.length + token.length + 1));
		if (typeof value?.promptId !== "string" || !PROMPT_ID.test(value.promptId) || typeof value.open !== "boolean" ||
			!Number.isSafeInteger(value.pending) || value.pending < 0 ||
			(value.error !== undefined && typeof value.error !== "string")) return;
		return { promptId: value.promptId, open: value.open, pending: value.pending, error: value.error };
	} catch { return; }
}

const installed = new WeakSet<AgentSession>();

/** Track submitted extension work even before its first model event. Async context
 * follows all RPC roots, including plain input hooks and agent hooks, not just commands.
 * This wrapper belongs only to the supervised child session. */
export function observeCommandWork(
	session: AgentSession, token: string, notify: (message: string) => void, askChannel?: string,
): void {
	if (installed.has(session)) return;
	installed.add(session);
	const submission = askChannel ? watchAskSubmission(session, askChannel) : undefined;
	const current = new AsyncLocalStorage<CommandWorkState>();
	// The original handler may return before its derived work begins. Keep the
	// scope writable until the parent has observed stable idle and sealed it.
	let latestRoot: CommandWorkState | undefined;
	let sealed = false;
	const publish = (state: CommandWorkState) => {
		try { notify(`${NOTICE}${token}:${JSON.stringify(state)}`); }
		catch { /* A closed UI transport must not replace a prompt's result or error. */ }
	};
	const rememberFailure = (state: CommandWorkState, error: unknown) => {
		state.error ??= error instanceof Error ? error.message : String(error);
	};
	const track = async (state: CommandWorkState, action: () => Promise<void>, recordFailure = true) => {
		state.pending++;
		publish(state);
		try { await action(); }
		catch (error) {
			if (recordFailure) rememberFailure(state, error);
			throw error;
		} finally {
			state.pending--;
			publish(state);
		}
	};
	const prompt = session.prompt.bind(session);
	session.prompt = async (text, options) => {
		if (options?.source === "rpc" && text.startsWith(framePromptSeal(token, ""))) {
			if (!latestRoot || text !== framePromptSeal(token, latestRoot.promptId)) {
				throw new Error("Cannot seal a different subagent prompt scope.");
			}
			// Test and revoke on the same child event-loop turn. A callback that
			// won the race is allowed to drain; later callbacks cannot enter Pi.
			// The private receipt uses 'queued' for busy and never enqueues text.
			const busy = latestRoot.open || latestRoot.pending !== 0 || !session.isIdle ||
				session.pendingMessageCount !== 0 || session.agent.hasQueuedMessages() || submission?.deferSeal();
			if (!busy) sealed = true;
			options.preflightResult?.(busy ? "queued" : "handled");
			return;
		}
		const root = options?.source === "rpc" ? unframePrompt(token, text) : undefined;
		if (root && options?.streamingBehavior === "steer") {
			// A parent answer continues the original prompt. Replacing latestRoot
			// here would orphan work started before the question and reopen a
			// sealed submission gate. Count each continuation independently.
			const state = latestRoot;
			if (!state || sealed || root.promptId !== state.promptId) {
				throw new Error("Cannot deliver an answer to a different or sealed subagent prompt.");
			}
			// A rejected preflight is reported by this RPC's own receipt. It must
			// not poison a later successful retry of the same question.
			const rejectReply = submission?.track(root.text);
			let accepted = false;
			try {
				await current.run(state, () => track(state, () => prompt(root.text, {
					...options,
					preflightResult(disposition) {
						accepted = disposition === "started" || disposition === "queued";
						if (!accepted) rejectReply?.();
						options.preflightResult?.(disposition);
					},
				}), false));
			} catch (error) {
				if (!accepted) rejectReply?.();
				else {
					rememberFailure(state, error);
					publish(state);
				}
				throw error;
			}
			// Pi can defer preflight during agent_settled. A resolved promise
			// without a receipt is not a rejection of the queued callback.
			return;
		}
		if (root) {
			const state: CommandWorkState = { promptId: root.promptId, open: true, pending: 0 };
			submission?.begin();
			latestRoot = state;
			sealed = false;
			publish(state);
			try { await current.run(state, () => prompt(root.text, options)); }
			catch (error) { rememberFailure(state, error); throw error; }
			finally { state.open = false; publish(state); }
			return;
		}
		// Suppress stale fire-and-forget calls before Pi can emit untagged agent
		// events or enqueue a message. A rejection would itself escape the old root.
		const state = current.getStore();
		if (state && (sealed || state !== latestRoot)) return;
		if (state && options?.source === "extension") {
			return track(state, () => prompt(text, options));
		}
		return prompt(text, options);
	};
	const custom = session.sendCustomMessage.bind(session);
	session.sendCustomMessage = (message, options) => {
		const state = current.getStore();
		// Silent and nextTurn messages also mutate the next task's context.
		if (state && (sealed || state !== latestRoot)) return Promise.resolve();
		return state && options?.triggerTurn && options.deliverAs !== "nextTurn"
			? track(state, () => custom(message, options)) : custom(message, options);
	};
}
