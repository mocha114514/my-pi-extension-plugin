// Turn a terminal stream selection into table-cell, code-frame, or rejoined-prose
// clipboard text, and into the highlight ranges that match that text.
//
// Stream selection copies the whole middle row. Inside a table that includes
// columns the pointer never touched; inside a code block it includes the border;
// inside prose it keeps the terminal's soft wraps as hard newlines. All three are
// fixed here, and only here: a drag that also covers ordinary unmarked lines keeps
// the stream for those lines, so selecting a paragraph does not suddenly drop
// table columns.

import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
	SELECTION_MARKER_PREFIX,
	parseSelectionMarkers,
	type CellBox,
	type ParsedMarkers,
} from "./markers.ts";

const EXPANDER = Symbol.for("mpep.selection-copy.expander");
const expanders = globalThis as unknown as Record<symbol, ((value: string) => string) | undefined>;

export interface SelectionPoint {
	row: number;
	col: number;
	boundary?: boolean;
	scrollView?: unknown;
}

export interface SelectionBounds {
	start: SelectionPoint;
	end: SelectionPoint;
}

export type ColumnFn = (
	line: string,
	row: number,
	selection: SelectionBounds,
) => { start: number; end: number };

export type HighlightAction =
	| { kind: "stream" }
	| { kind: "none" }
	| { kind: "span"; start: number; end: number };

export interface SelectionPlan {
	highlight: Map<number, HighlightAction>;
	lines: string[];
}

export interface HighlightState {
	highlight: Map<number, HighlightAction>;
	rowOffset: number;
	colOffset: number;
}

/** path-links installs an expander; everyone else just strips ANSI and markers. */
export function setCopiedTextExpander(expand: ((value: string) => string) | null): void {
	if (expand) expanders[EXPANDER] = expand;
	else delete expanders[EXPANDER];
}

export function expandCopiedText(value: string): string {
	return (expanders[EXPANDER] ?? stripTerminalSequences)(value);
}

interface RowRef {
	row: number;
	line: string;
	parsed: ParsedMarkers;
}

interface FramePieceCopy {
	kind: "frame";
	row: number;
	id: number;
	src: number;
	source: string | undefined;
	part: number;
	partCount: number;
	full: boolean;
	slice: string;
}

interface WrapPieceCopy {
	kind: "wrap";
	row: number;
	id: number;
	part: number;
	partCount: number;
	full: boolean;
	/** Stream selection columns, so a partial first/last row can slice the payload. */
	start: number;
	end: number;
	slice: string;
}

type CopyPiece = { kind: "line"; text: string } | FramePieceCopy | WrapPieceCopy;

function isBlankLine(line: string): boolean {
	return stripTerminalSequences(line).trim() === "";
}

function includedEdge(point: SelectionPoint): number {
	// A boundary endpoint is the column just after the last included cell.
	return point.boundary ? point.col - 1 : point.col;
}

function horizontalSpan(selection: SelectionBounds): { left: number; right: number } | undefined {
	const left = Math.min(includedEdge(selection.start), includedEdge(selection.end));
	const right = Math.max(includedEdge(selection.start), includedEdge(selection.end));
	if (right < left) return undefined;
	return { left, right };
}

function cellsTouched(cells: readonly CellBox[], left: number, right: number): number[] {
	if (cells.length === 0) return [];
	const hits: number[] = [];
	for (let index = 0; index < cells.length; index++) {
		const cell = cells[index];
		if (!cell) continue;
		if (cell.start <= right && cell.end > left) hits.push(index);
	}
	if (hits.length > 0) return hits;
	const midpoint = (left + right) / 2;
	let best = 0;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (let index = 0; index < cells.length; index++) {
		const cell = cells[index];
		if (!cell) continue;
		const center = (cell.start + cell.end - 1) / 2;
		const distance = Math.abs(center - midpoint);
		if (distance < bestDistance) {
			bestDistance = distance;
			best = index;
		}
	}
	return [best];
}

