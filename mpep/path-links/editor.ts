// Absolute image chips reshape only the editor's visual rows, never its logical buffer.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Editor,
	getCapabilities,
	hyperlink,
	renderFakeCursor,
	type TuiMode,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	editorPadding,
	logicalColumn,
	readEditorLayout,
	supportsEditorLayout,
	visualCursorColumn,
	visualMaps,
	type VisualEditor,
	type VisualLayout,
	type VisualRow,
} from "../shared/editor/visual-map.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { installChipSelection } from "./editor-selection.ts";
import { collapseLineVisual, encodePathHref, findCollapsibleTokens, identifyLink } from "./paths.ts";

type PathTheme = Pick<Theme, "fg">;

interface LayoutLine {
	text: string;
	hasCursor: boolean;
	cursorPos?: number;
}

interface EditorInternals extends VisualEditor {
	tui: { mode?: TuiMode };
	focused: boolean;
	paddingX: number;
	lastAction: string | null;
	preferredVisualCol: number | null;
	visualLayout?: VisualLayout;
	actionHandlers?: Map<string, () => void>;
	autocompleteState: unknown;
	exitHistoryBrowsing(): void;
	updateAutocomplete(): void;
}

interface Chip {
	start: number;
	end: number;
	href: string;
}

interface ProjectedLayout extends VisualLayout {
	chips: Chip[][];
}

interface ProjectionCache {
	source: VisualLayout;
	mode: TuiMode | undefined;
	candidates: ReturnType<typeof findCollapsibleTokens>[];
	expanded?: ReturnType<typeof findCollapsibleTokens>[number];
	layout: VisualLayout;
}

const EDITOR_MODE = "absolute-images" as const;
// A pre-existing wrapper can be the very same shared dispatcher that this
// plugin joins. Re-entering it on the projection receiver must not project twice.
const projectionReceiver = Symbol("projectionReceiver");
const patchSlot = Symbol.for("mpep.path-links.editor");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;

function projectLayout(
	editor: EditorInternals,
	source: VisualLayout,
	previous: ProjectionCache | undefined,
	getLayout: VisualEditor["getVisualLayout"],
): ProjectionCache {
	const mode = editor.tui.mode;
	const { cursorLine, cursorCol } = editor.state;
	// Pi changes the source identity on edits, resize, invalidate and changes to
	// paste ids. Cursor-only moves normally need no new scans or coordinate maps.
	const candidates = previous?.source === source ? previous.candidates : source.lines.map((line, index) => {
		if (previous?.source.lines[index] === line) return previous.candidates[index]!;
		return /[\\/]/.test(line) ? findCollapsibleTokens(line, EDITOR_MODE) : [];
	});
	const expanded = candidates[cursorLine]?.find(({ start, end }) => cursorCol >= start && cursorCol < end);
	if (previous?.source === source && previous.mode === mode && previous.expanded === expanded) return previous;

	const cache: ProjectionCache = { source, mode, candidates, expanded, layout: source };
	if (!candidates.some((tokens) => tokens.length)) return cache;
	const chips: Chip[][] = [];
	const maps = source.lines.map((line, index) => {
		const tokens = candidates[index]!.flatMap((token) => {
			if (token === expanded) return [];
			const href = encodePathHref(token.text, mode === "fullscreen" ? mode : "regular");
			return href ? [{ ...token, href }] : [];
		});
		if (!tokens.length) return undefined;
		const map = collapseLineVisual(line, undefined, EDITOR_MODE, tokens);
		chips[index] = tokens.map(({ start, end, href }) => ({
			start: map.toVisual[start]!,
			end: map.toVisual[end]!,
			href,
		}));
		return map;
	});
	if (!chips.length) return cache;

	// Run Pi's own paste-aware wrapping on a separate receiver. Neither the
	// logical input nor Pi's real visualLayout is ever swapped, even transiently.
	const lines = source.lines.map((line, index) => maps[index]?.visual ?? line);
	const view = Object.create(editor, {
		[projectionReceiver]: { value: true },
		state: { value: { ...editor.state, lines } },
		visualLayout: { value: previous?.layout ?? source, writable: true },
	});
	const layout: ProjectedLayout = { ...getLayout.call(view, source.width), [visualMaps]: maps, chips };
	cache.layout = layout;
	return cache;
}

