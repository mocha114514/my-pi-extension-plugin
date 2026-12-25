import type { Activity, MessagePart, MessageState, ThinkingRecord, ToolActivity, ToolKey, TurnState } from "../extension-types.ts";

type BlockActivity = ThinkingRecord | ToolActivity;

/**
 * Pi replaces the message in place, so the original indices are available only
 * in the stream's slot map. Tool call IDs survive the replacement. Thinking has
 * no mandatory ID: reserve unchanged records first, then pair rewritten runs in
 * source order. A text edit must not discard a thought's manual expansion state.
 */
function matchBlocks(state: MessageState): {
	slots: MessageState["blocks"];
	removed: Set<ThinkingRecord>;
} {
	const thoughts: ThinkingRecord[] = [];
	const calls = new Map<string, ToolActivity>();
	for (const block of state.blocks.values()) {
		if (block === "text") continue;
		if (block.type === "thinking") thoughts.push(block);
		else calls.set(block.toolCallId, block);
	}

	const slots: MessageState["blocks"] = new Map();
	const reserved = new Set<ThinkingRecord>();
	const pending: { index: number; output: string }[] = [];
	let ordinal = 0;
	for (const [index, block] of state.message.content.entries()) {
		if (block.type === "text") {
			if (block.text.trim()) slots.set(index, "text");
		} else if (block.type === "toolCall") {
			// Never borrow another response's call or fabricate an execution.
			const call = calls.get(block.id);
			if (call) slots.set(index, call);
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
	const parts: MessagePart[] = [];
	const runs = new Map<TurnState, BlockActivity[]>();
	let current = inherited;
	if (inherited) runs.set(inherited, []);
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

		const source = sources.get(slot);
		if (!current) {
			current = source && !runs.has(source) ? source : createGroup(source?.expanded);
			runs.set(current, []);
			parts.push({ type: "group", groupId: current.id });
		}
		runs.get(current)!.push(slot);
		if (slot.type === "tool" && source && source !== current) {
			// A result can arrive before or after the replacement. Move the record
			// itself and retarget future updates, leaving the native view keyed by ID.
			const id = slot.key;
			const tool = source.tools.get(id);
			if (tool) {
				source.tools.delete(id);
				current.tools.set(id, tool);
				toolOwners.set(id, current.id);
			}
		}
	}

	// Only replace the matched slots. Other messages, notifications and custom
	// views can share the same group and must stay with their existing host.
	const matched = new Set<Activity>();
	for (const slot of slots.values()) if (slot !== "text") matched.add(slot);
	const prelude: MessagePart[] = [];
	for (const group of new Set([...owned, ...runs.keys()])) {
		const run = runs.get(group) ?? [];
		let cursor = 0;
		const activities: Activity[] = [];
		for (const activity of group.activities) {
			// A removed slot must not consume the next surviving activity: a
			// notification between two thoughts stays ahead of the second one.
			if (activity.type === "thinking" && removed.has(activity)) continue;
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