function streamCopy(line: string, row: number, selection: SelectionBounds, columns: ColumnFn): string {
	const range = columns(line, row, selection);
	const width = Math.max(0, range.end - range.start);
	return expandCopiedText(sliceByColumn(line, range.start, width, true)).trimEnd();
}

function plainCell(value: string): string {
	return expandCopiedText(value).replace(/\t/g, " ").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
}

function findMarkedAbove(
	lines: readonly string[],
	fromRow: number,
	accept: (parsed: ParsedMarkers) => boolean,
): ParsedMarkers | undefined {
	for (let row = fromRow; row >= 0; row--) {
		const line = lines[row] ?? "";
		if (!line.includes(SELECTION_MARKER_PREFIX)) {
			if (isBlankLine(line)) continue;
			return undefined;
		}
		const parsed = parseSelectionMarkers(line);
		if (accept(parsed)) return parsed;
	}
	return undefined;
}

/** One selected visual row of a table plus the native column range the pointer earned on it. */
interface SelectedTableRow {
	row: RowRef;
	native: { start: number; end: number };
}

/**
 * Whether `native` contains the whole visible content of `cell` on one visual row.
 * Cell boxes are sized from the column width, so they include trailing padding; a
 * pointer that stops on the last real character leaves that padding unselected.
 * Trimming both slices keeps a padding-only gap from defeating the full-payload copy.
 */
function cellContentCovered(
	line: string,
	native: { start: number; end: number },
	origin: number,
	cell: CellBox,
): boolean {
	const boxStart = origin + cell.start;
	const boxEnd = origin + cell.end;
	if (native.start > boxStart) return false;
	const clipEnd = Math.min(native.end, boxEnd);
	const fragment = clipEnd > boxStart ? plainCell(sliceByColumn(line, boxStart, clipEnd - boxStart, true)) : "";
	const whole = plainCell(sliceByColumn(line, boxStart, boxEnd - boxStart, true));
	return fragment === whole;
}

/** The visible characters of one cell that `native` actually covers on a visual row. */
function cellFragment(
	line: string,
	native: { start: number; end: number },
	origin: number,
	cell: CellBox,
): string {
	const start = Math.max(native.start, origin + cell.start);
	const end = Math.min(native.end, origin + cell.end);
	if (end <= start) return "";
	return plainCell(sliceByColumn(line, start, end - start, true));
}

/**
 * Completeness of one logical table row for a drag: true only when no part of the row
 * sits outside the selected visual rows. The renderer emits a logical row's visual rows
 * consecutively, so the check stays local: the entry count must match the selected span
 * (a cheap defensive contiguity guard), and neither neighbour may carry the same table id
 * and logical row. That keeps a partial drag on a very tall wrapped cell O(1) instead of
 * walking the whole cell.
 */
function logicalRowComplete(
	lines: readonly string[],
	tableId: number,
	logicalRow: number,
	firstSelected: number,
	lastSelected: number,
	entryCount: number,
): boolean {
	if (entryCount !== lastSelected - firstSelected + 1) return false;
	const sameLogicalRow = (row: number): boolean => {
		if (row < 0 || row >= lines.length) return false;
		const marker = parseSelectionMarkers(lines[row] ?? "", false).table;
		return !!marker && marker.id === tableId && marker.logicalRow === logicalRow;
	};
	return !sameLogicalRow(firstSelected - 1) && !sameLogicalRow(lastSelected + 1);
}

