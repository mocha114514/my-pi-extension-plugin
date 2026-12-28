import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import {
	completeStreamId,
	createToolRecord,
	latestCall,
	registerCall,
	resetToolInstances,
	retireCall,
	startExecution,
} from "./tool-instances.ts";
import { markFoldChange } from "./fold-change.ts";
import { reconcileFinalLayout } from "./final-message-layout.ts";
import {
	completeProcessFolds,
	registerProcessFoldMessage,
	resetProcessFolds,
	setAllProcessFoldsExpanded,
} from "./process-fold.ts";
import type {
	Activity,
	CustomEntryRecord,
	CustomMessageRecord,
	MessageState,
	NotificationRecord,
	ToolActivity,
	ToolKey,
	ToolRecord,
	ToolView,
	TurnState,
} from "../extension-types.ts";

export const turnStates = new Map<number, TurnState>();
export const toolCallTurnMap = new Map<ToolKey, number>();
export const toolViews = new Map<ToolKey, ToolView>();
/** A timestamp is not unique, even for two messages from the very same extension. */
export const customClaims = new Map<CustomMessageRecord["key"], CustomMessageRecord>();
/** Claimed custom entries by session entry id; their components render empty in place. */
export const customEntryClaims = new Map<string, CustomEntryRecord>();
export const liveState = { globalExpanded: false };

export interface PendingActivity {
	activity: Activity;
	group?: TurnState;
	onBind?: (group: TurnState) => void;
}

let messages = new WeakMap<AssistantMessage, MessageState>();
const timestamps = new Map<number, MessageState[]>();
let activeMessage: MessageState | undefined;
let activeGroup: TurnState | undefined;
let pendingActivities: PendingActivity[] = [];
// Notes flushed after tool results are provisional until the next assistant starts.
// If a user or settlement comes first, history will paint them as standalone rows.
const trailingCustom = new Map<CustomMessageRecord, TurnState>();
let isRunActive = false;
let nextMessageId = 0;
let nextGroupId = 0;

export function markRunStart(): void {
	isRunActive = true;
}

/** Keep a visible custom message on its own side of a steering / settlement boundary. */
export function releaseTrailingCustomMessages(): void {
	const changed = new Set<TurnState>();
	for (const [record, group] of trailingCustom) {
		customClaims.delete(record.key);
		const index = group.activities.indexOf(record);
		if (index >= 0) group.activities.splice(index, 1);
		changed.add(group);
	}
	trailingCustom.clear();
	pendingActivities = pendingActivities.filter(({ activity }) => {
		if (activity.type !== "custom") return true;
		customClaims.delete(activity.key);
		return false;
	});
	for (const group of changed) group.refresh?.();
}

export function markRunEnd(): void {
	isRunActive = false;
	releaseTrailingCustomMessages();
	// Pending custom items have no visible fold host. Removing only their claims
	// lets the original chat components paint them again on Pi's settlement frame.
	for (const { activity } of pendingActivities) {
		if (activity.type === "customEntry" && customEntryClaims.get(activity.id) === activity) {
			customEntryClaims.delete(activity.id);
		}
	}
	pendingActivities = [];
}

export function isAgentRunActive(): boolean {
	return isRunActive;
}

export function hasPendingActivities(): boolean {
	return pendingActivities.length > 0;
}

export function resetTurnState(expanded = false): void {
	resetProcessFolds();
	resetToolInstances();
	turnStates.clear();
	toolCallTurnMap.clear();
	toolViews.clear();
	messages = new WeakMap();
	timestamps.clear();
	customClaims.clear();
	trailingCustom.clear();
	customEntryClaims.clear();
	pendingActivities = [];
	isRunActive = false;
	activeMessage = undefined;
	activeGroup = undefined;
	nextMessageId = 0;
	nextGroupId = 0;
	liveState.globalExpanded = expanded;
}