function decorateRow(
	rendered: string,
	row: VisualRow & LayoutLine,
	chips: Chip[],
	padding: number,
	editor: EditorInternals,
	theme: PathTheme,
): string {
	const rowEnd = row.startCol + row.text.length;
	const fragments = chips.filter(({ start, end }) => start < rowEnd && end > row.startCol);
	if (!fragments.length) return rendered;

	// Pi keeps the row's exact text and injects one cursor wrapper into it. Translate raw
	// offsets around that insertion, not by searching for chip labels or stripping ANSI.
	let opening = 0;
	let closing = 0;
	const cursor = row.cursorPos ?? row.text.length;
	let cursorEnd = cursor;
	if (row.hasCursor && cursor < row.text.length) {
		const after = editor.segment(row.text.slice(cursor), "grapheme");
		const grapheme = after[Symbol.iterator]().next().value?.segment ?? "";
		const wrapper = renderFakeCursor(grapheme);
		const marker = editor.focused ? CURSOR_MARKER : "";
		const before = renderFakeCursor("").indexOf("\x07") + 1;
		opening = marker.length + before;
		closing = wrapper.length - before - grapheme.length;
		cursorEnd += grapheme.length;
		if (!rendered.startsWith(marker + wrapper, padding + cursor)) return rendered;
	}

	function renderedOffset(index: number): number {
		const cursorControls = index > cursor ? opening + (index >= cursorEnd ? closing : 0) : 0;
		return padding + index + cursorControls;
	}

	let output = "";
	let offset = 0;
	for (const chip of fragments) {
		const start = Math.max(0, chip.start - row.startCol);
		const end = Math.min(row.text.length, chip.end - row.startCol);
		const from = renderedOffset(start);
		const to = renderedOffset(end);
		const text = rendered.slice(from, to);
		const link = hyperlink(theme.fg("mdLink", `\x1b[4m${text}\x1b[24m`), chip.href);
		// A selection can start in any fragment. Give even a one-row chip
		// its own identity, independent of the URL and surrounding prose.
		output += rendered.slice(offset, from) + identifyLink(link, `chip-${row.logicalLine}-${chip.start}`);
		offset = to;
	}
	return output + rendered.slice(offset);
}

function offsetAtColumn(editor: EditorInternals, row: VisualRow, column: number, lastOnLine: boolean): number {
	let cell = 0;
	let lastOffset = 0;
	for (const { index, segment } of editor.segment(row.text, "grapheme")) {
		cell += visibleWidth(segment);
		lastOffset = index;
		if (column < cell) return index;
	}
	return lastOnLine ? row.text.length : lastOffset;
}

// Only clicks address individual filename characters. Selection and vertical
// navigation still use the full path projection, including its hidden prefix.
function clickColumn(layout: ProjectedLayout, row: VisualRow, offset: number, line: string): number {
	const visual = row.startCol + offset;
	const chip = layout.chips[row.logicalLine]?.find(({ start, end }) => start <= visual && visual < end);
	const map = layout[visualMaps]?.[row.logicalLine];
	if (!chip || !map) return logicalColumn(layout, row, offset);

	// Image labels are the filename minus square brackets. Walk back from this
	// token's end, never searching for a repeated name in the directory or line.
	// offsetAtColumn already resolved the clicked grapheme to a UTF-16 offset.
	let remaining = chip.end - visual;
	const start = map.toLogical[chip.start]!;
	for (let col = map.toLogical[chip.end]! - 1; col >= start; col--) {
		if (line[col] === "[" || line[col] === "]") continue;
		if (--remaining === 0) return col;
	}
	return start;
}

function segmentAt(editor: EditorInternals, line: string, col: number): Intl.SegmentData | undefined {
	for (const segment of editor.segment(line, "grapheme")) {
		if (segment.index > col) break;
		if (col < segment.index + segment.segment.length) return segment;
	}
	return undefined;
}

// Pi identifies app editors by their action map, even across separate module
// loads. Keep plain embedded editors on their existing non-chip behavior.
function usesScreenColumns(editor: EditorInternals, layout: VisualLayout): boolean {
	return !!layout[visualMaps] || editor.actionHandlers instanceof Map;
}

