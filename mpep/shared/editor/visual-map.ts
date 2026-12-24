// Pi 1.11 uses the same cached layout for render, navigation and mouse hit testing.
// Rows always address the displayed UTF-16 text. Only path-links projects it;
// without that layer the exact same readers operate on Pi's logical lines.
export interface EditorVisualLineMap {
	visual: string;
	toLogical: number[];
	toVisual: number[];
}

export interface VisualRow {
	logicalLine: number;
	startCol: number;
	length: number;
	text: string;
}

// A projected layout is owned by the plugin, not Pi's visualLayout cache. The
// symbol lets independently loaded extensions read it without module identity.
export const visualMaps = Symbol.for("mpep.editor.visual-layout.maps");

export interface VisualLayout {
	width: number;
	lines: readonly string[];
	rows: readonly VisualRow[];
	firstRows: readonly number[];
	[visualMaps]?: readonly (EditorVisualLineMap | undefined)[];
}

export interface VisualEditor {
	state: { lines: string[]; cursorLine: number; cursorCol: number };
	lastWidth: number;
	scrollOffset: number;
	renderedVisibleLineCount: number;
	getVisualLayout(width: number): VisualLayout;
	findCurrentVisualLine(layout: VisualLayout): number;
	findVisualLineAt(layout: VisualLayout, line: number, col: number): number;
	segment(text: string, mode: "grapheme"): Iterable<Intl.SegmentData>;
	setCursorCol(col: number): void;
	moveCursor(deltaLine: number, deltaCol: number): void;
}

// Extensions may be loaded by a still-running host with a different Pi build.
// Check the live prototype, not the package on disk. There is only one layout
// implementation: without this contract the host keeps its own editor.
export function supportsEditorLayout(prototype: object, required: readonly string[]): boolean {
	return [
		"getVisualLayout",
		"findCurrentVisualLine",
		"segment",
		"setCursorCol",
		"exitHistoryBrowsing",
		...required,
	].every((name) => typeof Reflect.get(prototype, name) === "function");
}

export function readEditorLayout(editor: object): VisualLayout {
	const host = editor as VisualEditor;
	return host.getVisualLayout(host.lastWidth);
}

export function visualCursorColumn(editor: VisualEditor, layout: VisualLayout): number {
	const { cursorLine, cursorCol } = editor.state;
	const map = layout[visualMaps]?.[cursorLine];
	return map ? map.toVisual[Math.min(cursorCol, map.toVisual.length - 1)]! : cursorCol;
}

export function logicalColumn(layout: VisualLayout, row: VisualRow, offset: number): number {
	const visualCol = row.startCol + offset;
	return layout[visualMaps]?.[row.logicalLine]?.toLogical[visualCol] ?? visualCol;
}

export function editorPadding(padding: number, width: number): number {
	return Math.min(padding, Math.max(0, Math.floor((width - 1) / 2)));
}