export function getMessageState(message: AssistantMessage): MessageState | undefined {
	const exact = messages.get(message);
	if (exact) return exact;
	const candidates = timestamps.get(message.timestamp);
	if (candidates?.length === 1) return candidates[0];
	// Timestamps are not identifiers: two responses may start in the same millisecond.
	return candidates?.find((candidate) =>
		message.content.some(
			(block) =>
				block.type === "toolCall" &&
				candidate.message.content.some((other) => other.type === "toolCall" && other.id === block.id),
		),
	);
}

export function getTurnId(toolCallId: ToolKey): number | undefined {
	return toolCallTurnMap.get(toolCallId);
}

/**
 * Fold an extension custom message into the active group. Only mid-run displayable
 * messages qualify: a live group means the agent is between agent_start/agent_settled,
 * which is exactly where steered and turn-deferred notes land. Idle notifications
 * (no active group) and invisible context injections (display:false) stay outside.
 */
export function observeCustomMessage(message: {
	customType?: string;
	display?: boolean;
	timestamp?: number;
}): boolean {
	if (message.display === false) return false;
	// The extension event and the actual UI write normally share the same message.
	if (customClaims.has(message)) return true;
	if (!activeGroup && !isRunActive) return false;
	claimCustomMessage(message, message.customType);
	return true;
}

function claimCustomMessage(key: CustomMessageRecord["key"], customType?: string): void {
	const record: CustomMessageRecord = { type: "custom", key, label: customType ?? "custom" };
	customClaims.set(key, record);
	const bind = (group: TurnState) => {
		record.refresh = () => group.refresh?.();
	};
	if (!activeGroup) {
		pendingActivities.push({ activity: record, onBind: bind });
		return;
	}
	bind(activeGroup);
	activeGroup.activities.push(record);
	if (!activeMessage) trailingCustom.set(record, activeGroup);
	activeGroup.refresh?.();
}

/** Claim a potentially visible entry before Pi binds its component. */
export function observeCustomEntry(entry: { id?: string }): boolean {
	if (!entry.id) return false;
	if (activeGroup) {
		const group = activeGroup;
		const record: CustomEntryRecord = {
			type: "customEntry",
			id: entry.id,
			refresh: () => group.refresh?.(),
		};
		group.activities.push(record);
		customEntryClaims.set(record.id, record);
		group.refresh?.();
		return true;
	}
	if (!isRunActive) return false;
	const record: CustomEntryRecord = {
		type: "customEntry",
		id: entry.id,
	};
	customEntryClaims.set(record.id, record);
	pendingActivities.push({
		activity: record,
		onBind: (group) => {
			record.refresh = () => group.refresh?.();
		},
	});
	return true;
}

/** Whether an activity group is currently collecting (agent mid-run). */
export function hasActiveGroup(): boolean {
	return activeGroup !== undefined;
}

/** Claim a live Pi error only when a visible activity group can own it. */
export function observePiError(output: string): boolean {
	if (!activeGroup) return false;
	activeGroup.activities.push({ type: "error", output });
	activeGroup.refresh?.();
	return true;
}

/**
 * Fold an info-level extension notification (ctx.ui.notify) into the active group.
 * The view is built by ../capture/notify.ts from a per-batch snapshot of the status.
 * When the agent is mid-run but activeGroup is not yet instantiated (e.g. during
 * the "context" phase before the LLM streams any response), the activity is queued
 * as pending and bound as soon as the assistant message begins.
 */
export function observeNotification(
	view: Component,
	onBind?: (group: TurnState) => void,
): { group?: TurnState; activity: Activity } | undefined {
	if (activeGroup) {
		const group = activeGroup;
		const activity: Activity = { type: "notification", view, refresh: () => group.refresh?.() };
		group.activities.push(activity);
		group.refresh?.();
		return { group, activity };
	}
	if (!isRunActive) return undefined;
	const activity: NotificationRecord = { type: "notification", view };
	const holder: PendingActivity = {
		activity,
		onBind,
	};
	activity.refresh = () => holder.group?.refresh?.();
	pendingActivities.push(holder);
	return { activity };
}

export function sealActiveGroup(): void {
	const group = activeGroup;
	activeGroup = undefined;
	if (!group) return;
	group.sealed = true;
	group.refresh?.();
}

