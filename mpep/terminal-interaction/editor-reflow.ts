import { visibleWidth } from "@earendil-works/pi-tui";
import {
	editorPadding,
	readEditorLayout,
	visualMaps,
	type VisualEditor,
	type VisualLayout,
	type VisualRow,
} from "../shared/editor/visual-map.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";

type Rect = { x: number; y: number; width: number; height: number };
export interface EditorBox {
	component: object & { children?: readonly object[] };
	rect: Rect;
	clip: Rect;
	lineOffset?: number;
}

export interface SelectionPoint {
	row: number;
	col: number;
	boundary?: boolean;
	scrollView?: object;
}

export type NativeSelection = { start: SelectionPoint; end: SelectionPoint };

// During reflow Pi still exposes the previous frame. Validate against the
// same layout and box that supplied the prospective screen coordinates.
export interface VisibleRows {
	box: EditorBox;
	layout: VisualLayout;
	first: VisualRow;
	last: VisualRow;
}

type Mouse = { x: number; y: number; button: number; release: boolean };
type Editor = VisualEditor & {
	visualLayout?: VisualLayout;
	getPaddingX(): number;
};

interface OverlayEntry {
	options?: { nonCapturing?: boolean };
}

interface PaintedOverlay {
	entry: OverlayEntry;
	row: number;
	col: number;
	width: number;
	height: number;
}

// These are Pi 1.11's raw screen points, before path-links expands a chip.
// The initial range is also used as the pivot on word/line drag reversals.
interface SelectionHost {
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	selectionInitialRange?: { start: SelectionPoint; end: SelectionPoint };
	selectionPressActive: boolean;
	selectionDragged: boolean;
	pressedUrl?: string;
	currentLayout?: { root: unknown; width: number; lines: readonly string[] };
	overlayStack?: readonly OverlayEntry[];
	renderedOverlayLayouts?: readonly PaintedOverlay[];
	isOverlayVisible?(entry: OverlayEntry): boolean;
	getSelectionColumns?(line: string, row: number, selection: NativeSelection): { start: number; end: number };
	getFocusedComponent?(): object | null;
	hasOverlay?(): boolean;
	getSelectionBounds?(): NativeSelection | undefined;
	resetTextSelection(): void;
}

function frame(editor: Editor, layout: VisualLayout, box: EditorBox) {
	const { rect, clip, lineOffset = 0 } = box;
	const body = rect.y + 1 - lineOffset;
	return {
		layout,
		// Pi caches a copy of the unprojected lines. Equal labels need not
		// represent equal paths, even when they occupy identical cells.
		source: editor.visualLayout?.lines ?? layout.lines,
		x: rect.x + editorPadding(editor.getPaddingX(), rect.width),
		y: body - editor.scrollOffset,
		left: clip.x,
		right: clip.x + clip.width,
		top: Math.max(body, clip.y),
		bottom: Math.min(body + editor.renderedVisibleLineCount, clip.y + clip.height),
	};
}

type Frame = ReturnType<typeof frame>;

function unchanged(a: Frame, b: Frame): boolean {
	return a.layout === b.layout && a.x === b.x && a.y === b.y && a.left === b.left && a.right === b.right &&
		a.top === b.top && a.bottom === b.bottom;
}

// An exclusive end normally belongs to the preceding cell. An empty
// hard line has no such cell: its start is also its only valid endpoint.
function hitColumn(view: Frame, row: VisualRow, col: number, exclusive?: boolean): number {
	if (!row.length && col === view.x) return col;
	return exclusive ? col - 1 : col;
}

