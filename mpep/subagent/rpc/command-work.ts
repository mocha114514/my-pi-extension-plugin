import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { watchAskSubmission } from "./ask-submission.ts";
import { frameReport } from "./report.ts";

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

/** A separate wire tag distinguishes ordinary input even when its entire
 * body is byte-for-byte identical to a pending Ask answer. */
export function frameTaskSteer(token: string, promptId: string, message: string): string {
	return `${PROMPT}${token}:steer:${promptId}\n${message}`;
}

/** Private control frame, consumed before Pi's input hooks, queues or history. */
export function framePromptSeal(token: string, promptId: string): string {
	return `${PROMPT}${token}:seal:${promptId}`;
}

function unframePrompt(token: string, text: string) {
	const prefix = `${PROMPT}${token}:`;
	if (!text.startsWith(prefix)) return;
	const supplement = text.startsWith("steer:", prefix.length);
	const start = prefix.length + (supplement ? "steer:".length : 0);
	const promptId = text.slice(start, start + 36);
	const separator = start + promptId.length;
	if (!PROMPT_ID.test(promptId) || text[separator] !== "\n") throw new Error("Invalid subagent prompt frame.");
	return { promptId, supplement, text: text.slice(separator + 1) };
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

type Report = (message: string) => void;
const installed = new WeakMap<AgentSession, Report>();

/** Track submitted extension work even before its first model event. Async context
 * follows all RPC roots, including plain input hooks and agent hooks, not just commands.
 * This wrapper belongs only to the supervised child session. */
export function observeCommandWork(
	session: AgentSession, token: string, notify: (message: string) => void, askChannel?: string,
): Report {
	const existing = installed.get(session);
	if (existing) return existing;
	const current = new AsyncLocalStorage<CommandWorkState>();
	// Pi can defer the unframed prompt during agent_settled, then re-enter
	// session.prompt outside its original async context with the same callback.
	const continuationOwners = new WeakMap<object, CommandWorkState>();
	// The original handler may return before its derived work begins. Keep the
	// scope writable until the parent has observed stable idle and sealed it.
	let latestRoot: CommandWorkState | undefined;
	let sealed = false;
	const answers = askChannel ? watchAskSubmission(session, askChannel, () => {
		const owner = current.getStore();
		return !!latestRoot && !sealed && (!owner || owner === latestRoot);
	}) : undefined;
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
				session.pendingMessageCount !== 0 || session.agent.hasQueuedMessages() || answers?.deferSeal();
			if (!busy) sealed = true;
			options.preflightResult?.(busy ? "queued" : "handled");
			return;
		}
		const root = options?.source === "rpc" ? unframePrompt(token, text) : undefined;
		if (root?.supplement && (options?.streamingBehavior !== "steer" || !root.text.trim())) {
			throw new Error("Invalid subagent supplement.");
		}
		if (root && options?.streamingBehavior === "steer") {
			// Both channels continue the original root. Only the answer channel
			// may claim a question, even if an ordinary message quotes its envelope.
			const state = latestRoot;
			if (!state || sealed || root.promptId !== state.promptId) {
				throw new Error("Cannot deliver input to a different or sealed subagent prompt.");
			}
			if (!root.supplement && !answers) throw new Error("Ask is unavailable for this task.");
			const claim = root.supplement ? undefined : answers?.claim(root.text);
			if (claim?.receipt) {
				// Replay the real disposition without delivering the same answer twice.
				options.preflightResult?.(claim.receipt);
				return;
			}
			let decided = false;
			let accepted = false;
			const preflightResult: NonNullable<typeof options.preflightResult> = disposition => {
				if (decided || sealed || latestRoot !== state) return;
				if (disposition !== "started" && disposition !== "queued" && disposition !== "handled") return;
				decided = true;
				if (disposition === "started" || disposition === "queued") {
					accepted = true;
					claim?.accept(disposition);
				} else claim?.reject();
				options.preflightResult?.(disposition);
			};
			continuationOwners.set(preflightResult, state);
			// Keep the two channels distinct in Pi's user-message history too:
			// message_start does not retain RPC metadata when a queue drains.
			const input = root.supplement
				? `Supplement from your direct parent agent (not an Ask reply or approval):\n${root.text}`
				: root.text;
			try {
				await current.run(state, () => track(
					state, () => prompt(input, { ...options, expandPromptTemplates: false, preflightResult }), false,
				));
			} catch (error) {
				decided = true;
				// Hook errors may include the original private payload.
				const label = root.supplement ? "Task supplement" : "Ask reply";
				const failure = new Error(accepted ? `${label} failed after acceptance.` : `${label} preflight rejected.`);
				if (!accepted) claim?.reject();
				else {
					rememberFailure(state, failure);
					publish(state);
				}
				throw failure;
			}
			// Pi can defer preflight during agent_settled. A resolved promise
			// without a receipt is not a rejection of the queued callback.
			return;
		}
		if (root) {
			const state: CommandWorkState = { promptId: root.promptId, open: true, pending: 0 };
			answers?.begin();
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
		const owner = options?.preflightResult && continuationOwners.get(options.preflightResult);
		const state = owner ?? current.getStore();
		if (state && (sealed || state !== latestRoot)) return;
		if (owner) {
			// The RPC has already returned without a receipt. Only its actual
			// preflight callback can confirm delivery, even on this deferred path.
			try { return await current.run(owner, () => track(owner, () => prompt(text, options), false)); }
			catch { throw new Error("Deferred subagent input failed."); }
		}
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

	const report: Report = message => {
		// A late callback must never borrow the currently visible task ID.
		const owner = current.getStore();
		if (!owner || owner !== latestRoot || sealed) throw new Error("No active subagent task for this report.");
		notify(frameReport(token, owner.promptId, message));
	};
	installed.set(session, report);
	return report;
}