function createGroup(expanded = liveState.globalExpanded): TurnState {
	const group: TurnState = {
		id: ++nextGroupId,
		tools: new Map(),
		activities: [],
		expanded,
		sealed: false,
	};
	turnStates.set(group.id, group);
	return group;
}

function ensureActiveGroup(state: MessageState): TurnState {
	if (!activeGroup) {
		activeGroup = createGroup();
		state.parts.push({ type: "group", groupId: activeGroup.id });
	}
	return activeGroup;
}

function observeText(state: MessageState, index: number, text: string): void {
	if (state.blocks.has(index) || !text.trim()) return;
	sealActiveGroup();
	state.blocks.set(index, "text");
	state.parts.push({ type: "text", index });
}

// Normal streaming ends with the same slots, possibly followed by extra text.
// An insertion into a blank slot before an activity is not an append.
function appendFinalText(state: MessageState): boolean {
	const { content } = state.message;
	let last = -1;
	for (const [index, original] of state.blocks) {
		const block = content[index];
		if (original === "text") {
			if (block?.type !== "text" || !block.text.trim()) return false;
		} else if (original.type === "tool") {
			if (block?.type !== "toolCall" || block.id !== original.toolCallId) return false;
		} else if (block?.type !== "thinking" || block.thinking !== original.output) return false;
		last = Math.max(last, index);
	}
	for (const [index, block] of content.entries()) {
		if (state.blocks.has(index)) continue;
		if (block.type === "thinking" && !block.thinking.trim()) continue;
		if (block.type !== "text" || (index < last && block.text.trim())) return false;
	}
	for (let index = last + 1; index < content.length; index++) {
		const block = content[index];
		if (block.type === "text") observeText(state, index, block.text);
	}
	return true;
}

/** Apply the last replacement after all extension handlers, before Pi finalizes native rows. */
export function observeFinalAssistantText(
	message: AssistantMessage,
	streamingMessage?: AssistantMessage,
	withdraw?: (call: ToolActivity) => boolean,
): MessageState | undefined {
	// An earlier handler may have returned a different object. Never identify
	// a mounted stream by timestamp, tool name or a protocol ID alone.
	const mounted = streamingMessage && messages.get(streamingMessage);
	const state = messages.get(message) ?? mounted;
	if (!state?.finished) return;
	if (mounted !== state || !isRunActive || !withdraw) {
		finalizeMessage(state, message);
		return;
	}
	finalizeMessage(state, message, (call) => {
		if (!withdraw(call)) return false;
		retireCall(call);
		toolViews.delete(call.key);
		return true;
	});
	return state;
}

// Pi gives pending rows an error-shaped abort notice. Keep that presentation,
// but distinguish it from an execution result on this exact call instance.
const abortedCalls = new WeakSet<ToolRecord>();

export function isAbortedWithoutResult(tool: ToolRecord): boolean {
	// Replay can deliver the independent result after the assistant was finalized.
	return !tool.hasResult && abortedCalls.has(tool);
}

function finalizeMessage(
	state: MessageState,
	message: AssistantMessage,
	withdraw?: (call: ToolActivity) => boolean,
): void {
	messages.set(message, state);
	state.message = message;
	const hardStop = message.stopReason === "aborted" || message.stopReason === "length";
	const changedStop = state.finished && state.finalStop !== message.stopReason;
	state.finalStop = message.stopReason;
	if (changedStop || state.error || message.stopReason === "error" || state.unmatchedTools || !appendFinalText(state)) {
		const tail = reconcileFinalLayout(state, turnStates, toolCallTurnMap, createGroup, withdraw);
		if (activeGroup !== tail) sealActiveGroup();
		// A failed attempt may be retried; only cancellation and truncation cut the run.
		if (tail && !hardStop && (!state.finished || isRunActive)) {
			tail.sealed = false;
			activeGroup = tail;
		}
	}

	// The stop reason seen by our handler can itself be replaced. A synthesized
	// failure is reversible; a real execution or result is never overwritten here.
	for (const [index, slot] of state.blocks) {
		if (slot === "text" || slot.type !== "tool") continue;
		const block = message.content[index];
		const groupId = toolCallTurnMap.get(slot.key);
		const tool = groupId === undefined ? undefined : turnStates.get(groupId)?.tools.get(slot.key);
		if (block?.type !== "toolCall" || !tool || tool.hasResult) continue;
		if (message.stopReason === "aborted") abortedCalls.add(tool);
		else abortedCalls.delete(tool);
		if (slot.started) continue;
		tool.name = block.name;
		tool.args = block.arguments;
		tool.isError = hardStop || message.stopReason === "error";
		tool.isPartial = !tool.isError;
		tool.output = tool.isError ? message.errorMessage || message.stopReason : "";
	}
	if (hardStop) sealActiveGroup();
}