// Screen cells belong to the painted glyphs, not Pi's merged paste segments.
export const screenGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A screen cell is identified by its hard line, UTF-16 offset within the
// displayed line and cell within a grapheme. A marker can wrap in the middle:
// use the painted characters here, not the editor's atomic paste segments.
function project(from: Frame, to: Frame, point: SelectionPoint, end: boolean): SelectionPoint | undefined {
	const old = from.layout.rows[point.row - from.y];
	if (!old || point.row < from.top || point.row >= from.bottom) return;
	const line = old.logicalLine;
	if (from.source[line] !== to.source[line] || from.layout.lines[line] !== to.layout.lines[line]) return;

	const cell = hitColumn(from, old, point.col, point.boundary);
	const boundary = point.col - cell;
	if (cell < from.left || cell >= from.right) return;
	let offset = old.startCol;
	let inset = cell - from.x;
	if (inset >= 0) {
		for (const { segment } of screenGraphemes.segment(old.text)) {
			const width = visibleWidth(segment);
			if (inset < width) break;
			inset -= width;
			offset += segment.length;
		}
	}
	// A drag in padding denotes the adjacent text boundary, not a character
	// at the same distance beyond a newly wrapped row.
	const gap = inset < 0 || offset === old.startCol + old.length;
	for (let row = to.top; row < to.bottom; row++) {
		const part = to.layout.rows[row - to.y];
		if (!part || part.logicalLine !== line) continue;
		const local = offset - part.startCol;
		if (local < 0 || local > part.length) continue;
		if (local === part.length) {
			// At a soft break, a start belongs to the following row.
			if (!gap || (!end && to.layout.rows[row - to.y + 1]?.logicalLine === line)) continue;
		}
		const col = to.x + visibleWidth(part.text.slice(0, local)) + (gap ? 0 : inset + boundary);
		// A padding endpoint can land between two real characters after a
		// join. An exclusive end keeps a one-cell selection representable.
		const exclusive = gap ? end : point.boundary;
		const hit = hitColumn(to, part, col, exclusive);
		if (hit < to.left || hit >= to.right) return;
		return { row, col, boundary: exclusive };
	}
}

function direction(a: SelectionPoint, b: SelectionPoint): number {
	return Math.sign(b.row - a.row || b.col - a.col);
}

function remap(host: SelectionHost, from: Frame, to: Frame, anchor: SelectionPoint, focus: SelectionPoint): boolean {
	const order = direction(anchor, focus);
	const points = new Map<SelectionPoint, boolean>([[anchor, order < 0], [focus, order > 0]]);
	const initial = host.selectionInitialRange;
	if (initial && host.selectionPressActive) {
		points.set(initial.start, false);
		points.set(initial.end, true);
	}
	const moved = new Map<SelectionPoint, SelectionPoint>();
	for (const [point, end] of points) {
		const next = project(from, to, point, end);
		if (!next) return false;
		moved.set(point, next);
	}
	// Two distinct padding cells can collapse to one boundary. They must
	// never turn into a reversed selection of the neighboring characters.
	if (direction(moved.get(anchor)!, moved.get(focus)!) !== order) return false;

	// Commit together. Keeping identity lets an in-flight cut/paste distinguish
	// a pure reflow from a fresh selection, even over repeated identical text.
	for (const [point, next] of moved) Object.assign(point, next);
	return true;
}

function inside(view: Frame, point?: SelectionPoint): point is SelectionPoint {
	if (!point || point.scrollView || point.row < view.top || point.row >= view.bottom) return false;
	const row = view.layout.rows[point.row - view.y];
	if (!row) return false;
	const col = hitColumn(view, row, point.col, point.boundary);
	return col >= view.left && col < view.right;
}

// Native stream selections cover the whole terminal between rows. Even two
// editor endpoints can therefore include a neighboring pane in a split view.
function ownsRows(host: SelectionHost, view: Frame, a: number, b: number): boolean {
	return a === b || (view.left === 0 && view.right === host.currentLayout?.width);
}

function bodySelection(host: SelectionHost, view: Frame): NativeSelection | undefined {
	if (host.selectionPressActive) return;
	const selection = host.getSelectionBounds?.();
	if (!selection) return;
	// Check both raw points and path-snapped bounds after Pi's final mouse-up.
	if (!inside(view, host.selectionAnchor) || !inside(view, host.selectionFocus) ||
		!inside(view, selection.start) || !inside(view, selection.end)) return;
	if (!ownsRows(host, view, selection.start.row, selection.end.row)) return;
	return selection;
}

type BufferPoint = { line: number; col: number };

// Project only the edges that snapped outwards. At a soft wrap the exclusive
// end belongs to the previous row, the start to the next. Never clamp a hidden
// edge onto visible text: the entire expansion must belong to this frame.
function markerEdge(view: Frame, point: BufferPoint, end: boolean): SelectionPoint | undefined {
	const offset = view.layout[visualMaps]?.[point.line]?.toVisual[point.col] ?? point.col;
	for (let row = view.top; row < view.bottom; row++) {
		const part = view.layout.rows[row - view.y];
		if (!part || part.logicalLine !== point.line) continue;
		const local = offset - part.startCol;
		if (end ? local <= 0 || local > part.length : local < 0 || local >= part.length) continue;
		const col = view.x + visibleWidth(part.text.slice(0, local));
		return { row, col, boundary: end };
	}
}

