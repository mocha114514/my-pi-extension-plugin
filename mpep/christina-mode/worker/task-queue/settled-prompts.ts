import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, ExtensionContext, PromptOptions } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../../shared/method-wrappers.ts";

type SettlingSession = Pick<AgentSession, "prompt"> & {
	sessionManager: ExtensionContext["sessionManager"];
	_isEmittingAgentSettled: boolean;
	_deferredSettledActions: Array<() => Promise<void>>;
};

type Cancel = (reason: string) => void;
type Batch = Set<Cancel>;

// A UI rebind can replace the RPC binding inside the same settlement. The
// running hook still owns its batch, not the newly installed method layer.
const batches = new WeakMap<SettlingSession, Batch>();
const insideSettlement = new AsyncLocalStorage<Batch>();

/** Pi 1.11 returns from prompt() before running a settled action. RPC emits
 * errors only from that original promise. Give an external request its own
 * promise, while Pi still drives the work in the original FIFO position. */
export function bindSettledPrompts(session: SettlingSession) {
	if (typeof Reflect.get(session, "_emitAgentSettled") !== "function") return;
	const manager = session.sessionManager;
	const sessionId = manager.getSessionId();
	const waiting = new Set<Cancel>();
	const preflights = new WeakMap<PromptOptions, () => void>();
	let generation = 0;
	let retired = false;

	const restoreSettlement = wrapMethod<SettlingSession, [], Promise<void>>(session, "_emitAgentSettled", async next => {
		const batch: Batch = new Set();
		batches.set(session, batch);
		try { await insideSettlement.run(batch, next); }
		finally {
			if (batches.get(session) === batch) batches.delete(session);
			// An earlier native action may have thrown before Pi reached ours.
			// Only entries that provably never began are still in this set.
			for (const cancel of batch) cancel("settlement ended before dispatch");
		}
	});

	function invalidate(reason: string) {
		generation++;
		for (const cancel of waiting) cancel(reason);
	}
	const restoreAbort = wrapMethod<SettlingSession, [], Promise<void>>(session, "abort", next => {
		invalidate("worker aborted");
		return next();
	});
	const restoreDispose = wrapMethod<SettlingSession, [], void>(session, "dispose", next => {
		dispose();
		return next();
	});
	function dispose() {
		if (retired) return;
		retired = true;
		invalidate("worker binding was retired");
		restoreAbort();
		restoreDispose();
		restoreSettlement();
	}

	function defer(text: string, options: PromptOptions | undefined, authorized = false): Promise<void> | undefined {
		// A sealed external request can also resolve to an extension command.
		// Preserve its real preflight even when the native prompt returns early.
		if (!session._isEmittingAgentSettled || options?.source !== "rpc" || !options.preflightResult ||
			(!authorized && text.startsWith("/")) || retired) return;
		const batch = batches.get(session);
		// A hook awaiting a prompt must be allowed to return before Pi can
		// drain the queue. It is not a separate inbound RPC handler.
		if (!batch || (!authorized && insideSettlement.getStore() === batch)) return;

		const call = Promise.withResolvers<void>();
		const ticket = generation;
		const request = { ...options };
		const cancel: Cancel = reason => {
			if (!batch.delete(cancel)) return;
			waiting.delete(cancel);
			call.reject(new Error(`Deferred worker prompt not dispatched: ${reason}.`));
		};
		const check = () => {
			if (generation !== ticket || session.sessionManager !== manager || manager.getSessionId() !== sessionId) {
				throw new Error("Deferred worker prompt was cancelled or replaced before dispatch.");
			}
		};
		waiting.add(cancel);
		batch.add(cancel);
		session._deferredSettledActions.push(async () => {
			if (!batch.delete(cancel)) return;
			waiting.delete(cancel);
			// From here on cancellation alone is not proof of non-delivery.
			// Recheck at the actual commit; never manufacture an ACK or clear
			// a remote fence for an already dispatched request.
			preflights.set(request, check);
			try {
				check();
				await session.prompt(text, request);
				call.resolve();
			} catch (error) {
				call.reject(error);
			} finally {
				preflights.delete(request);
			}
		});
		return call.promise;
	}
	return { defer, checkFor: (options?: PromptOptions) => options && preflights.get(options), dispose };
}