/** Pending notes can arrive after the last delta, just before message_end. */
function bindPendingActivities(state: MessageState): TurnState | undefined {
	if (!pendingActivities.length) return;
	const group = ensureActiveGroup(state);
	for (const pending of pendingActivities) {
		pending.group = group;
		pending.onBind?.(group);
		group.activities.push(pending.activity);
	}
	pendingActivities = [];
	return group;
}

/** Only protocol events allocate groups. Rendering never changes activity ownership. */
export function observeAssistant(message: AssistantMessage, start = false): void {
	let state = start ? undefined : (messages.get(message) ?? activeMessage);
	if (!state) {
		state = {
			id: ++nextMessageId,
			message,
			parts: [],
			inheritedGroupId: activeGroup?.id,
			blocks: new Map(),
			finished: false,
		};
		registerProcessFoldMessage(state, liveState.globalExpanded, turnStates);
		const candidates = timestamps.get(message.timestamp) ?? [];
		candidates.push(state);
		timestamps.set(message.timestamp, candidates);
	}
	messages.set(message, state);
	state.message = message;
	activeMessage = state;
	trailingCustom.clear();
	const changed = new Set<TurnState>();

	const pending = bindPendingActivities(state);
	if (pending) changed.add(pending);

	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index];
		if (block.type === "text") {
			observeText(state, index, block.text);
			continue;
		}
		if (block.type === "thinking" && !block.thinking.trim()) continue;
		const existing = state.blocks.get(index);
		if (existing) {
			if (
				block.type === "thinking" &&
				existing !== "text" &&
				existing?.type === "thinking" &&
				existing.output !== block.thinking
			) {
				existing.output = block.thinking;
				if (activeGroup) changed.add(activeGroup);
			} else if (block.type === "toolCall" && existing !== "text" && existing.type === "tool") {
				completeStreamId(existing, block.id);
				if (existing.toolCallId !== block.id) continue;
				const groupId = toolCallTurnMap.get(existing.key);
				const group = groupId === undefined ? undefined : turnStates.get(groupId);
				const tool = group?.tools.get(existing.key);
				if (tool) {
					tool.name = block.name;
					tool.args = block.arguments;
				}
			}
			continue;
		}
		// A final replacement may move an existing call into an unused slot.
		// Reconcile its position later; only a different response can reuse the ID.
		if (block.type === "toolCall" && latestCall(block.id) !== undefined &&
			[...state.blocks.values()].some((slot) => slot !== "text" && slot.type === "tool" && slot.toolCallId === block.id)) {
			continue;
		}
		const group = ensureActiveGroup(state);
		if (block.type === "thinking") {
			const activity = {
				type: "thinking" as const,
				key: `${state.id}:${index}`,
				output: block.thinking,
				isExpanded: false,
			};
			group.activities.push(activity);
			state.blocks.set(index, activity);
		} else if (block.type === "toolCall") {
			const activity = registerCall(block.id);
			toolCallTurnMap.set(activity.key, group.id);
			group.tools.set(activity.key, createToolRecord(activity.key, block));
			group.activities.push(activity);
			state.blocks.set(index, activity);
		}
		changed.add(group);
	}
	for (const group of changed) group.refresh?.();
}

export function observeToolResult(toolCallId: string, result: unknown, isPartial: boolean, isError: boolean): void {
	updateToolInstance(latestCall(toolCallId), result, isPartial, isError);
}

