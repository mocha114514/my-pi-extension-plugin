import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, PromptOptions } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../../shared/method-wrappers.ts";
import { rpcPreflight } from "./rpc-input.ts";

type Mode = "steer" | "followUp";
type Pending = { messages: unknown[] };
type User = { role?: string };

export interface ReportRequest {
	mode: Mode;
	check(): void;
	attach(message: object, path: "start" | Mode): void;
	unused(): void;
}
export type Admit = (request: ReportRequest, forward: () => void) => void;

/** Pi's JSONL handler enters prompt synchronously. Only that call can take
 * this ticket. The actual preflight callback survives the shallow options
 * copy made by settled-prompts, even when the FIFO runs on another stack. */
export function reportAdmission(
	session: object, agent: object, active: () => PromptOptions | undefined,
) {
	const queues = {
		steer: Reflect.get(agent, "steeringQueue") as Pending,
		followUp: Reflect.get(agent, "followUpQueue") as Pending,
	};
	if (Object.values(queues).some(queue => !Array.isArray(queue?.messages) || typeof Reflect.get(queue, "enqueue") !== "function") ||
		["_preparePrompt", "_prepareRun", "_queuePrompt", "_queueUserInput", "_queueSteer", "_queueFollowUp", "_emitQueueUpdate"]
			.some(key => typeof Reflect.get(session, key) !== "function")) return;

	type Callback = NonNullable<PromptOptions["preflightResult"]>;
	const external = new WeakSet<Callback>();
	const reserved = new AsyncLocalStorage<boolean>();
	const scope = new AsyncLocalStorage<boolean>();
	// Management commands have no streamingBehavior. Pi handles them before
	// _preparePrompt. Never let a missing command fall through to model input
	// as an unregistered task, even when the worker happens to be idle.
	const dispose = wrapMethod<object, [string, PromptOptions?], Promise<unknown>>(session, "_preparePrompt", async (prepare, text, options) => {
		const callback = options?.preflightResult;
		if (options?.source === "rpc" && callback && !external.has(callback) && rpcPreflight(callback)) {
			throw new Error("Missing report authorization for an RPC prompt.");
		}
		return prepare(text, options);
	});
	const admit: Admit = (request, forward) => {
		const restore = wrapMethod<object, Parameters<AgentSession["prompt"]>, Promise<void>>(session, "prompt", async (next, text, options) => {
			restore();
			const callback = options?.preflightResult;
			if (!callback || !rpcPreflight(callback) || options.source !== "rpc" || options.streamingBehavior !== request.mode) {
				throw new Error("Unrecognized report preflight.");
			}
			return observe(request, options, () => next(text, options));
		});
		try { forward(); }
		finally { restore(); }
	};

	return {
		admit, dispose,
		owns(options?: PromptOptions) { return !!options?.preflightResult && external.has(options.preflightResult); },
		reserve(submit: () => Promise<void>) { return reserved.run(true, submit); },
	};

	async function observe(request: ReportRequest, options: PromptOptions, submit: () => Promise<void>) {
		let dispatched = false;
		let closed = false;
		const callback = options.preflightResult!;
		const current = () => !closed && active()?.preflightResult === options.preflightResult;
		const queue = queues[request.mode];
		const cleanup: Array<() => void> = [];
		function close() {
			closed = true;
			for (const restore of cleanup.splice(0)) restore();
		}
		function check() {
			if (closed) throw new Error("Expired report preflight.");
			request.check();
		}

		// Use the prepared batch, not the prompt, system patch or transcript.
		// A rejected preparation has not started a run. Recheck after awaiting
		// before_agent_start, still before the started ACK and agent.prompt.
		cleanup.push(wrapMethod<object, [{ messageType: string }], Promise<User[]>>(session, "_prepareRun", async (prepare, trigger) => {
			if (!current() || trigger.messageType !== "user") return prepare(trigger);
			check();
			const messages = await prepare(trigger);
			check();
			const users = messages.filter(message => message.role === "user");
			if (users.length !== 1) throw new Error("Ambiguous report start.");
			request.attach(users[0], "start");
			dispatched = true;
			close();
			return messages;
		}));

		// _queuePrompt supplies the exact options. The reserved compaction gap
		// uses session.steer/followUp instead. Scope its outer _queueUserInput
		// separately so a nested extension submission cannot take the grant.
		cleanup.push(wrapMethod<object, [string, unknown, PromptOptions], Promise<void>>(session, "_queuePrompt", (commit, ...args) => {
			if (!current() || args[2] !== active()) return commit(...args);
			return scope.run(true, () => commit(...args));
		}));
		cleanup.push(wrapMethod<object, unknown[], Promise<unknown>>(session, "_queueUserInput", (commit, ...args) => {
			if (!current()) return commit(...args);
			const owned = reserved.getStore() === true && scope.getStore() === undefined;
			return scope.run(owned, () => commit(...args));
		}));
		const write = request.mode === "steer" ? "_queueSteer" : "_queueFollowUp";
		cleanup.push(wrapMethod<object, unknown[], Promise<void>>(session, write, (commit, ...args) => {
			if (!current() || !scope.getStore()) return commit(...args);
			check();
			let notifying = false;
			// Queue-update observers may themselves enqueue a user. Only the
			// synchronous Pi write outside that notification owns this request.
			const unmark = wrapMethod<object, [], void>(session, "_emitQueueUpdate", emit => {
				const previous = notifying;
				notifying = true;
				try { emit(); } finally { notifying = previous; }
			});
			const unwatch = wrapMethod<Pending, [User], void>(queue, "enqueue", (push, message) => {
				if (notifying || !current() || !scope.getStore()) return push(message);
				check();
				dispatched = true;
				push(message);
				if (message.role !== "user" || !queue.messages.includes(message)) throw new Error("Unverified report enqueue.");
				request.attach(message, request.mode);
				close();
			});
			try { return commit(...args); }
			finally { unwatch(); unmark(); }
		}));

		let replied = false;
		options.preflightResult = disposition => {
			if (replied) return;
			replied = true;
			if (!dispatched && disposition === "handled") {
				close();
				request.unused();
			}
			callback(disposition);
		};
		external.add(options.preflightResult);
		try {
			check();
			await submit();
		} catch (error) {
			if (!dispatched && !closed) request.unused();
			throw error;
		} finally {
			external.delete(options.preflightResult);
			close();
		}
	}
}
