import { visibleWidth } from "@earendil-works/pi-tui";
import { editorPadding, readEditorLayout, type VisualEditor, type VisualLayout } from "../shared/editor/visual-map.ts";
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

type Mouse = { x: number; y: number; button: number; release: boolean };
type Editor = VisualEditor & {
	visualLayout?: VisualLayout;
	getPaddingX(): number;
};

// These are Pi 1.11's raw screen points, before path-links expands a chip.
// The initial range is also used as the pivot on word/line drag reversals.
interface SelectionHost {
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	selectionInitialRange?: { start: SelectionPoint; end: SelectionPoint };
	selectionPressActive: boolean;
	selectionDragged: boolean;
	pressedUrl?: string;
	currentLayout?: { root: unknown; width: number };
	renderedOverlayLayouts?: readonly unknown[];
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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A screen cell is identified by its hard line, UTF-16 offset within the
// displayed line and cell within a grapheme. A marker can wrap in the middle:
// use the painted characters here, not the editor's atomic paste segments.
function project(from: Frame, to: Frame, point: SelectionPoint, end: boolean): SelectionPoint | undefined {
	const old = from.layout.rows[point.row - from.y];
	if (!old || point.row < from.top || point.row >= from.bottom) return;
	const line = old.logicalLine;
	if (from.source[line] !== to.source[line] || from.layout.lines[line] !== to.layout.lines[line]) return;

	const boundary = point.boundary ? 1 : 0;
	const cell = point.col - boundary;
	if (cell < from.left || cell >= from.right) return;
	let offset = old.startCol;
	let inset = cell - from.x;
	if (inset >= 0) {
		for (const { segment } of graphemes.segment(old.text)) {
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
		const hit = exclusive ? col - 1 : col;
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

// Native stream selections cover the whole terminal between rows. Even two
// editor endpoints can therefore include a neighboring pane in a split view.
function bodySelection(host: SelectionHost, editor: Editor, view: Frame): NativeSelection | undefined {
	if (!host.selectionDragged || host.selectionPressActive || host.getFocusedComponent?.() !== editor) return;
	// Dismissal can precede repaint. Pi still reads the composited frame
	// until both the live and last-painted overlay lists are clear.
	if (!host.currentLayout || host.hasOverlay?.() !== false || host.renderedOverlayLayouts?.length) return;
	const selection = host.getSelectionBounds?.();
	if (!selection) return;
	const inside = (point?: SelectionPoint) => {
		if (!point || point.scrollView || point.row < view.top || point.row >= view.bottom) return false;
		const col = point.col - (point.boundary ? 1 : 0);
		return col >= view.left && col < view.right;
	};
	// Check both raw points and path-snapped bounds after Pi's final mouse-up.
	if (!inside(host.selectionAnchor) || !inside(host.selectionFocus) ||
		!inside(selection.start) || !inside(selection.end)) return;
	if (selection.start.row !== selection.end.row && (view.left !== 0 || view.right !== host.currentLayout.width)) return;
	return selection;
}

/** Observe only one editor gesture on the actual fullscreen renderer. */
export function watchEditorDrag(
	reference: object,
	editor: Editor,
	box: EditorBox,
	findBox: (root: unknown) => EditorBox | undefined,
	copyText: (selection: NativeSelection) => string,
	onStop: () => void,
): (() => void) | undefined {
	const host = reference.valueOf() as SelectionHost;
	const required = [
		"applySelection", "handleSelectionMouseEvent", "getSelectionSourceLine", "updateSelectionFocus", "resetTextSelection",
	];
	if (typeof Reflect.get(editor, "layoutRows") !== "function" ||
		!required.every(key => typeof Reflect.get(host, key) === "function")) return;

	let layout = readEditorLayout(editor);
	let painted = frame(editor, layout, box);
	let pointer: Mouse | undefined;
	let moved = false;
	const releases: (() => void)[] = [];
	function stop() {
		for (const release of releases) release();
		onStop();
	}

	// Pi 1.11 calls this private entry only for copy-on-select, after it
	// checks the switch and resolves the release point. Substitute its one
	// synchronous read, not the clipboard writer or the public copy command.
	if (typeof Reflect.get(host, "copySelectionToClipboard") === "function" &&
		typeof Reflect.get(host, "getActiveSelectionText") === "function") {
		releases.push(wrapMethod<SelectionHost, [], Promise<boolean>>(host, "copySelectionToClipboard", next => {
			const selection = bodySelection(host, editor, painted);
			if (!selection || reference.valueOf() !== host) return next();
			const current = host.currentLayout && findBox(host.currentLayout.root);
			if (!current || !unchanged(painted, frame(editor, layout, current))) return next();
			const { component } = current;
			if (component !== editor && !(component.children?.length === 1 && component.children[0] === editor)) return next();

			const text = copyText(selection);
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
	releases.push(wrapMethod<SelectionHost, [Mouse], void>(host, "handleSelectionMouseEvent", (next, event) => {
		if ((event.button & 3) !== 0 && !event.release) return next(event);
		if (pointer && !event.release && !(event.button & 32)) {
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
		if (!incoming || !remap(host, painted, incoming, anchor, focus)) {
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
	return stop;
}
