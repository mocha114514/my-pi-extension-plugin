import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";

// Keep the original ID for a first use. A later occurrence gets a collision-free
// symbol, never a synthetic protocol ID passed to Pi or saved in the session.
export type ToolKey = string | symbol;

export interface ToolRecord {
	id: ToolKey;
	name: string;
	args: Record<string, unknown>;
	output: string;
	isPartial: boolean;
	isError: boolean;
	isExpanded: boolean;
	/** Even an empty partial result is evidence, unlike a provisional stop diagnostic. */
	hasResult?: boolean;
}

export interface ThinkingRecord {
	type: "thinking";
	key: string;
	output: string;
	isExpanded: boolean;
}

/** An extension custom message folded into the current activity group. */
export interface CustomMessageRecord {
	type: "custom";
	/** Live UI messages retain their object identity; replay supplies the persisted entry ID. */
	key: object | string;
	/** customType, used for the fallback header when no live view was captured. */
	label: string;
	/** Delegate into the standalone CustomMessageComponent, captured post-construction. */
	view?: ToolView;
	/** Re-renders the owning group once the view arrives after the claim. */
	refresh?: () => void;
}

/**
 * An extension custom entry folded into the current activity group. Unlike custom
 * messages, entries may be pure archives with no renderer at all, so a record only
 * becomes visible once ./capture/entry.ts binds a real component instance to it.
 */
export interface CustomEntryRecord {
	type: "customEntry";
	/** Session entry id — unique and stable across reload. */
	id: string;
	view?: ToolView;
	refresh?: () => void;
}

/**
 * An info-level extension notification (ctx.ui.notify → showStatus) folded into the
 * current activity group. Notifications never touch the session — they are pure
 * visual writes — so the record only exists in memory, always carries a live view,
 * and there is nothing to re-derive or reconcile on session reload.
 */
export interface NotificationRecord {
	type: "notification";
	/** The status text for this batch, rendered with the current theme. */
	view: Component;
	refresh?: () => void;
}

/** A Pi/runtime failure, independent of a tool's own result status. */
export interface ErrorRecord {
	type: "error";
	output: string;
}

export interface ToolActivity {
	type: "tool";
	key: ToolKey;
	toolCallId: string;
	started?: boolean;
}

export type Activity =
	| ErrorRecord
	| ThinkingRecord
	| ToolActivity
	| CustomMessageRecord
	| CustomEntryRecord
	| NotificationRecord;

export interface TurnState {
	id: number;
	tools: Map<ToolKey, ToolRecord>;
	activities: Activity[];
	expanded: boolean;
	sealed: boolean;
	refresh?: () => void;
}

export interface ActivePreview {
	type: "tool" | "thinking";
	header: string;
	output: string;
	isError: boolean;
}

export type MessagePart = { type: "text"; index: number } | { type: "group"; groupId: number };

export interface MessageState {
	id: number;
	message: AssistantMessage;
	parts: MessagePart[];
	/** A preceding message owns this open group; do not emit a second header for it. */
	inheritedGroupId?: number;
	/** Visible block slots, remapped to the final indices after message_end. */
	blocks: Map<number, ThinkingRecord | ToolActivity | "text">;
	finished: boolean;
	/** Pi mutates the message in place, including a provisional cancellation or length stop. */
	finalStop?: AssistantMessage["stopReason"];
	/** An earlier message_end handler can drop calls before the UI confirms the final replacement. */
	unmatchedTools?: ToolActivity[];
	/** One failure per assistant response, even if message_end or rendering repeats. */
	error?: ErrorRecord;
	process?: ProcessFoldState;
	refresh?: () => void;
}

export interface ProcessFoldState {
	messages: MessageState[];
	expanded: boolean;
	fold?: {
		anchorMessageId: number;
		finalMessageId: number;
		finalPartIndex: number;
		failed: boolean;
	};
}

export interface ToolView extends Component {
	setExpanded(expanded: boolean): void;
}

export interface ToolPresentationContext {
	toolCallId: string;
	isError: boolean;
	invalidate(): void;
}
