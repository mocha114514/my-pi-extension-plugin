import { markFoldChange } from "./fold-change.ts";
import type { MessagePart, MessageState, ProcessFoldState, TurnState } from "../extension-types.ts";

type Groups = ReadonlyMap<number, TurnState>;

const processes = new Set<ProcessFoldState>();
const pending = new Map<ProcessFoldState, Groups>();
const answerLayouts = new WeakMap<MessageState, { expanded: MessagePart[]; collapsed: MessagePart[] }>();
let active: ProcessFoldState | undefined;

export function registerProcessFoldMessage(message: MessageState, expanded: boolean, groups: Groups): void {
	if (message.process) return;
	if (!active) {
		active = { messages: [], expanded };
		processes.add(active);
		pending.set(active, groups);
	}
	active.messages.push(message);
	message.process = active;
}

/** A user/custom message is a visible boundary, even when queued within one agent run. */
export function separateProcessFold(): void {
	active = undefined;
}

function trailingAnswerIndex(last: MessageState, groups: Groups): number {
	// Only a clean stop keeps a final answer outside the disclosure.
	if (last.message.stopReason !== "stop") return Number.MAX_SAFE_INTEGER;

	// A status can arrive between text deltas or just before message_end. Check
	// the settled group: a later tool, thought or diagnostic makes it real work.
	const parts = last.parts;
	let first = parts.length;
	let lastNotice = -1;
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i];
		if (part.type === "text") {
			first = i;
			continue;
		}
		const group = groups.get(part.groupId);
		if (!group?.activities.length || group.activities.some(item => item.type !== "notification")) break;
		if (lastNotice === -1) lastNotice = i;
	}

	// The renderer uses a single suffix boundary. Keep the original ordering
	// when open, and omit only interleaved/trailing notices when closed. Both
	// layouts reuse the same text slots, so selections follow the same slices.
	if (lastNotice > first) {
		answerLayouts.set(last, {
			expanded: parts,
			collapsed: parts.filter((part, i) => i < first || part.type === "text"),
		});
	}
	return first;
}

function refreshProcess(process: ProcessFoldState): void {
	const last = process.messages.at(-1)!;
	const layout = answerLayouts.get(last);
	if (layout) last.parts = process.expanded ? layout.expanded : layout.collapsed;
	for (const message of process.messages) message.refresh?.();
}

function foldAnchor(process: ProcessFoldState, last: MessageState, finalPartIndex: number): MessageState | undefined {
	return process.messages.find((message) => {
		if (message.parts.length === 0) return false;
		if (message.id !== last.id) return true;
		if (last.message.stopReason !== "stop") return true;
		return finalPartIndex > 0 || answerLayouts.has(last);
	});
}

/**
 * Complete pending processes at a run or user boundary. A final failure keeps
 * its activity summaries exposed instead of hiding them in an outer disclosure.
 * The compaction-kept tail is no longer tagged here; the whole region in front of
 * the compaction banner folds behind the "Retained content" header instead
 * (see ../compaction/retained-region.ts).
 */
export function completeProcessFolds(): void {
	separateProcessFold();
	for (const [process, groups] of pending) {
		if (process.fold) continue;
		const last = process.messages.at(-1);
		if (!last) continue;
		last.finished = true;
		// Keep the failed run's activity summary (including error N) accessible.
		// An outer process disclosure would hide it behind a second fold.
		if (last.message.stopReason === "error") continue;
		const finalPartIndex = trailingAnswerIndex(last, groups);
		const anchor = foldAnchor(process, last, finalPartIndex);
		// Direct answers with no preceding work do not need an empty disclosure.
		if (!anchor) continue;
		markFoldChange();
		process.fold = { anchorMessageId: anchor.id, finalMessageId: last.id, finalPartIndex };
		refreshProcess(process);
	}
	pending.clear();
}

export function toggleProcessFold(process: ProcessFoldState): void {
	if (!process.fold) return;
	markFoldChange();
	process.expanded = !process.expanded;
	refreshProcess(process);
}

export function setAllProcessFoldsExpanded(expanded: boolean): void {
	for (const process of processes) {
		if (process.expanded === expanded) continue;
		// Pending processes inherit changes made during the reply. Settlement only
		// adds the disclosure; it must not reset the choice or touch earlier folds.
		process.expanded = expanded;
		if (!process.fold) continue;
		markFoldChange();
		refreshProcess(process);
	}
}

export function resetProcessFolds(): void {
	processes.clear();
	pending.clear();
	active = undefined;
}
