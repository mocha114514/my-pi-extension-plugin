import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, Container } from "@earendil-works/pi-tui";
import { readRenderedChildLayout, type RenderedLeaf } from "../shared/rendered-child-layout.ts";

export interface TranscriptFrame {
	readonly document: Component;
	readonly width: number;
	readonly lines: readonly string[];
}

// Pi 1.11's ScrollView uses these ChildLines operations on resize. They are not
// exported by pi-tui's entry point. Never re-render a component to obtain them.
interface ContentAnchor {
	readonly component: Component;
	readonly path: readonly number[];
	readonly textBefore: number;
	readonly place: { kind: "text" } | { kind: "blank"; blankRowsAbove: number };
}

interface ChildLines {
	readonly width: number;
	readonly height: number;
	readonly joined?: readonly string[];
	readonly children: readonly Component[];
	readonly entries: readonly (
		| { kind: "lines"; lines: readonly string[] }
		| { kind: "nested"; childLines: ChildLines }
	)[];
	anchorAt(row: number): ContentAnchor | undefined;
	rowOf(anchor: ContentAnchor): number | undefined;
}

export interface ReadingPosition {
	readonly document: Component;
	readonly anchor: ContentAnchor;
	readonly part?: {
		readonly slot: Component;
		readonly children?: readonly Component[];
		readonly anchor: ContentAnchor;
	};
	readonly text: string;
	readonly followingEnd: boolean;
	readonly selectedKey?: number;
}

// Match Pi's textBefore units. This text only verifies the resolved position;
// it must never be searched for in other components or turns.
function content(line: string): string {
	return stripTerminalSequences(line).replace(/[\x00-\x20\xa0\u2500-\u259f]/g, "");
}

function leafAt(leaves: readonly RenderedLeaf[], row: number) {
	return leaves.find(item => item.row <= row && row < item.row + item.height);
}

function paintedLines(layout: ChildLines, path: readonly number[]) {
	for (const index of path) {
		const entry = layout.entries[index];
		if (!entry || entry.kind === "lines") return entry?.lines;
		layout = entry.childLines;
	}
}

// Pi treats the assistant as a single leaf, but its render only adds OSC zones
// around a vertical container. Require the exact output used by this transcript:
// a separate measurement of the same message is not evidence of its painted rows.
function assistantBody(root: ChildLines, anchor: ContentAnchor, leaf?: RenderedLeaf) {
	const message = anchor.component;
	if (!(message instanceof AssistantMessageComponent) || leaf?.component !== message) return;
	const outer = Reflect.get(message, "childLines") as ChildLines | undefined;
	const body = message.children[0];
	if (!outer?.joined || outer.width !== root.width || outer.height !== leaf.height ||
		message.children.length !== 1 || outer.children[0] !== body ||
		!(body instanceof Container) || body.render !== Container.prototype.render) return;
	const lines = paintedLines(root, anchor.path);
	if (!lines) return;
	if (lines !== outer.joined) {
		const zones = Reflect.get(message, "zoneLines");
		if (zones?.source !== outer.joined || zones.lines !== lines) return;
	}
	const entry = outer.entries[0];
	if (entry?.kind !== "nested" || entry.childLines !== Reflect.get(body, "childLines")) return;
	const leaves = readRenderedChildLayout(body, root.width, leaf.height);
	if (leaves) return { layout: entry.childLines, leaves, start: leaf.row };
}

/** Validate the painted tree at click time, even if a pending update has replaced a child. */
export function readingLayout(frame: TranscriptFrame) {
	const layout = Reflect.get(frame.document, "childLines") as ChildLines | undefined;
	if (
		!layout || layout.joined !== frame.lines || layout.width !== frame.width || layout.height !== frame.lines.length ||
		typeof layout.anchorAt !== "function" || typeof layout.rowOf !== "function"
	) return;
	const leaves = readRenderedChildLayout(frame.document, frame.width, frame.lines.length);
	if (!leaves) return;

	const capture = (top: number, followingEnd: boolean, selectedKey?: number): ReadingPosition | undefined => {
		const anchor = layout.anchorAt(top);
		if (!anchor || frame.lines[top] === undefined) return;
		let part: ReadingPosition["part"];
		if (anchor.component instanceof AssistantMessageComponent) {
			const body = assistantBody(layout, anchor, leafAt(leaves, top));
			if (!body) return;
			const inner = body.layout.anchorAt(top - body.start);
			if (!inner) return;
			const slots = body.layout.children;
			const slot = slots[inner.path[0]];
			if (!slot || slots.indexOf(slot) !== slots.lastIndexOf(slot)) return;
			// A fold moves the intact slice. Pi can reuse its Markdown on a rewrite,
			// but Container.clear() replaces the slice's child list. Keep only its
			// identity, not a copy of the answer or its painted rows.
			const children = inner.path.length > 1 && slot instanceof Container ? slot.children : undefined;
			part = { slot, children, anchor: inner };
		}
		return { document: frame.document, anchor, part, text: content(frame.lines[top]), followingEnd, selectedKey };
	};

	const resolve = (position: ReadingPosition): number | undefined => {
		if (position.document !== frame.document) return;
		let { anchor } = position;
		let scope = { layout, leaves, start: 0 };
		if (position.part) {
			// Use the outer path only to locate the original assistant. Its old
			// text offset could now land on identical prose in the process above.
			const outer = layout.rowOf(anchor);
			if (outer === undefined) return;
			const body = assistantBody(layout, anchor, leafAt(leaves, outer));
			if (!body) return;
			const { slot, children, anchor: inner } = position.part;
			if (children && (!(slot instanceof Container) || slot.children !== children)) return;
			const slots = body.layout.children;
			const index = slots.indexOf(slot);
			if (index < 0 || index !== slots.lastIndexOf(slot)) return;
			scope = body;
			// Only the slot's position among its siblings can change. Pi still
			// checks the path within it and the exact leaf component at that path.
			anchor = { ...inner, path: [index, ...inner.path.slice(1)] };
		}
		const { layout: tree, leaves: bounds, start } = scope;
		const row = tree.rowOf(anchor);
		if (row === undefined) return;
		// rowOf clamps a truncated leaf to its last row. Such a landing is fine
		// during resize, but cannot establish that a saved reading place survived.
		const current = tree.anchorAt(row);
		if (!current || current.component !== anchor.component) return;
		if (anchor.place.kind === "blank") {
			return current.place.kind === "blank" && current.textBefore === anchor.textBefore &&
				current.place.blankRowsAbove === anchor.place.blankRowsAbove ? start + row : undefined;
		}
		const offset = anchor.textBefore - current.textBefore;
		const line = content(frame.lines[start + row]);
		if (offset < 0 || offset >= line.length || !position.text) return;
		const leaf = leafAt(bounds, row);
		if (!leaf || leaf.component !== anchor.component) return;
		let text = line.slice(offset);
		for (let i = row + 1; text.length < position.text.length && i < leaf.row + leaf.height; i++) {
			text += content(frame.lines[start + i]);
		}
		return text.startsWith(position.text) ? start + row : undefined;
	};

	return { capture, resolve };
}