export function updateToolInstance(key: ToolKey | undefined, result: unknown, isPartial: boolean, isError: boolean): void {
	if (key === undefined) return;
	const groupId = toolCallTurnMap.get(key);
	const group = groupId === undefined ? undefined : turnStates.get(groupId);
	const tool = group?.tools.get(key);
	if (!tool || !group) return;
	// Late partial output cannot undo a completed (or interrupted) execution.
	if (!tool.isPartial && isPartial) return;
	tool.hasResult = true;
	tool.isPartial = isPartial;
	tool.isError = isError;
	tool.output = getResultText(result);
	group.refresh?.();
}

export function getResultText(result: unknown): string {
	if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
	return result.content
		.flatMap((block: unknown) =>
			block &&
			typeof block === "object" &&
			"type" in block &&
			block.type === "text" &&
			"text" in block &&
			typeof block.text === "string"
				? [block.text]
				: [],
		)
		.join("\n");
}

export function endLiveCollection(): void {
	for (const group of turnStates.values()) {
		let changed = false;
		for (const tool of group.tools.values()) {
			if (!tool.isPartial) continue;
			tool.isPartial = false;
			tool.isError = true;
			tool.output ||= "Execution ended without a result";
			changed = true;
		}
		if (changed) group.refresh?.();
	}
	markRunEnd();
	sealActiveGroup();
	activeMessage = undefined;
	completeProcessFolds();
}

export function finishAssistant(message: AssistantMessage): void {
	// Pi normalizes an extension's replacement only after every message_end handler.
	if (message.content == null) message = { ...message, content: [] };
	// Match the replacement against the original stream before collecting any
	// new slots. A shifted block must not mutate the old occupant by position.
	if (!messages.has(message) && !activeMessage) observeAssistant(message, true);
	const state = messages.get(message) ?? activeMessage;
	if (state) {
		bindPendingActivities(state)?.refresh?.();
		finalizeMessage(state, message);
		state.finished = true;
	}
	activeMessage = undefined;
}

export function syncFromSessionHistory(
	entries: readonly { type: string; message?: unknown; customType?: string }[],
	isRunning = false,
	expanded = false,
	isArchiveOnly?: (customType: string) => boolean,
): void {
	resetTurnState(expanded);
	isRunActive = isRunning;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "compaction") {
			sealActiveGroup();
			// The compaction boundary seals the kept tail like any other boundary; the
			// retained region header (../compaction/retained-region.ts) now marks the whole tail.
			completeProcessFolds();
		} else if (entry.type === "branch_summary") {
			sealActiveGroup();
			completeProcessFolds();
		} else if (entry.type === "custom_message") {
			// Invisible context injections (display:false, e.g. subagent notices and
			// compaction forewarnings) are never boundaries, matching the live
			// message_start path. Without this check the replay splits a fold at
			// every invisible message that the live path correctly ignored.
			const display = (entry as { display?: boolean }).display;
			if (display !== false && !claimHistoryCustomMessage(entry, entries, index, isRunning)) {
				sealActiveGroup();
				completeProcessFolds();
			}
			continue;
		} else if (entry.type === "custom") {
			// Keep the full history for boundary decisions. Only skip the UI claim:
			// a pending entry would otherwise create a group on the next plain answer.
			if (entry.customType !== undefined && isArchiveOnly?.(entry.customType)) continue;
			claimHistoryCustomEntry(entry, entries, index, isRunning);
			continue;
		}
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || !("role" in entry.message))
			continue;
		if (entry.message.role === "assistant") {
			// Pi normalizes old null/missing content later in sessionEntryToContextMessages.
			// Mirror that boundary before indexing, without mutating the persisted entry.
			const raw = entry.message as AssistantMessage;
			const assistant = raw.content == null ? { ...raw, content: [] } : raw;
			observeAssistant(assistant, true);
			finishAssistant(assistant);
		} else if (entry.message.role === "toolResult") {
			const result = entry.message as ToolResultMessage;
			observeToolResult(result.toolCallId, result, false, result.isError);
		} else if (entry.message.role === "system") {
			// System messages record prompt/tool mutations (e.g. toolsRemoved/toolsAdded)
			// and do not render or act as turn boundaries.
			continue;
		} else {
			sealActiveGroup();
			completeProcessFolds(entry.message.role === "user");
		}
	}
	if (!isRunning) endLiveCollection();
	else {
		// A live rebuild may occur after tool_execution_start and before its result.
		for (const group of turnStates.values()) {
			for (const item of group.activities) {
				if (item.type === "tool" && group.tools.get(item.key)?.isPartial && latestCall(item.toolCallId) === item.key) {
					startExecution(item.toolCallId);
				}
			}
		}
	}
	setAllProcessFoldsExpanded(expanded);
}