// Ctrl+A highlights only draft text. A native drag, however, can extend into
// padding occupied by a notice. Use Pi's pre-overlay frame for wide glyphs and
// include even the blank cells that a short line omits from its string.
function selectedCells(host: SelectionHost, target: NativeSelection | Frame, row: number) {
	if ("layout" in target) {
		const part = target.layout.rows[row - target.y];
		if (!part) return;
		return { start: target.x, end: target.x + visibleWidth(part.text) };
	}
	const scene = host.currentLayout;
	const line = scene?.lines?.[row];
	if (!scene || typeof line !== "string" || typeof host.getSelectionColumns !== "function") return;
	const padding = Math.max(0, scene.width - visibleWidth(line));
	return host.getSelectionColumns(line + " ".repeat(padding), row, target);
}

// Pi can mount a popup before its first paint, or dismiss it before the next
// frame. Require geometry for every visible owner and still check the old paint.
// Only verified selection kills and atomic paste expansions use this exception.
function unobscured(host: SelectionHost, target: NativeSelection | Frame): boolean {
	const painted = host.renderedOverlayLayouts;
	if (!painted || !host.overlayStack || typeof host.isOverlayVisible !== "function") return false;
	for (const entry of host.overlayStack) {
		if (host.isOverlayVisible(entry) && !painted.some(layer => layer.entry === entry)) return false;
	}
	const top = "layout" in target ? target.top : target.start.row;
	const bottom = "layout" in target ? target.bottom : target.end.row + 1;
	if (!Number.isSafeInteger(top) || !Number.isSafeInteger(bottom) || top >= bottom) return false;
	for (const { row, col, width, height, entry } of painted) {
		if (entry?.options?.nonCapturing !== true || ![row, col, width, height].every(Number.isSafeInteger) ||
			row < 0 || col < 0 || width <= 0 || height < 0) return false;
		for (let y = Math.max(top, row); y < Math.min(bottom, row + height); y++) {
			const span = selectedCells(host, target, y);
			if (!span || (span.start < span.end && span.start < col + width && span.end > col)) return false;
		}
	}
	return true;
}

function isEditorLeaf(box: EditorBox, editor: Editor): boolean {
	const { component } = box;
	return component === editor || (component.children?.length === 1 && component.children[0] === editor);
}

export function canKillSelectAll(reference: object, editor: Editor, box?: EditorBox): boolean {
	const host = reference.valueOf() as SelectionHost;
	if (host.getFocusedComponent?.() !== editor) return false;
	// Ctrl+A is logical and can precede the editor's first paint.
	if (host.hasOverlay?.() === false && !host.renderedOverlayLayouts?.length) return true;
	if (!box || !host.currentLayout || !isEditorLeaf(box, editor)) return false;
	return unobscured(host, frame(editor, readEditorLayout(editor), box));
}

// With any overlay mounted Pi may use screen coordinates even for a drag
// wholly in chat. Keep Pi's native action only for an unambiguous chat hit.
export function isTranscriptSelection(reference: object, selection: NativeSelection, box?: EditorBox): boolean {
	const host = reference.valueOf() as SelectionHost;
	const { start, end } = selection;
	if (!box || start.scrollView || end.scrollView) return false;
	const { clip } = box;
	const right = clip.x + clip.width;
	return start.row >= clip.y && end.row < clip.y + clip.height &&
		start.col >= clip.x && start.col < right && end.col >= clip.x && end.col < right + (end.boundary ? 1 : 0) &&
		(start.row === end.row || (clip.x === 0 && right === host.currentLayout?.width)) && unobscured(host, selection);
}

// A clipped edge is not necessarily a border: a short dock can hide either
// rule, and completion rows can follow the bottom one. Use the painted layout,
// never the glyphs (which may include a status label or scroll indicator).
function borderFocus(host: SelectionHost, editor: Editor, view: Frame, box: EditorBox, y: number): SelectionPoint | undefined {
	const { rect, clip, lineOffset = 0 } = box;
	if (y < clip.y || y >= clip.y + clip.height) return;
	const top = rect.y - lineOffset;
	const upper = y === top;
	if (!upper && y !== top + editor.renderedVisibleLineCount + 1) return;

	const anchor = host.selectionAnchor;
	const row = upper ? view.top : view.bottom - 1;
	if (!inside(view, anchor) || !ownsRows(host, view, anchor.row, row)) return;
	const part = view.layout.rows[row - view.y];
	if (!part || view.x < view.left || view.x >= view.right) return;
	if (!upper) {
		// The exclusive end preserves typed spaces but excludes display padding.
		const col = view.x + visibleWidth(part.text);
		if (col > view.right) return;
		if (anchor.row === row && anchor.col >= col) return { ...anchor };
		return { row, col, boundary: true };
	}

	if (anchor.row !== row || anchor.col > view.x) return { row, col: view.x };
	// Pi treats identical cells as no selection. When dragging up from the
	// very first glyph, use its exclusive end to keep the inclusive anchor.
	if (anchor.col === view.x) {
		const segments = editor.segment(part.text, "grapheme");
		const first = segments[Symbol.iterator]().next().value?.segment ?? "";
		const col = view.x + visibleWidth(first);
		if (col <= view.right) return { row, col, boundary: true };
	}
	return { ...anchor };
}