function planTableOccurrence(
	lines: readonly string[],
	rows: readonly RowRef[],
	tableId: number,
	selection: SelectionBounds,
	columns: ColumnFn,
	copy: boolean,
): SelectionPlan | null {
	const sample = rows.find((row) => row.parsed.table?.id === tableId && row.parsed.table.cells.length > 0);
	const table = sample?.parsed.table;
	const span = horizontalSpan(selection);
	if (!sample || !table || !span) return null;

	const cols = cellsTouched(table.cells, span.left - table.origin, span.right - table.origin);
	if (cols.length === 0) return null;
	// A single line that stays inside one cell keeps the characters the user actually dragged.
	if (selection.start.row === selection.end.row && cols.length <= 1) return null;

	const firstCol = cols[0] ?? 0;
	const lastCol = cols[cols.length - 1] ?? firstCol;

	const highlight = new Map<number, HighlightAction>();
	let hasCells = false;
	const groups: Array<{ logicalRow: number; entries: SelectedTableRow[]; covered: boolean }> = [];
	const groupByLogical = new Map<number, (typeof groups)[number]>();

	for (const row of rows) {
		const marker = row.parsed.table;
		if (!marker || marker.id !== tableId || marker.logicalRow < 0) {
			highlight.set(row.row, { kind: "none" });
			continue;
		}
		const first = marker.cells[firstCol];
		const last = marker.cells[lastCol];
		if (!first || !last) {
			highlight.set(row.row, { kind: "none" });
			continue;
		}
		// Highlight and copy both stop where the pointer stopped: the native per-row
		// range is clipped to the first..last selected cell.
		const native = columns(row.line, row.row, selection);
		const blockStart = marker.origin + first.start;
		const blockEnd = marker.origin + last.end;
		const clipStart = Math.max(native.start, blockStart);
		const clipEnd = Math.min(native.end, blockEnd);
		highlight.set(row.row, clipEnd > clipStart ? { kind: "span", start: clipStart, end: clipEnd } : { kind: "none" });

		hasCells = true;
		if (!copy) continue;
		let covered = true;
		for (const index of cols) {
			const cell = marker.cells[index];
			if (!cell || !cellContentCovered(row.line, native, marker.origin, cell)) covered = false;
		}

		let group = groupByLogical.get(marker.logicalRow);
		if (!group) {
			group = { logicalRow: marker.logicalRow, entries: [], covered: true };
			groupByLogical.set(marker.logicalRow, group);
			groups.push(group);
		}
		group.entries.push({ row, native });
		group.covered = group.covered && covered;
	}

	// Rules alone stay a stream selection in both paths. A drag needs only
	// the clipped geometry, not a search back to the top of a large table.
	if (!hasCells) return null;
	if (!copy) return { highlight, lines: [] };
	const payload = findMarkedAbove(
		lines,
		sample.row,
		(parsed) => parsed.table?.id === tableId && parsed.tableRows !== undefined,
	)?.tableRows;
	const copied: string[] = [];
	for (const group of groups) {
		// A logical row is complete only when every one of its visual rows is inside the
		// drag. logicalRowComplete only inspects the neighbouring rows, so a partially
		// covered wrapped cell cannot borrow text from rows outside the pointer.
		const firstRow = group.entries[0]?.row.row ?? 0;
		const lastRow = group.entries[group.entries.length - 1]?.row.row ?? firstRow;
		const complete =
			group.covered && logicalRowComplete(lines, tableId, group.logicalRow, firstRow, lastRow, group.entries.length);
		const source = payload?.[group.logicalRow];
		// The logical payload holds the original cell text (real spacing, unwrapped
		// content). It may only stand in once every visual row and every selected cell
		// is covered, so it can never smuggle in text the pointer did not cross.
		if (complete && source) {
			copied.push(cols.map((index) => plainCell(source[index] ?? "")).join("\t"));
			continue;
		}
		// Otherwise copy exactly the visible cells the pointer covered. Partial wrap
		// rows stay separate: no dedupe, and no text from rows outside the drag.
		for (const entry of group.entries) {
			const marker = entry.row.parsed.table;
			const fields = cols.map((index) => {
				const cell = marker?.cells[index];
				return marker && cell ? cellFragment(entry.row.line, entry.native, marker.origin, cell) : "";
			});
			copied.push(fields.join("\t"));
		}
	}

	return { highlight, lines: copied };
}