function moveVertically(
	editor: EditorInternals,
	frame: VisualLayout | ProjectedLayout,
	current: number,
	target: number,
): void {
	const source = frame.rows[current];
	if (!source || !frame.rows[target] || target === current) return;
	const sourceColumn = visibleWidth(source.text.slice(0, visualCursorColumn(editor, frame) - source.startCol));
	const preferred = editor.preferredVisualCol ?? sourceColumn;
	const down = target > current;

	while (true) {
		const row = frame.rows[target]!;
		const last = frame.rows[target + 1]?.logicalLine !== row.logicalLine;
		const offset = offsetAtColumn(editor, row, preferred, last);
		const col = logicalColumn(frame, row, offset);
		const segment = segmentAt(editor, editor.state.lines[row.logicalLine]!, col);
		let targetCol = segment?.index ?? col;
		if (down && segment && segment.index < logicalColumn(frame, row, 0)) {
			// Pi treats a paste marker as atomic even if its label spans several rows.
			const end = segment.index + segment.segment.length;
			let next = target + 1;
			while (frame.rows[next]?.logicalLine === row.logicalLine && logicalColumn(frame, frame.rows[next]!, 0) < end) next++;
			if (next < frame.rows.length) {
				target = next;
				continue;
			}
			targetCol = end;
		}

		editor.state.cursorLine = row.logicalLine;
		editor.setCursorCol(targetCol);
		const actualColumn = visibleWidth(row.text.slice(0, offset));
		const visualCol = row.startCol + offset;
		const expandsChip = "chips" in frame && frame.chips[row.logicalLine]?.some(
			({ start, end }) => visualCol >= start && visualCol < end,
		);
		if (actualColumn !== preferred || targetCol !== col || expandsChip) editor.preferredVisualCol = preferred;
		return;
	}
}

