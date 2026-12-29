import { setTimeout as delay } from "node:timers/promises";
import type { TerminalResult } from "../mailbox/result.ts";
import type { Instance, InstancePool } from "../pool.ts";

export const TOKEN_LIMIT_NOTICE = "[Output truncated at token limit / length]";
export const HANDLED_NOTICE = "Input was handled locally by the child; no model turn started.";

export interface PromptOutcome {
	output: string;
	problem?: string;
	aborted?: true;
	handled?: true;
	ran?: true;
	truncated?: true;
}

/** Preserve free text verbatim. Diagnostics, truncation and time belong to
 * the mailbox metadata, never to the child's answer. */
export function finalizeOutcome(outcome: PromptOutcome, runEndedAt?: number): TerminalResult {
	const output = outcome.aborted || !outcome.output.trim() ? undefined : outcome.output;
	let lastError = outcome.problem;
	// Identical text from a model is still a child report. Only this branch
	// creates a plugin-authored body; never reclassify by matching its text.
	if (!output && !lastError && outcome.handled && !outcome.ran && !outcome.aborted && !outcome.truncated) {
		return { output: HANDLED_NOTICE, handledLocally: true, runEndedAt };
	}
	if (!output) lastError ??= outcome.truncated ? "The run hit the token limit without producing any output."
		: "Run ended without producing any final text.";
	return { output, lastError, outputTruncated: outcome.truncated, runEndedAt };
}

/**
 * Retry foreground delivery while the current dispatch and lease still permit it.
 * Retirement can finish the observed outcome without replaying a prompt.
 * Only the synchronous mailbox commit is retried, never the child prompt.
 */
export async function withDeliveryLease<T>(
	pool: InstancePool,
	instance: Instance,
	isCurrent: () => boolean,
	signal: AbortSignal,
	attempt: () => T,
	onDelayed: () => void,
	retryIo = false,
): Promise<{ value: T } | undefined> {
	let waitMs = 50;
	let warned = false;
	while (!signal.aborted && isCurrent()) {
		const ownership = pool.ownershipState(instance);
		if (ownership === "lost") return undefined;
		if (ownership === "owned") {
			try {
				return { value: attempt() };
			} catch (error) {
				if (!retryIo) throw error;
			}
		}
		if (!warned && waitMs >= 1_000) {
			warned = true;
			onDelayed();
		}
		// A pending retry is not a reason to keep a retiring host process alive.
		try {
			await delay(waitMs, undefined, { ref: false, signal });
		} catch (error) {
			if (signal.aborted) return undefined;
			throw error;
		}
		waitMs = Math.min(waitMs * 2, 1_000);
	}
	return undefined;
}