function planTable(
	lines: readonly string[],
	rows: readonly RowRef[],
	selection: SelectionBounds,
	columns: ColumnFn,
	copy: boolean,
): SelectionPlan | null {
	let tableId: number | undefined;
	const occurrences: RowRef[][] = [[]];
	let current = occurrences[0]!;
	for (const row of rows) {
		const table = row.parsed.table;
		// Consecutive breaks can leave only padding in a marked visual row.
		// It still counts toward logical row coverage, even without a bubble border.
		if (!table) {
			if (isBlankLine(row.line)) continue;
			return null;
		}
		if (tableId !== undefined && tableId !== table.id) return null;
		tableId = table.id;
		// Pi can reuse an identical table's cached lines, including its ID. The
		// logical payload occurs on its top rule only, so it starts a new occurrence.
		if (row.parsed.tableStart && current.length > 0) {
			current = [];
			occurrences.push(current);
		}
		current.push(row);
	}
	if (tableId === undefined) return null;
	if (occurrences.length === 1) return planTableOccurrence(lines, current, tableId, selection, columns, copy);

	const plan: SelectionPlan = { highlight: new Map(), lines: [] };
	let claimed = false;
	for (const occurrence of occurrences) {
		const table = planTableOccurrence(lines, occurrence, tableId, selection, columns, copy);
		if (!table) {
			for (const row of occurrence) plan.highlight.set(row.row, { kind: "none" });
			continue;
		}
		claimed = true;
		for (const [row, action] of table.highlight) plan.highlight.set(row, action);
		plan.lines.push(...table.lines);
	}
	return claimed ? plan : null;
}

/** Stream copy used when no table or code frame claims the selection. */
export function readStreamSelection(
	lines: readonly string[],
	selection: SelectionBounds,
	columns: ColumnFn,
): string | undefined {
	if (selection.end.row < selection.start.row) return undefined;
	const slices: string[] = [];
	let hasLinks = false;
	for (let row = selection.start.row; row <= selection.end.row; row++) {
		const line = lines[row] ?? "";
		const range = columns(line, row, selection);
		const slice = sliceByColumn(line, range.start, Math.max(0, range.end - range.start), true);
		slices.push(slice);
		if (slice.includes("\x1b]8;")) hasLinks = true;
	}
	// With no prose markers Pi's printed target can start on the next row.
	// Let the link expander see both, but explicitly close each row's OSC 8:
	// sliceByColumn can stop just before its closing sequence.
	const selected = hasLinks && expanders[EXPANDER] && slices.length > 1
		? expandCopiedText(slices.join("\x1b]8;;\x07\n")).split("\n")
		: slices.map(expandCopiedText);
	const text = selected.map((line) => line.trimEnd()).join("\n");
	return text.length === 0 ? undefined : text;
}

function frameInner(parsed: ParsedMarkers): { start: number; end: number } | undefined {
	const frame = parsed.frame;
	if (!frame || frame.role !== "body" || frame.frameWidth <= 0) return undefined;
	const start = frame.origin + frame.left;
	const end = frame.origin + frame.frameWidth - frame.right;
	if (end <= start) return undefined;
	return { start, end };
}

/** The wrap text, excluding enclosing frame chrome and renderer padding. */
function visibleWrapPart(line: string, parsed: ParsedMarkers): string {
	const origin = parsed.wrap?.origin ?? 0;
	const end = frameInner(parsed)?.end ?? visibleWidth(line);
	return stripTerminalSequences(sliceByColumn(line, origin, Math.max(0, end - origin), true)).trimEnd();
}