export function installEditorPathChips(theme: () => PathTheme): () => void {
	const proto = Editor.prototype;
	// Preflight every hook and helper before installing even the first layer.
	// A non-writable prototype can still fail partway through installation;
	// unwind only our own layers and leave the other path features usable.
	if (!supportsEditorLayout(proto, [
		"findVisualLineAt", "layoutRows", "moveToVisualLine", "moveCursor", "render", "handleMouse", "updateAutocomplete",
	])) return () => {};
	patches[patchSlot]?.();
	const layers: (() => void)[] = [];
	const dispose = () => {
		while (layers.length) layers.pop()!();
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	try {
		installLayers(proto, theme, layers);
		layers.push(installChipSelection());
	} catch {
		dispose();
		return () => {};
	}
	patches[patchSlot] = dispose;
	return dispose;
}

// The plain editor can be used without terminal-interaction. Pi clips the dock
// around its cursor, but its mouse dispatch still uses the unclipped box origin.
function paintedClickRow(editor: EditorInternals, event: TuiMouseEvent): number {
	interface Box {
		component: object & { children?: object[] };
		rect: { y: number };
		lineOffset?: number;
		children: Box[];
	}
	function find(box: Box): Box | undefined {
		if (box.lineOffset && (box.component === editor || box.component.children?.includes(editor))) return box;
		for (const child of box.children) {
			const hit = find(child);
			if (hit) return hit;
		}
	}
	const root = Reflect.get(editor.tui, "currentLayout")?.root;
	const box = root && find(root);
	// A subclass may already have applied this offset before calling super.
	return box?.lineOffset && event.y === event.screenY - box.rect.y ? event.y + box.lineOffset : event.y;
}

// Pi 1.11 sends release to the editor before choosing between opening
// pressedUrl and synthesizing a click. Clear only a hit on the painted chip;
// the same URL in the transcript must still open. Never capture the press:
// native drag selection depends on receiving it and clears pressedUrl itself.
function preferEditorClick(
	editor: EditorInternals,
	event: TuiMouseEvent,
	frame: { layout: ProjectedLayout; offset: number },
): void {
	const href = Reflect.get(editor.tui, "pressedUrl");
	if (!href || event.button !== "left" || event.shift || event.alt || event.ctrl) return;
	const y = paintedClickRow(editor, event);
	const x = event.x - editorPadding(editor.paddingX, event.width);
	if (y <= 0 || y > editor.renderedVisibleLineCount || x < 0) return;
	const row = frame.layout.rows[frame.offset + y - 1];
	if (!row) return;
	const chips = frame.layout.chips[row.logicalLine];
	const col = row.startCol + offsetAtColumn(editor, row, x, true);
	if (chips?.some(chip => chip.href === href && col >= chip.start && col < chip.end)) {
		Reflect.set(editor.tui, "pressedUrl", undefined);
	}
}

function installLayers(proto: object, theme: () => PathTheme, layers: (() => void)[]): void {
	const wrap: typeof wrapMethod = (target, key, around) => {
		const release = wrapMethod(target, key, around);
		layers.push(release);
		return release;
	};
	const getLayout = (proto as unknown as VisualEditor).getVisualLayout;
	const projections = new WeakMap<EditorInternals, ProjectionCache>();
	const painted = new WeakMap<EditorInternals, { layout: ProjectedLayout; offset: number }>();

	// First/last row checks, paging, render and selections all call this method.
	// Leave the logical cache to Pi; only its consumers see the projected rows.
	wrap<EditorInternals, [number], VisualLayout>(proto, "getVisualLayout", function (next, width) {
		const source = next(width);
		if (projectionReceiver in this || !getCapabilities().hyperlinks) return source;
		const cache = projectLayout(this, source, projections.get(this), getLayout);
		projections.set(this, cache);
		return cache.layout;
	});
	wrap<EditorInternals, [VisualLayout], number>(proto, "findCurrentVisualLine", function (next, view) {
		if (!view[visualMaps]) return next(view);
		return this.findVisualLineAt(view, this.state.cursorLine, visualCursorColumn(this, view));
	});
	wrap<EditorInternals, [VisualLayout, number, number, number], LayoutLine[]>(
		proto, "layoutRows", function (next, view, start, end, cursorRow) {
			const rows = next(view, start, end, cursorRow);
			const current = rows[cursorRow - start];
			if (current && view[visualMaps]) {
				const offset = visualCursorColumn(this, view) - view.rows[cursorRow]!.startCol;
				current.cursorPos = Math.max(0, Math.min(current.text.length, offset));
			}
			return rows;
		},
	);
	wrap<EditorInternals, [number], string[]>(proto, "render", function (next, width) {
		const lines = next(width);
		const view = projections.get(this)?.layout as ProjectedLayout | undefined;
		if (!view?.[visualMaps] || !getCapabilities().hyperlinks) {
			painted.delete(this);
			return lines;
		}
		painted.set(this, { layout: view, offset: this.scrollOffset });
		const padding = editorPadding(this.paddingX, width);
		const colors = theme();
		const cursorRow = this.findCurrentVisualLine(view);
		for (let i = 0; i < this.renderedVisibleLineCount; i++) {
			const index = this.scrollOffset + i;
			const row = view.rows[index]!;
			const chips = view.chips[row.logicalLine];
			if (!chips) continue;
			const hasCursor = index === cursorRow;
			const cursorPos = hasCursor ? visualCursorColumn(this, view) - row.startCol : undefined;
			lines[i + 1] = decorateRow(lines[i + 1]!, { ...row, hasCursor, cursorPos }, chips, padding, this, colors);
		}
		return lines;
	});
	wrap<EditorInternals, [TuiMouseEvent], TuiMouseEventResult | undefined>(
		proto, "handleMouse", function (next, event) {
			const previous = painted.get(this);
			if (event.type === "release" && previous) preferEditorClick(this, event, previous);
			if (event.type !== "click" || event.button !== "left") return next(event);
			if (previous) {
				const y = paintedClickRow(this, event);
				if (y !== event.y) event = { ...event, y };
			}
			if (event.y <= 0 || event.y > this.renderedVisibleLineCount) return next(event);
			const layout = readEditorLayout(this);
			if (!layout[visualMaps]) return next(event);
			const scroll = previous?.layout === layout ? previous.offset : this.scrollOffset;
			const index = scroll + event.y - 1;
			const row = layout.rows[index];
			if (!row) return { handled: true, focus: true };
			const last = layout.rows[index + 1]?.logicalLine !== row.logicalLine;
			const x = Math.max(0, event.x - editorPadding(this.paddingX, event.width));
			const line = this.state.lines[row.logicalLine]!;
			const offset = offsetAtColumn(this, row, x, last);
			const col = clickColumn(layout as ProjectedLayout, row, offset, line);
			this.state.cursorLine = row.logicalLine;
			this.setCursorCol(segmentAt(this, line, col)?.index ?? col);
			this.lastAction = null;
			this.exitHistoryBrowsing();
			if (this.autocompleteState) this.updateAutocomplete();
			return { handled: true, focus: true };
		},
	);
	// Right at the buffer end is Pi's one horizontal move that sets rather
	// than clears the preferred column. Keep it in cells, even without chips.
	wrap<EditorInternals, [number, number], void>(proto, "moveCursor", function (next, dy, dx) {
		const { lines, cursorLine, cursorCol } = this.state;
		const atEnd = dx > 0 && !dy && cursorLine === lines.length - 1 && cursorCol === lines[cursorLine]?.length;
		next(dy, dx);
		if (!atEnd) return;
		const view = getCapabilities().hyperlinks ? projections.get(this)?.layout : this.visualLayout;
		if (!view || !usesScreenColumns(this, view)) return;
		const row = view.rows[this.findCurrentVisualLine(view)];
		if (row) this.preferredVisualCol = visibleWidth(row.text);
	});
	wrap<EditorInternals, [VisualLayout, number, number], void>(
		proto, "moveToVisualLine", function (next, view, current, target) {
			// Only resolve the destination within Pi's chosen row. The last chip
			// can expand between two arrows without changing the column's unit.
			if (!usesScreenColumns(this, view)) return next(view, current, target);
			moveVertically(this, view, current, target);
		},
	);
}
