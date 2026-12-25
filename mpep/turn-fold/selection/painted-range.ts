import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, type ScrollView, stripTerminalSequences } from "@earendil-works/pi-tui";
import { planSelection, readStreamSelection, type ColumnFn, type SelectionBounds } from "../../shared/selection/plan.ts";

// Pi 1.11 keeps the last vertical layout in ChildLines. Use the snapshot's
// children, NOT Container.children: a fold may already have replaced the latter
// and Ctrl+O/T can have appended a status before the next paint.
interface ChildLines {
	width: number;
	height: number;
	children: readonly Component[];
	entries: readonly (
		| { kind: "nested"; childLines: ChildLines }
		| { kind: "lines"; lines: readonly string[] }
	)[];
}

interface Box {
	component: Component;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
	children: readonly Box[];
}

export interface Scene {
	primaryScrollView?: ScrollView;
	root: Box;
}

interface Span {
	owner?: object;
	row: number;
	height: number;
}

interface Frame {
	document: Component;
	width: number;
	lines: readonly string[];
	spans: Span[];
}

// Only descend into wrappers known to preserve vertical coordinates. A tool
// renderer, for instance, owns its output; its internal boxes may add padding.
const transparent = new WeakMap<Component, Container>();
const owners = new WeakMap<Component, object>();

export function exposeRows<T extends Component>(wrapper: T, content: Container): T {
	transparent.set(wrapper, content);
	return wrapper;
}

/** Short-lived presentation components can still represent a stable activity. */
export function identifyRows<T extends Component>(component: T, owner: object): T {
	owners.set(component, owner);
	return component;
}

function scrollBox(box: Box, view: ScrollView): Box | undefined {
	if (box.scrollView === view) return box;
	for (const child of box.children) {
		const found = scrollBox(child, view);
		if (found) return found;
	}
}

function cached(component: Component): ChildLines | undefined {
	return Reflect.get(component, "childLines");
}

/** Read a full transcript, independent of scrollTop, viewport clipping and dock height. */
export function paintedChat(scene: Scene, chat: Container): Frame | undefined {
	const view = scene.primaryScrollView;
	if (!view) return;
	const box = scrollBox(scene.root, view);
	const lines = box?.scrollContentLines;
	const document = box?.children[0]?.component;
	if (!lines || !document || document !== view.children[0]) return;
	const root = cached(document);
	if (!root || root.height !== lines.length) return;
	const spans: Span[] = [];
	const width = root.width;

	function visit(layout: ChildLines, start: number, inside: boolean): boolean {
		if (layout.width !== width || layout.children.length !== layout.entries.length) return false;
		let row = start;
		for (const [index, entry] of layout.entries.entries()) {
			const child = layout.children[index];
			const height = entry.kind === "nested" ? entry.childLines.height : entry.lines.length;
			if (!height) continue;
			if (entry.kind === "nested") {
				if (!visit(entry.childLines, row, inside || child === chat)) return false;
			} else if (inside) {
				const content = child instanceof AssistantMessageComponent ? child : transparent.get(child);
				if (content) {
					const nested = cached(content);
					const saved = spans.length;
					if (!nested || nested.height !== height || !visit(nested, row, true)) {
						// The row belongs to chat, but its inner owner cannot be proven.
						spans.length = saved;
						spans.push({ row, height });
					}
				} else {
					spans.push({ owner: owners.get(child) ?? child, row, height });
				}
			}
			row += height;
		}
		return row === start + layout.height;
	}
	if (visit(root, 0, document === chat)) return { document, width, lines, spans };
}

function copyText(frame: Frame, bounds: SelectionBounds, columns: ColumnFn): string | undefined {
	// Use the same source-aware plan as the installed copy/highlight hooks.
	// Equal painted cells do not imply equal source spaces, soft wraps or links.
	const plan = planSelection(frame.lines, bounds, columns);
	return plan ? plan.lines.join("\n") : readStreamSelection(frame.lines, bounds, columns);
}

/**
 * A range must move as a whole. Matching just the endpoints could silently
 * include a newly expanded block, or skip a hidden occurrence of repeated text.
 */
export function displacement(
	before: Frame,
	after: Frame,
	bounds: SelectionBounds,
	columns: ColumnFn,
): number | undefined {
	if (before.document !== after.document || before.width !== after.width) return;
	const incoming = new Map<object, Span | undefined>();
	for (const span of after.spans) {
		if (span.owner) incoming.set(span.owner, incoming.has(span.owner) ? undefined : span);
	}
	// A component mounted twice in either frame has no unique origin.
	const seen = new Set<object>();
	for (const { owner } of before.spans) {
		if (!owner) continue;
		if (seen.has(owner)) incoming.delete(owner);
		seen.add(owner);
	}
	let delta: number | undefined;
	let cursor = bounds.start.row;
	for (const span of before.spans) {
		if (span.row > bounds.end.row) break;
		if (span.row + span.height <= bounds.start.row) continue;
		const target = span.owner && incoming.get(span.owner);
		if (!target || target.height !== span.height || span.row > cursor) return;
		delta ??= target.row - span.row;
		if (target.row - span.row !== delta) return;
		// Validate the entire leaf, not just a substring that could have slid
		// to a different occurrence inside a clipped tool result.
		for (let i = 0; i < span.height; i++) {
			const a = before.lines[span.row + i];
			const b = after.lines[target.row + i];
			if (a !== b && stripTerminalSequences(a) !== stripTerminalSequences(b)) return;
		}
		cursor = span.row + span.height;
	}
	if (delta === undefined || cursor <= bounds.end.row) return;
	const moved = {
		start: { ...bounds.start, row: bounds.start.row + delta },
		end: { ...bounds.end, row: bounds.end.row + delta },
	};
	if (copyText(before, bounds, columns) === copyText(after, moved, columns)) return delta;
}