/** Indent, list marker, or quote border that renderers place before the wrap marker. */
function wrapPrefix(line: string, parsed: ParsedMarkers, selectionStart = 0): string {
	const start = Math.max(frameInner(parsed)?.start ?? 0, selectionStart);
	const width = (parsed.wrap?.origin ?? start) - start;
	return width > 0 ? stripTerminalSequences(sliceByColumn(line, start, width, true)) : "";
}

/** Locate the last source cell without counting the frame's right padding. */
function codeTailEnd(line: string, inner: { start: number; end: number }, source: string): number | undefined {
	// Pi can drop spaces at soft breaks, so match the final fragment from the right.
	// Ignore whitespace only for matching; measure the original suffix, spaces included.
	const body = sliceByColumn(line, inner.start, inner.end - inner.start, true);
	const text = stripTerminalSequences(body).trimEnd();
	const content = source.trimEnd();
	if (!text || !content.endsWith(text)) return undefined;
	return inner.start + visibleWidth(source.slice(content.length - text.length));
}

/**
 * Only a selection starting inside a frame needs to look above the drag.
 * Stay within its contiguous body. A top without a payload is still a boundary.
 */
function frameSourceAbove(lines: readonly string[], row: number, id: number): string[] | undefined {
	for (let index = row - 1; index >= 0; index--) {
		const { frame, frameSource } = parseSelectionMarkers(lines[index] ?? "");
		if (frame?.id !== id || frame.role === "bottom") return;
		if (frame.role === "top" || frameSource) return frameSource;
	}
}

function planBlocks(
	lines: readonly string[],
	rows: readonly RowRef[],
	selection: SelectionBounds,
	columns: ColumnFn,
	copy: boolean,
): SelectionPlan | null {
	if (selection.end.row <= selection.start.row) return null;
	if (!rows.some((row) => row.parsed.frame || row.parsed.wrap)) return null;

	const highlight = new Map<number, HighlightAction>();
	const pieces: CopyPiece[] = [];
	let frameId: number | undefined;
	let sourceLines: string[] | undefined;

	for (const row of rows) {
		const frame = row.parsed.frame;
		// Track the current occurrence, not all rows that ever used this ID.
		// Nested frames own their own source; the enclosing bubble has none.
		if (copy && (frame?.role !== "body" || frame.id !== frameId || row.parsed.frameSource)) {
			frameId = frame?.id;
			sourceLines = row.parsed.frameSource;
			if (row === rows[0] && frame?.role === "body" && !row.parsed.wrap && !sourceLines) {
				sourceLines = frameSourceAbove(lines, row.row, frame.id);
			}
		}
		const inner = frameInner(row.parsed);
		if (frame && !inner) {
			highlight.set(row.row, { kind: "none" });
			continue;
		}
		if (frame && inner) {
			const stream = columns(row.line, row.row, selection);
			const start = Math.max(stream.start, inner.start);
			const end = Math.min(stream.end, inner.end);
			if (end <= start) {
				highlight.set(row.row, { kind: "none" });
				continue;
			}
			highlight.set(row.row, { kind: "span", start, end });
			if (!copy) continue;
			// Prose inside a bubble or other frame still rejoins, but the slice stays
			// inside the border. The frame marker is the line prefix, so the wrap
			// payload must not pick the bars back up.
			const wrap = row.parsed.wrap;
			if (wrap) {
				pieces.push({
					kind: "wrap",
					row: row.row,
					id: wrap.id,
					part: wrap.part,
					partCount: wrap.partCount,
					full: start <= wrap.origin && end >= wrap.origin + visibleWidth(visibleWrapPart(row.line, row.parsed)),
					start,
					end,
					slice: expandCopiedText(sliceByColumn(row.line, start, end - start, true)).trimEnd(),
				});
				continue;
			}
			const source = sourceLines?.[frame.src];
			const tailEnd = source !== undefined && frame.partCount > 1 && frame.part === frame.partCount - 1
				? codeTailEnd(row.line, inner, source)
				: undefined;
			const contentEnd = Math.min(inner.end, tailEnd ?? inner.end);
			const width = Math.max(0, Math.min(end, contentEnd) - start);
			const slice = expandCopiedText(sliceByColumn(row.line, start, width, true));
			pieces.push({
				kind: "frame",
				row: row.row,
				id: frame.id,
				src: frame.src,
				source,
				part: frame.part,
				partCount: frame.partCount,
				full: start === inner.start && end >= contentEnd,
				slice: tailEnd === undefined ? slice.trimEnd() : slice,
			});
			continue;
		}
		// Unframed prose keeps Pi's stream highlight unchanged.
		if (!copy) continue;
		const wrap = row.parsed.wrap;
		if (!wrap) {
			pieces.push({ kind: "line", text: streamCopy(row.line, row.row, selection, columns) });
			continue;
		}
		// Wrap rows keep the stream highlight; only the clipboard text changes.
		const stream = columns(row.line, row.row, selection);
		pieces.push({
			kind: "wrap",
			row: row.row,
			id: wrap.id,
			part: wrap.part,
			partCount: wrap.partCount,
			full: stream.start <= wrap.origin && stream.end >= wrap.origin + visibleWidth(visibleWrapPart(row.line, row.parsed)),
			start: stream.start,
			end: stream.end,
			slice: streamCopy(row.line, row.row, selection, columns),
		});
	}

	return { highlight, lines: copy ? collapsePieces(lines, pieces) : [] };
}