/** Observe only one editor gesture on the actual fullscreen renderer. */
export function watchEditorDrag(
	reference: object,
	editor: Editor,
	box: EditorBox,
	findBox: (root: unknown) => EditorBox | undefined,
	fitsVisibleRows: (selection: NativeSelection, rows: VisibleRows) => boolean,
	copyText: (selection: NativeSelection, markerOnly: boolean) => string | undefined,
	onStop: () => void,
): {
	stop(): void;
	ownsSelection(action: "kill" | "toggle"): boolean;
	ownsRange(layout: VisualLayout, start?: BufferPoint, end?: BufferPoint): boolean;
} | undefined {
	const host = reference.valueOf() as SelectionHost;
	const required = [
		"applySelection", "handleSelectionMouseEvent", "getSelectionSourceLine", "updateSelectionFocus", "resetTextSelection",
	];
	if (typeof Reflect.get(editor, "layoutRows") !== "function" ||
		!required.every(key => typeof Reflect.get(host, key) === "function")) return;

	let layout = readEditorLayout(editor);
	let painted = frame(editor, layout, box);
	// Pi creates the anchor after the editor receives the press. Character drags
	// keep that object through reflow; word/line drags can reverse their anchor
	// but keep the same initial range. A later gesture must not inherit either.
	let origin: SelectionPoint | NativeSelection | undefined;
	function currentSelection(): NativeSelection | undefined {
		if (!origin || origin !== (host.selectionInitialRange ?? host.selectionAnchor)) return;
		return bodySelection(host, painted);
	}

	let pointer: Mouse | undefined;
	let moved = false;
	let onBorder = false;
	const releases: (() => void)[] = [];
	function stop() {
		for (const release of releases) release();
		onStop();
	}

	function ownedBox(bounds?: NativeSelection): EditorBox | undefined {
		if (reference.valueOf() !== host || host.getFocusedComponent?.() !== editor || !host.currentLayout) return;
		if (host.hasOverlay?.() !== false || host.renderedOverlayLayouts?.length) {
			if (!bounds || !unobscured(host, bounds)) return;
		}
		const current = findBox(host.currentLayout.root);
		if (!current || !unchanged(painted, frame(editor, layout, current))) return;
		if (isEditorLeaf(current, editor)) return current;
	}

	function fitsBorder(view: Frame, current: EditorBox, anchor: SelectionPoint, focus: SelectionPoint): boolean {
		const { layout } = view;
		const first = layout.rows[view.top - view.y];
		const last = layout.rows[view.bottom - 1 - view.y];
		if (!first || !last) return false;
		// Only a soft cut can hide part of an atomic item. Ordinary drags
		// need neither a second buffer lookup nor an extra text conversion.
		if (!first.startCol && last.startCol + last.length === layout.lines[last.logicalLine]?.length) return true;
		const bounds = direction(anchor, focus) < 0 ? { start: focus, end: anchor } : { start: anchor, end: focus };
		return fitsVisibleRows(bounds, { box: current, layout, first, last });
	}

	// Pi 1.11 calls this private entry only for copy-on-select, after it
	// checks the switch and resolves the release point. Substitute its one
	// synchronous read, not the clipboard writer or the public copy command.
	if (typeof Reflect.get(host, "copySelectionToClipboard") === "function" &&
		typeof Reflect.get(host, "getActiveSelectionText") === "function") {
		releases.push(wrapMethod<SelectionHost, [], Promise<boolean>>(host, "copySelectionToClipboard", next => {
			const selection = currentSelection();
			// A panel beside the draft is not part of the drag. Keep Pi's screen
			// copy if the panel actually covers it, including selected padding.
			if (!selection || !ownedBox(selection)) return next();
			const text = copyText(selection, !host.selectionDragged);
			if (text === undefined) return next();
			const restore = wrapMethod(host, "getActiveSelectionText", () => {
				restore(); // Never expose this drag's text to reentrant or later reads.
				return text;
			});
			try {
				return next();
			} finally {
				restore();
			}
		}));
	}

	// Borrow the exact projected layout Pi already computed. Asking Pi for
	// getVisualLayout again on every redraw would compare every buffer line.
	releases.push(wrapMethod<Editor, [VisualLayout, ...number[]], unknown>(editor, "layoutRows", (next, view, ...args) => {
		layout = view;
		return next(view, ...args);
	}));
	// Pi samples the focus on both motion and mouse-up. Change only that
	// point, not the event routed to controls or the anchor used on reversal.
	releases.push(wrapMethod<SelectionHost, [SelectionPoint], void>(host, "updateSelectionFocus", (next, point) => {
		onBorder = false;
		if (!host.selectionDragged || host.selectionInitialRange || point.scrollView ||
			pointer?.x !== point.col || pointer.y !== point.row ||
			point.col < painted.left || point.col >= painted.right ||
			(point.row !== painted.top - 1 && point.row !== painted.bottom)) return next(point);
		const current = ownedBox();
		const anchor = host.selectionAnchor;
		if (!current || !anchor) return next(point);
		const edge = borderFocus(host, editor, painted, current, point.row);
		if (!edge) return next(point);
		// Collapse an unsafe projection without losing the anchor: the pointer
		// can still return to the body before release.
		onBorder = true;
		next(fitsBorder(painted, current, anchor, edge) ? edge : { ...anchor });
	}));
	releases.push(wrapMethod<SelectionHost, [Mouse], void>(host, "handleSelectionMouseEvent", (next, event) => {
		if ((event.button & 3) !== 0 && !event.release) return next(event);
		const press = !event.release && !(event.button & 32);
		if (pointer && press) {
			stop(); // A new press outside this editor, possibly in the transcript.
			return next(event);
		}
		// Pi samples the pointer again on release. A stationary mouse still
		// reports the pre-resize cells; only real motion should extend the drag.
		if (moved && pointer?.x === event.x && pointer.y === event.y && host.selectionFocus) {
			if (!event.release) return;
			if (host.selectionDragged || host.selectionInitialRange) {
				const restore = wrapMethod(host, "updateSelectionFocus", () => {});
				try {
					return next(event);
				} finally {
					restore();
				}
			}
			host.pressedUrl = undefined;
			event = { ...event, x: host.selectionFocus.col, y: host.selectionFocus.row };
		}
		pointer = event;
		moved = false;
		next(event);
		if (!host.selectionAnchor || host.selectionAnchor.scrollView) stop();
		else if (press) origin = host.selectionInitialRange ?? host.selectionAnchor;
	}));
	releases.push(wrapMethod<SelectionHost, [string[], { root: unknown }], string[]>(host, "applySelection", (next, screen, scene) => {
		const { selectionAnchor: anchor, selectionFocus: focus } = host;
		if (!anchor || !focus || anchor.scrollView || focus.scrollView) {
			stop();
			return next(screen, scene);
		}
		const current = findBox(scene.root);
		const incoming = current && frame(editor, layout, current);
		if (incoming && unchanged(painted, incoming)) return next(screen, scene);
		if (!current || !incoming || !remap(host, painted, incoming, anchor, focus) ||
			(onBorder && !fitsBorder(incoming, current, anchor, focus))) {
			stop();
			host.resetTextSelection();
			return next(screen, scene);
		}
		painted = incoming;
		moved = host.selectionPressActive;

		// Pi commits previousScreen *after* highlighting. Chip snapping must
		// consult the new rows for this paint, never the old occupants.
		const restore = wrapMethod<SelectionHost, [SelectionPoint], string>(host, "getSelectionSourceLine",
			(read, point) => point.scrollView ? read(point) : screen[point.row] ?? "");
		try {
			return next(screen, scene);
		} finally {
			restore();
		}
	}));
	return {
		stop,
		ownsRange: (current, from, to) => {
			if (current !== painted.layout) return false;
			const selection = currentSelection();
			if (!selection) return false;
			const start = from ? markerEdge(painted, from, false) : selection.start;
			const end = to ? markerEdge(painted, to, true) : selection.end;
			if (!inside(painted, start) || !inside(painted, end) || !ownsRows(host, painted, start.row, end.row)) return false;
			return !!ownedBox({ start, end });
		},
		ownsSelection: action => {
			const selection = currentSelection();
			return !!selection && !!ownedBox(action === "kill" ? selection : undefined);
		},
	};
}
