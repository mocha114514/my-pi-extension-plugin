import type { Component, Container } from "@earendil-works/pi-tui";
import type { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import type { Activity, MessagePart, MessageState, ToolView, TurnState } from "../extension-types.ts";
import { layoutOf } from "./frame.ts";

/** Record the renderer's decisions at the point where ownership is known.
 * The reader must not reverse-engineer a tool, header or thought from text. */
export interface AssistantBinding {
	component: AssistantMessageComponent;
	state: MessageState;
	content: Container;
	parts: Map<MessagePart, Component>;
	header?: Component;
	separator?: Component;
	body?: Container;
	wrapper?: Component;
	diagnostics: Component[];
	current(): boolean;
	text(index: number, width: number): readonly string[];
}

export const assistants = new WeakMap<Component, AssistantBinding>();
export const sources = new WeakMap<MessageState, AssistantBinding>();
export const nativeTools = new WeakMap<ToolView, ToolExecutionComponent>();
export const cards = new WeakMap<Component, Component>();
export const notices = new WeakMap<Component, (width: number) => readonly string[]>();

interface GroupPaint {
	group: TurnState;
	expanded: boolean;
	lines: readonly string[];
	summary: readonly string[];
	items: Map<Activity, readonly string[]>;
	offsets: Map<Activity, number>;
}

export const paintedGroups = new WeakMap<Component, GroupPaint>();

// A folded third-party card has no independent renderer. Its last authorized
// paint is usable only for the same view, layout, width and rebuilt content.
interface Snapshot {
	lines: readonly string[];
	width: number;
	current(): boolean;
}

const snapshots = new WeakMap<Component, Snapshot>();

export function rememberPaint(view: Component, owner: Component, width: number, lines: readonly string[]): void {
	if (!lines.length) {
		snapshots.delete(view);
		return;
	}
	const children = Reflect.get(owner, "children") as Component[] | undefined;
	const previous = children?.slice();
	const layout = layoutOf(owner);
	const custom = Reflect.get(owner, "customComponent");
	const result = Reflect.get(owner, "result");
	const expanded = Reflect.get(owner, "expanded");
	const current = () => layoutOf(owner) === layout && Reflect.get(owner, "customComponent") === custom &&
		Reflect.get(owner, "result") === result && Reflect.get(owner, "expanded") === expanded &&
		Reflect.get(owner, "children") === children && (!previous || children?.length === previous.length &&
			previous.every((child, index) => children[index] === child));
	snapshots.set(view, { width, lines, current });
}

export function lastPaint(view: Component, width: number): readonly string[] | undefined {
	const snapshot = snapshots.get(view);
	if (snapshot && snapshot.width === width && snapshot.current()) return snapshot.lines;
}

export function forgetPaint(view: Component): void {
	snapshots.delete(view);
}

/** Use the native vertical cache after the normal paint. No measurement render. */
export function recordGroup(
	component: Container,
	group: TurnState,
	items: Map<Component, Activity>,
	width: number,
	lines: readonly string[],
): void {
	const layout = layoutOf(component);
	const first = layout?.entries[0];
	if (!layout || first?.kind !== "lines") return;
	const rows = new Map<Activity, readonly string[]>();
	const offsets = new Map<Activity, number>();
	let row = 0;
	for (const [index, child] of layout.children.entries()) {
		const item = items.get(child);
		const entry = layout.entries[index];
		const start = row;
		row += entry.kind === "nested" ? entry.childLines.height : entry.lines.length;
		if (!item || entry.kind !== "lines") continue;
		offsets.set(item, start);
		rows.set(item, entry.lines);
		const source = cards.get(child) ?? nativeTools.get(child as ToolView);
		if (source) rememberPaint(child, source, width, entry.lines);
	}
	paintedGroups.set(component, { group, expanded: group.expanded, lines, summary: first.lines, items: rows, offsets });
}