/**
 * A one-row drag normally stays a stream slice, which is what a partial code
 * line needs. Frame chrome is the exception: a drag that runs into the border
 * still copies only the inside. A drag already inside the frame returns null.
 */
function planSingleFrameRow(
	rows: readonly RowRef[],
	selection: SelectionBounds,
	columns: ColumnFn,
	copy: boolean,
): SelectionPlan | null {
	if (selection.start.row !== selection.end.row) return null;
	const { row, line, parsed } = rows[0]!;
	const inner = frameInner(parsed);
	if (!parsed.frame || !inner) return null;
	const stream = columns(line, row, selection);
	if (stream.start >= inner.start && stream.end <= inner.end) return null;
	const start = Math.max(stream.start, inner.start);
	const end = Math.min(stream.end, inner.end);
	const highlight = new Map<number, HighlightAction>();
	if (end <= start) {
		highlight.set(row, { kind: "none" });
		return { highlight, lines: [] };
	}
	highlight.set(row, { kind: "span", start, end });
	if (!copy) return { highlight, lines: [] };
	const wrap = parsed.wrap;
	const coversInside = stream.start <= inner.start && stream.end >= inner.end;
	if (wrap && coversInside && wrap.part === 0 && wrap.partCount === 1 && parsed.wrapText !== undefined) {
		return { highlight, lines: [expandCopiedText(wrapPrefix(line, parsed) + parsed.wrapText).replace(/\r$/, "")] };
	}
	return {
		highlight,
		lines: [expandCopiedText(sliceByColumn(line, start, end - start, true)).trimEnd()],
	};
}

function groupIsComplete(group: readonly FramePieceCopy[]): boolean {
	const first = group[0];
	if (!first || group.length !== first.partCount) return false;
	return group.every(
		(piece, index) => piece.full && piece.part === index && piece.src === first.src && piece.id === first.id,
	);
}

/**
 * Rejoin a partially covered wrap group into one logical line.
 *
 * The complete-group check above is all-or-nothing: a drag that starts or ends
 * inside a soft-wrapped paragraph fails it, and every visual row would copy as
 * a hard line. Here the covered rows are joined through the wrap payload
 * instead: middle rows are whole by construction, and only the first/last
 * covered rows are sliced, at the exact stream columns of the drag.
 *
 * Returns undefined when the payload cannot be matched safely; the caller then
 * keeps the per-row slices. Match without ANSI, then translate the matched range
 * back to terminal cells before slicing, so OSC 8 targets survive the rejoin.
 */
