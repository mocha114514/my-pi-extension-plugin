import type { Activity, ErrorRecord, MessagePart, MessageState, ThinkingRecord, ToolActivity, ToolKey, TurnState } from "../extension-types.ts";
import { createToolRecord, registerCall } from "./tool-instances.ts";

type BlockActivity = ThinkingRecord | ToolActivity | ErrorRecord;

/**
 * Pi replaces the message in place, so the original indices are available only
 * in the stream's slot map. Tool call IDs survive the replacement. Thinking has
 * no mandatory ID: reserve unchanged records first, then pair rewritten runs in
 * source order. A text edit must not discard a thought's manual expansion state.
 */
function matchBlocks(state: MessageState): {
	slots: MessageState["blocks"];
	removed: Set<Activity>;
} {
	const thoughts: ThinkingRecord[] = [];
	const calls = new Map<string, ToolActivity>();
	for (const call of state.unmatchedTools ?? []) calls.set(call.toolCallId, call);
	for (const block of state.blocks.values()) {
		if (block === "text") continue;
		if (block.type === "thinking") thoughts.push(block);
		else calls.set(block.toolCallId, block);
	}

	const slots: MessageState["blocks"] = new Map();
	const seenCalls = new Set<string>();
	const reserved = new Set<ThinkingRecord>();
	const pending: { index: number; output: string }[] = [];
	let ordinal = 0;
	for (const [index, block] of state.message.content.entries()) {
		if (block.type === "text") {
			if (block.text.trim()) slots.set(index, "text");
		} else if (block.type === "toolCall") {
			// Match only within this response. A new final slot is a pending call,
			// never the previous response's result, even for an empty wire ID.
			if (seenCalls.has(block.id)) continue;
			seenCalls.add(block.id);
			slots.set(index, calls.get(block.id) ?? registerCall(block.id));
			calls.delete(block.id);
		} else if (block.thinking.trim()) {
			// Reserve the same reasoning ordinal before searching by text. If A was
			// rewritten to B, the original B still owns its own open/closed state.
			const original = thoughts[ordinal++];
			if (original?.output === block.thinking) {
				reserved.add(original);
				slots.set(index, original);
			} else {
				pending.push({ index, output: block.thinking });
			}
		}
	}

	const remaining = thoughts.filter((thought) => !reserved.has(thought));
	for (const { index, output } of pending) {
		const match = remaining.findIndex((thought) => thought.output === output);
		if (match >= 0) slots.set(index, remaining.splice(match, 1)[0]);
	}
	for (const { index, output } of pending) {
		if (slots.has(index)) continue;
		const thought = remaining.shift() ?? {
			type: "thinking",
			key: `${state.id}:final:${index}`,
			isExpanded: false,
			output,
		};
		thought.output = output;
		slots.set(index, thought);
	}
	// Only records left over from this message's own slots are obsolete.
	// Neighbouring messages can share the group and even the same output.
	state.unmatchedTools = calls.size ? [...calls.values()] : undefined;
	return { slots, removed: new Set(remaining) };
}

/**
 * Repartition only this response's matched activities. The first run may be
 * displayed by an earlier assistant; it keeps that anchor until a real text
 * boundary. A split can reuse the old group once, never on both sides of text.
 */
export function reconcileFinalLayout(
	state: MessageState,
	groups: Map<number, TurnState>,
	toolOwners: Map<ToolKey, number>,
	createGroup: (expanded?: boolean) => TurnState,
	withdraw?: (call: ToolActivity) => boolean,
): TurnState | undefined {
	const inherited = state.inheritedGroupId === undefined ? undefined : groups.get(state.inheritedGroupId);
	const owned = state.parts.flatMap((part) => {
		const group = part.type === "group" && groups.get(part.groupId);
		return group ? [group] : [];
	});
	const sources = new Map<Activity, TurnState>();
	for (const group of inherited ? [inherited, ...owned] : owned) {
		for (const activity of group.activities) sources.set(activity, group);
	}

	const { slots, removed } = matchBlocks(state);
	for (const call of state.unmatchedTools ?? []) {
		const group = sources.get(call);
		const tool = group?.tools.get(call.key);
		if (!group || !tool || call.started || tool.hasResult || !withdraw?.(call)) continue;
		group.tools.delete(call.key);
		toolOwners.delete(call.key);
		removed.add(call);
	}
	if (withdraw) state.unmatchedTools = undefined;

	const parts: MessagePart[] = [];
	const runs = new Map<TurnState, BlockActivity[]>();
	let current = inherited;
	if (inherited) runs.set(inherited, []);
	const matched = new Set<Activity>();
	function place(activity: BlockActivity): TurnState {
		const source = sources.get(activity);
		if (!current) {
			current = source && !runs.has(source) ? source : createGroup(source?.expanded);
			runs.set(current, []);
			parts.push({ type: "group", groupId: current.id });
		}
		matched.add(activity);
		runs.get(current)!.push(activity);
		return current;
	}

	state.blocks = new Map();
	for (let index = 0; index < state.message.content.length; index++) {
		const slot = slots.get(index);
		if (!slot) continue;
		state.blocks.set(index, slot);
		if (slot === "text") {
			parts.push({ type: "text", index });
			current = undefined;
			continue;
		}
		const group = place(slot);
		const block = state.message.content[index];
		if (slot.type !== "tool" || block.type !== "toolCall") continue;
		const source = sources.get(slot);
		if (source === group) continue;
		// Move the same record (including any result) or create a new pending
		// slot. Native views follow their instance key across group boundaries.
		const tool = source?.tools.get(slot.key) ?? createToolRecord(slot.key, block);
		source?.tools.delete(slot.key);
		group.tools.set(slot.key, tool);
		toolOwners.set(slot.key, group.id);
	}

	// Only this message's own diagnostic follows the final stop reason. Errors
	// captured separately by the UI are independent activities, even if identical.
	if (state.message.stopReason === "error") {
		const output = state.message.errorMessage || "Unknown error";
		state.error ??= { type: "error", output };
		state.error.output = output;
		place(state.error);
	} else if (state.error) {
		removed.add(state.error);
		state.error = undefined;
	}

	const prelude: MessagePart[] = [];
	for (const group of new Set([...owned, ...runs.keys()])) {
		const run = runs.get(group) ?? [];
		let cursor = 0;
		const activities: Activity[] = [];
		for (const activity of group.activities) {
			// A removed slot must not consume the next surviving activity: a
			// notification between two thoughts stays ahead of the second one.
			if (removed.has(activity)) continue;
			if (!matched.has(activity)) {
				activities.push(activity);
			} else if (cursor < run.length) {
				activities.push(run[cursor++]);
			}
		}
		activities.push(...run.slice(cursor));
		group.activities = activities;
		group.sealed = true;
		if (runs.has(group)) continue;
		// If two runs merged, retire only empty local groups. Unmatched work
		// still belongs to the process, never to the trailing answer.
		if (activities.length) prelude.push({ type: "group", groupId: group.id });
		else groups.delete(group.id);
	}
	state.parts = [...prelude, ...parts];
	return current;
}
