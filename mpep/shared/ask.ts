import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface AskCard {
	questionId: string;
	question: string;
	options: readonly string[];
}

export function createAskCard(question: string, options: readonly string[] = []): AskCard {
	return { questionId: randomUUID(), question, options: [...options] };
}

// One explicit hop per child launch. Always overlay the final spawn environment,
// even when disabled: inheriting a grandparent's channel is not a valid route.
export const ASK_CHANNEL_ENV = "MPEP_ASK_CHANNEL";

export function createAskChannel(): string {
	return `mpep:ask:v1:${randomUUID()}`;
}

export function askChildEnv(channel?: string): Record<string, string> {
	return { [ASK_CHANNEL_ENV]: channel ?? "" };
}

export function readAskChannel(env: NodeJS.ProcessEnv): string | undefined {
	const channel = env[ASK_CHANNEL_ENV];
	return channel && /^mpep:ask:v1:[0-9a-f-]{36}$/.test(channel) ? channel : undefined;
}

/** Only the child's own upward `ask` result carries this envelope, never ask_reply. */
export function askResultDetails(channel: string, card: AskCard) {
	return { channel, card };
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read the live RPC event from the bound child, not history, text or tool arguments. */
export function readChildAsk(event: unknown, channel: string | undefined): AskCard | undefined {
	if (!channel || !record(event) || event.type !== "tool_execution_end" ||
		event.toolName !== "ask" || event.isError !== false || !record(event.result)) return;
	const details = event.result.details;
	if (!record(details) || details.channel !== channel || !record(details.card)) return;
	const { questionId, question, options } = details.card;
	if (typeof questionId !== "string" || !questionId.trim() || typeof question !== "string" || !question.trim() ||
		!Array.isArray(options) || !options.every(option => typeof option === "string")) return;
	return { questionId, question, options: [...options] };
}

export type AskReceipt = "queued" | "started";

/** Use the host's own RPC request ID. A prompt steers a busy child and starts an idle one. */
export function askReplyPrompt(parent: string, card: AskCard, answer: string) {
	const payload = { source: parent, questionId: card.questionId, question: card.question, answer };
	return {
		type: "prompt",
		streamingBehavior: "steer",
		message: `Answer from your direct parent agent, not a user decision or approval:\n${JSON.stringify(payload)}`,
	} as const;
}

/** Pass the matched successful prompt response's data, not a write receipt or the full event. */
export function requireAskReceipt(data: unknown): AskReceipt {
	if (record(data) && (data.disposition === "queued" || data.disposition === "started")) {
		return data.disposition;
	}
	throw new Error("The child did not confirm an Ask reply as queued or started.");
}

export interface ChildAsk {
	readonly card: AskCard;
	/** Host-owned child label and original task identity, never supplied by the model. */
	readonly source: string;
	readonly taskId: string;
	/** Recheck the captured task and child generation before sending. The optional
	 * signal belongs to this call only; it cannot revoke an existing write.
	 * Reject on failed or unknown delivery. */
	deliver(answer: string, signal?: AbortSignal): Promise<AskReceipt>;
}

export interface AskBridge {
	/** Retire this binding on shutdown/reload; a replacement must be discovered again. */
	readonly signal: AbortSignal;
	/** Synchronous. Returns a registration-specific cancel function, or undefined if rejected/duplicate. */
	register(request: ChildAsk): (() => void) | undefined;
}

// Pi dispatches this lookup synchronously within one runtime. The bridge itself
// never crosses RPC, and separately loaded copies need no shared module state.
const LOOKUP = "mpep:ask:lookup:v1";
type AskRuntime = Pick<ExtensionAPI, "events" | "getActiveTools">;

/** Ask publishes only for a live, enabled session. Dispose before replacing its pending registry. */
export function provideAskBridge(pi: AskRuntime, register: AskBridge["register"]): () => void {
	const lifetime = new AbortController();
	const available = () => !lifetime.signal.aborted && pi.getActiveTools().includes("ask_reply");
	const bridge: AskBridge = {
		signal: lifetime.signal,
		register: request => available() ? register(request) : undefined,
	};
	const off = pi.events.on(LOOKUP, accept => {
		if (typeof accept === "function" && available()) accept(bridge);
	});
	return () => {
		off();
		lifetime.abort();
	};
}

/** Probe at launch and again on receipt. No provider or inactive ask_reply means no usable parent. */
export function getAskBridge(pi: Pick<ExtensionAPI, "events">): AskBridge | undefined {
	let current: AskBridge | undefined;
	pi.events.emit(LOOKUP, (bridge: AskBridge) => { current = bridge; });
	return current;
}