function rejoinWrapGroup(
	lines: readonly string[],
	group: readonly WrapPieceCopy[],
	ansiText: string,
): string | undefined {
	if (group.length < 2) return undefined;
	const text = stripTerminalSequences(ansiText);
	const first = group[0];
	const last = group[group.length - 1];
	if (!first || !last) return undefined;
	// The group must be a contiguous run of wrap parts of one logical line.
	for (let index = 0; index < group.length; index++) {
		if (group[index]?.part !== first.part + index) return undefined;
	}
	// Middle rows must be fully covered; anything else is not a stream drag.
	for (let index = 1; index < group.length - 1; index++) {
		if (!group[index]?.full) return undefined;
	}

	// Start at the actual leader, not the first matching substring. Identical
	// visual rows can have different break spaces or different OSC 8 targets.
	// A clipped/missing predecessor makes the mapping unsafe: keep the slices.
	const leader = first.row - first.part;
	if (leader < 0 || first.part < 0 || last.part >= first.partCount) return undefined;
	let pointer = 0;
	let payloadStart = 0;
	let payloadEnd = 0;
	for (let row = leader; row <= last.row; row++) {
		const line = lines[row] ?? "";
		const parsed = parseSelectionMarkers(line, false);
		const wrap = parsed.wrap;
		if (!wrap || wrap.id !== first.id || wrap.part !== row - leader || wrap.partCount !== first.partCount) {
			return undefined;
		}
		const partText = visibleWrapPart(line, parsed);
		if (!partText) return undefined;
		// Pi can drop spaces at a soft break, but it cannot skip a word.
		if (row !== leader && !text.startsWith(partText, pointer)) {
			while (text[pointer] === " ") pointer++;
		}
		if (!text.startsWith(partText, pointer)) return undefined;
		if (row === first.row) {
			payloadStart = pointer + (first.full ? 0 : charOffset(partText, first.start - wrap.origin));
		}
		if (row === last.row) {
			payloadEnd = pointer + (last.full ? partText.length : charOffset(partText, last.end - wrap.origin));
		}
		pointer += partText.length;
	}

	// Character offset covering `column` visible cells of a part (wide-char safe).
	function charOffset(partText: string, column: number): number {
		if (column <= 0) return 0;
		return sliceByColumn(partText, 0, column, true).length;
	}

	if (payloadEnd < payloadStart) return undefined;

	const startCell = visibleWidth(text.slice(0, payloadStart));
	const endCell = visibleWidth(text.slice(0, payloadEnd));
	const result = sliceByColumn(ansiText, startCell, Math.max(0, endCell - startCell), true);
	const head = lines[first.row] ?? "";
	const prefix = payloadStart === 0 ? wrapPrefix(head, parseSelectionMarkers(head, false), first.start) : "";
	return expandCopiedText(prefix + result).replace(/\r$/, "");
}

