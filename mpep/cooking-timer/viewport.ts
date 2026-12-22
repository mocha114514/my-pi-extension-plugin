import {
	AssistantMessageComponent,
	type SessionEntry,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import type { Component, ScrollView, TUI } from "@earendil-works/pi-tui";
import { readTranscriptLayout, type RenderedLeaf } from "../shared/rendered-child-layout.ts";
import { type AssistantMessage, type CookedTurn, timingForTurn, nearestTurn, type TurnAnchor, userText } from "./history.ts";

interface Rect { x: number; y: number; width: number; height: number }
interface LayoutBox {
	component: Component;
	rect: Rect;
	clip: Rect;
	children: LayoutBox[];
	scrollContentLines?: readonly string[];
}

// Match messages only once for a given branch and painted document. Scroll-only
// frames change the focus row, not the relationship between messages and turns.
const indices = new WeakMap<readonly CookedTurn[], {
	entries: readonly SessionEntry[];
	leaves: readonly RenderedLeaf[];
	anchors: TurnAnchor[];
}>();

export function selectViewportTurn(
	reference: TUI,
	entries: readonly SessionEntry[],
	turns: readonly CookedTurn[],
): CookedTurn | undefined {
	const tui = reference.valueOf() as TUI & {
		currentLayout?: { root: LayoutBox; primaryScrollView?: ScrollView };
	};
	// Regular terminals own their scrollback, so only the latest duration is known.
	if (tui.mode !== "fullscreen") return turns.findLast((turn) => timingForTurn(turn) !== undefined);
	const layout = tui.currentLayout;
	const scroll = layout?.primaryScrollView;
	if (!layout || !scroll) return undefined;
	const find = (box: LayoutBox): LayoutBox | undefined => {
		if (box.component === scroll) return box;
		for (const child of box.children) {
			const found = find(child);
			if (found) return found;
		}
		return undefined;
	};
	const box = find(layout.root);
	if (!box || box.clip.height <= 0) return undefined;
	const lines = box.scrollContentLines;
	const document = scroll.children[0];
	if (!document || !Array.isArray(lines)) return undefined;
	// At the end, even a short or unfinished last round owns the label.
	if (scroll.scrollTop >= Math.max(0, lines.length - scroll.viewportHeight)) return turns.at(-1);

	const leaves = readTranscriptLayout(document, scroll.getContentWidth(box.rect.width), lines);
	if (!leaves) return undefined;
	let index = indices.get(turns);
	if (index?.entries !== entries || index.leaves !== leaves) {
		index = { entries, leaves, anchors: indexTurns(leaves, entries, turns) };
		indices.set(turns, index);
	}
	const center = scroll.scrollTop + box.clip.y - box.rect.y + (box.clip.height - 1) / 2;
	return nearestTurn(index.anchors, center);
}

function indexTurns(
	leaves: readonly RenderedLeaf[],
	entries: readonly SessionEntry[],
	turns: readonly CookedTurn[],
): TurnAnchor[] {
	const records = entries.filter((entry) => entry.type === "message");
	const positions = new Map(records.map((entry, index) => [entry.message, index]));
	const users = new Map(turns.flatMap((turn) => turn.start.type === "message" ? [[turn.start.message, turn] as const] : []));
	const assistants = new Map(turns.filter((turn) => turn.assistant).map((turn) => [turn.assistant!.message, turn]));
	const anchors: TurnAnchor[] = [];
	let before = records.length;
	// Match backwards, constrained by actual assistant object identities. This keeps
	// repeated user prompts aligned after compaction, forks and partial transcript rebuilds.
	for (let index = leaves.length - 1; index >= 0; index--) {
		const { component, row, height } = leaves[index]!;
		let turn: CookedTurn | undefined;
		const top = row + Math.min(1, height - 1);
		let bottom = row + height - 1;
		if (component instanceof AssistantMessageComponent) {
			const message = Reflect.get(component, "lastMessage") as AssistantMessage | undefined;
			if (!message) continue;
			const position = positions.get(message);
			if (position === undefined || position >= before) continue;
			before = position;
			const candidate = assistants.get(message);
			if (timingForTurn(candidate) !== undefined) turn = candidate;
		} else if (component instanceof UserMessageComponent) {
			const text = Reflect.get(component, "text");
			if (typeof text !== "string") return [];
			// Exclude the user message's bottom padding, but keep short anchors nonempty.
			bottom = Math.max(top, bottom - 1);
			for (let position = before - 1; position >= 0; position--) {
				const message = records[position].message;
				if (message.role !== "user" || userText(message) !== text) continue;
				before = position;
				turn = users.get(message);
				break;
			}
		}
		if (turn) anchors.push({ turn, top, bottom });
	}
	return anchors.reverse();
}