/**
 * Shared mid-run test for history rebuild: the painted order must show more assistant
 * activity after this entry (steered/deferred content always re-enters the loop).
 * An active rebuild can also include trailing drafts already committed by Pi.
 * They may still bind to the next assistant, or return to the chat at settlement.
 */
function hasFollowingAssistant(
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	for (let i = index + 1; i < entries.length; i++) {
		const next = entries[i];
		if (next.type === "compaction" || next.type === "branch_summary") return false;
		// Consecutive custom items claim one by one; only the run's continuation decides.
		if (next.type === "custom_message" || next.type === "custom") continue;
		if (next.type !== "message") continue;
		const role = (next.message as { role?: string } | undefined)?.role;
		if (role === "toolResult" || role === "system") continue;
		return role === "assistant";
	}
	return isRunning;
}

function claimHistoryCustomMessage(
	entry: { type: string; message?: unknown },
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	const custom = entry as { id?: string; display?: boolean; customType?: string };
	if (!custom.id || custom.display === false || !hasFollowingAssistant(entries, index, isRunning)) return false;
	claimCustomMessage(custom.id, custom.customType);
	return true;
}

function claimHistoryCustomEntry(
	entry: { type: string; message?: unknown },
	entries: readonly { type: string; message?: unknown }[],
	index: number,
	isRunning: boolean,
): boolean {
	const custom = entry as { id?: string };
	if (!custom.id || !hasFollowingAssistant(entries, index, isRunning)) return false;
	const record: CustomEntryRecord = {
		type: "customEntry",
		id: custom.id,
	};
	customEntryClaims.set(record.id, record);
	if (activeGroup) {
		const group = activeGroup;
		record.refresh = () => group.refresh?.();
		group.activities.push(record);
	} else {
		pendingActivities.push({
			activity: record,
			onBind: (group) => {
				record.refresh = () => group.refresh?.();
			},
		});
	}
	return true;
}

export function toggleTurnExpanded(turnId: number): void {
	const group = turnStates.get(turnId);
	if (!group) return;
	markFoldChange();
	group.expanded = !group.expanded;
	for (const tool of group.tools.values()) {
		tool.isExpanded = false;
		toolViews.get(tool.id)?.setExpanded(false);
	}
	for (const activity of group.activities) if (activity.type === "thinking") activity.isExpanded = false;
	group.refresh?.();
}

export function setAllGlobalExpanded(expanded: boolean): void {
	if (liveState.globalExpanded === expanded) return;
	markFoldChange();
	liveState.globalExpanded = expanded;
	const refreshes = new Set<() => void>();
	for (const group of turnStates.values()) {
		group.expanded = expanded;
		for (const tool of group.tools.values()) tool.isExpanded = false;
		for (const activity of group.activities) if (activity.type === "thinking") activity.isExpanded = false;
		if (group.refresh) refreshes.add(group.refresh);
	}
	for (const view of toolViews.values()) view.setExpanded(false);
	for (const refresh of refreshes) refresh();
	setAllProcessFoldsExpanded(expanded);
}

export function toggleToolExpanded(toolCallId: ToolKey, previous?: boolean): void {
	const id = toolCallTurnMap.get(toolCallId);
	const group = id === undefined ? undefined : turnStates.get(id);
	const tool = group?.tools.get(toolCallId);
	if (!tool) return;
	markFoldChange();
	tool.isExpanded = !(previous ?? tool.isExpanded);
	toolViews.get(toolCallId)?.setExpanded(tool.isExpanded);
	group?.refresh?.();
}