function collapsePieces(lines: readonly string[], pieces: readonly CopyPiece[]): string[] {
	// Bind the source to this occurrence. Pi may reuse marked rows in later
	// blocks, so a matching ID alone is not a position in the document.
	const wrapTextFor = (piece: WrapPieceCopy): string | undefined => {
		if (piece.part < 0 || piece.part >= piece.partCount) return undefined;
		const leader = parseSelectionMarkers(lines[piece.row - piece.part] ?? "");
		const marker = leader.wrap;
		if (marker?.id !== piece.id || marker.part !== 0 || marker.partCount !== piece.partCount) return undefined;
		return leader.wrapText;
	};

	const collapsed: string[] = [];
	let index = 0;
	while (index < pieces.length) {
		const piece = pieces[index];
		if (!piece || piece.kind === "line") {
			collapsed.push(piece?.kind === "line" ? piece.text : "");
			index += 1;
			continue;
		}
		if (piece.kind === "wrap") {
			const group: WrapPieceCopy[] = [piece];
			index += 1;
			while (index < pieces.length) {
				const next = pieces[index];
				const previous = group[group.length - 1]!;
				if (
					!next || next.kind !== "wrap" || next.id !== piece.id ||
					next.part !== previous.part + 1 || next.row !== previous.row + 1
				) break;
				group.push(next);
				index += 1;
			}
			const text = wrapTextFor(piece);
			const complete =
				text !== undefined &&
				group.length === piece.partCount &&
				group.every((part, partIndex) => part.full && part.part === partIndex);
			if (complete) {
				// Keep the selected part of the first row's indent or bullet, not the
				// enclosing bubble's border or any continuation-line indentation.
				const head = lines[piece.row] ?? "";
				const prefix = wrapPrefix(head, parseSelectionMarkers(head, false), piece.start);
				collapsed.push(expandCopiedText(prefix + text).replace(/\r$/, ""));
				continue;
			}
			if (text !== undefined) {
				const rejoined = rejoinWrapGroup(lines, group, text);
				if (rejoined !== undefined) {
					collapsed.push(rejoined);
					continue;
				}
			}
			for (const part of group) collapsed.push(part.slice);
			continue;
		}
		const group: FramePieceCopy[] = [piece];
		index += 1;
		while (index < pieces.length) {
			const next = pieces[index];
			// Borders are omitted from pieces, so verify adjacency in the original rows.
			const previous = group[group.length - 1]!;
			if (
				!next || next.kind !== "frame" || next.id !== piece.id || next.src !== piece.src ||
				next.row !== previous.row + 1 || next.part !== previous.part + 1
			) break;
			group.push(next);
			index += 1;
		}
		if (piece.source !== undefined && groupIsComplete(group)) {
			collapsed.push(expandCopiedText(piece.source).replace(/\r$/, ""));
			continue;
		}
		for (const part of group) collapsed.push(part.slice);
	}
	return collapsed;
}

/** Share all hit testing and fallback decisions between drag and copy. */
function buildPlan(
	lines: readonly string[],
	selection: SelectionBounds,
	columns: ColumnFn,
	copy: boolean,
): SelectionPlan | null {
	if (selection.end.row < selection.start.row) return null;
	const rows: RowRef[] = [];
	let sawMarker = false;
	for (let row = selection.start.row; row <= selection.end.row; row++) {
		const line = lines[row] ?? "";
		if (line.includes(SELECTION_MARKER_PREFIX)) sawMarker = true;
		rows.push({ row, line, parsed: parseSelectionMarkers(line, copy) });
	}
	if (!sawMarker) return null;
	return (
		planTable(lines, rows, selection, columns, copy) ??
		planBlocks(lines, rows, selection, columns, copy) ??
		planSingleFrameRow(rows, selection, columns, copy)
	);
}

/** Return null when Pi should keep normal stream selection. */
export function planSelection(
	lines: readonly string[],
	selection: SelectionBounds,
	columns: ColumnFn,
): SelectionPlan | null {
	return buildPlan(lines, selection, columns, true);
}

export function planSelectionHighlight(
	lines: readonly string[],
	selection: SelectionBounds,
	columns: ColumnFn,
): Map<number, HighlightAction> | undefined {
	return buildPlan(lines, selection, columns, false)?.highlight;
}

export function resolveHighlightColumns(
	state: HighlightState,
	screenRow: number,
	minColumn: number,
	maxColumn: number,
	fallback: () => { start: number; end: number },
): { start: number; end: number } {
	const action = state.highlight.get(screenRow - state.rowOffset);
	if (!action || action.kind === "stream") return fallback();
	if (action.kind === "none") return { start: minColumn, end: minColumn };
	const start = Math.max(minColumn, action.start + state.colOffset);
	const end = Math.min(maxColumn, action.end + state.colOffset);
	return { start, end: Math.max(start, end) };
}
