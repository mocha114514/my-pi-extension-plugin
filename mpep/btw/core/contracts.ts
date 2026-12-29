import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

/** Only explicit side-chat text crosses this boundary. Never pass Pi events,
 * tool calls, credentials or a live session to the conversation controller. */
export interface BtwExchange {
	readonly question: string;
	readonly answer: string;
}

/** Only the choice and the pinned model's supported levels belong in the UI. */
export interface BtwThinking {
	readonly level: ModelThinkingLevel;
	readonly levels: readonly ModelThinkingLevel[];
}

export interface BtwRequest {
	/** Previous exchanges in order, excluding this question and unsent drafts. */
	readonly history: readonly BtwExchange[];
	readonly question: string;
	/** Fixed at Send. Omission uses the captured level, not the live main chat. */
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly signal: AbortSignal;
	/** Append only new, displayable answer text. No reasoning or protocol data. */
	readonly onDelta: (text: string) => void;
}

/** A successful answer is the full final text, not another delta. Failures
 * carry no provider details. Report input/context overflow as too-long. */
export type BtwResult =
	| { readonly kind: "done"; readonly text: string }
	| { readonly kind: "too-long" | "failed" | "cancelled" };

/** One exclusive in-memory lease. The adapter privately binds BOTH the safe
 * immutable Pi background and the model selected at capture time. Never read
 * the live branch/model again in respond. No tools, trimming or retries.
 * Release must drop retained references even after abort, without throwing. */
export interface BtwSnapshot {
	readonly thinking?: BtwThinking;
	readonly respond: (request: BtwRequest) => Promise<BtwResult>;
	readonly release: () => void;
}

/** Called when opening without a snapshot (including retries) or on explicit
 * refresh. Each success transfers a fresh independent lease, including a
 * late success after cancellation.
 * Return undefined when no safe background/model is available. */
export type BtwCapture = (signal: AbortSignal) =>
	| BtwSnapshot | undefined
	| Promise<BtwSnapshot | undefined>;
