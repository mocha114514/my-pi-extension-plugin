import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { readRenderedChildLayout } from "../shared/rendered-child-layout.ts";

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
	anchorAt(row: number): ContentAnchor | undefined;
	rowOf(anchor: ContentAnchor): number | undefined;
}

export interface ReadingPosition {
	readonly document: Component;
	readonly anchor: ContentAnchor;
	readonly text: string;
	readonly followingEnd: boolean;
	readonly selectedKey?: number;
}

// Match Pi's textBefore units. This text only verifies the resolved position;
// it must never be searched for in other components or turns.
function content(line: string): string {
	return stripTerminalSequences(line).replace(/[\x00-\x20\xa0\u2500-\u259f]/g, "");
}

/** Validate the painted tree at click time, even if a pending update has replaced a child. */
export function readingLayout(frame: TranscriptFrame) {
	const layout = Reflect.get(frame.document, "childLines") as ChildLines | undefined;
	if (
		!layout || layout.width !== frame.width || layout.height !== frame.lines.length ||
		typeof layout.anchorAt !== "function" || typeof layout.rowOf !== "function"
	) return;
	const leaves = readRenderedChildLayout(frame.document, frame.width, frame.lines.length);
	if (!leaves) return;

	const capture = (top: number, followingEnd: boolean, selectedKey?: number): ReadingPosition | undefined => {
		const anchor = layout.anchorAt(top);
		if (!anchor || frame.lines[top] === undefined) return;
		return { document: frame.document, anchor, text: content(frame.lines[top]), followingEnd, selectedKey };
	};

	const resolve = (position: ReadingPosition): number | undefined => {
		if (position.document !== frame.document) return;
		const { anchor } = position;
		const row = layout.rowOf(anchor);
		if (row === undefined) return;
		// rowOf clamps a truncated leaf to its last row. Such a landing is fine
		// during resize, but cannot establish that a saved reading place survived.
		const current = layout.anchorAt(row);
		if (!current || current.component !== anchor.component) return;
		if (anchor.place.kind === "blank") {
			return current.place.kind === "blank" && current.textBefore === anchor.textBefore &&
				current.place.blankRowsAbove === anchor.place.blankRowsAbove ? row : undefined;
		}
		const offset = anchor.textBefore - current.textBefore;
		const line = content(frame.lines[row]);
		if (offset < 0 || offset >= line.length || !position.text) return;
		const leaf = leaves.find(item => item.row <= row && row < item.row + item.height);
		if (!leaf || leaf.component !== anchor.component) return;
		let text = line.slice(offset);
		for (let i = row + 1; text.length < position.text.length && i < leaf.row + leaf.height; i++) {
			text += content(frame.lines[i]);
		}
		return text.startsWith(position.text) ? row : undefined;
	};

	return { capture, resolve };
}
