// Pi 1.11 records a screen selection whenever any overlay is visible. Borrow
// the document only for a native character drag inside one painted bubble.
import { visibleWidth, type ScrollView } from "@earendil-works/pi-tui";
import { wrapMethod } from "../method-wrappers.ts";
import { parseSelectionMarkers } from "./markers.ts";
import { planSelection, type ColumnFn, type SelectionBounds, type SelectionPoint } from "./plan.ts";

type Rect = { x: number; y: number; width: number; height: number };
export interface LayoutNode {
	component: object;
	children: LayoutNode[];
	rect: Rect;
	clip: Rect;
	lines?: readonly string[];
	lineOffset?: number;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
}

export function findScrollBox(box: LayoutNode, scrollView: unknown): LayoutNode | undefined {
	if (box.scrollView === scrollView) return box;
	for (const child of box.children ?? []) {
		const found = findScrollBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

type Mouse = { x: number; y: number; button: number; release: boolean };
type Overlay = { options?: { nonCapturing?: boolean }; hidden?: boolean };
interface Host {
	terminal: { columns: number; rows: number };
	currentLayout?: { root: LayoutNode; primaryScrollView?: ScrollView; width: number; height: number };
	previousScreen: string[];
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	selectionGranularity: string;
	selectionPressActive: boolean;
	selectionDragged: boolean;
	activeSearch?: object;
	overlayStack: Overlay[];
	renderedOverlayLayouts: { entry: Overlay; col: number; row: number; width: number; height: number }[];
	scrollToEndIndicatorRect?: { row: number; column: number; width: number };
	flashes: { render(width: number): string[] };
	isOverlayFocused(): boolean;
}

interface Paint {
	layout: Host["currentLayout"];
	overlays: Host["renderedOverlayLayouts"];
	indicator: Host["scrollToEndIndicatorRect"];
	flashLeft: number[];
	scrollbar: boolean;
}

function documentAt(host: Host, paint?: Paint) {
	const layout = host.currentLayout;
	const view = layout?.primaryScrollView;
	if (!paint || !layout || layout !== paint.layout || !view?.primary || host.activeSearch ||
		layout.width !== host.terminal.columns || layout.height !== host.terminal.rows ||
		!paint.overlays?.length || paint.overlays !== host.renderedOverlayLayouts || host.isOverlayFocused?.() !== false ||
		paint.overlays.length !== host.overlayStack.length || paint.overlays.some(({ entry, row, height }) =>
			!entry.options?.nonCapturing || entry.hidden || !host.overlayStack.includes(entry) || row + height > layout.height)) return;

	const box = findScrollBox(layout.root, view);
	const child = box?.children[0];
	const lines = box?.scrollContentLines;
	if (!box || !child || !lines || child.lines !== lines || child.component !== view.children[0] ||
		child.children.length || child.lineOffset !== 0 || child.rect.height !== lines.length ||
		box.rect.y - child.rect.y !== view.scrollTop || box.rect.height !== view.viewportHeight ||
		child.clip.width !== child.rect.width || child.rect.x !== box.rect.x) return;

	// Even a temporary relocation invalidates the original projection. Compare
	// only small geometry records, not mutable components or transcript text.
	const geometry = JSON.stringify([
		layout.width, layout.height, box.rect, box.clip, child.rect, child.clip,
		paint.indicator, paint.scrollbar,
		paint.overlays.map(({ row, col, width, height }) => [row, col, width, height]),
	]);
	return { view, lines, document: child.component, geometry, rect: child.rect, clip: child.clip, paint };
}

type Document = NonNullable<ReturnType<typeof documentAt>>;
interface Drag {
	origin: Document;
	id: number;
	press: Mouse;
	pointer: Mouse;
	focus?: SelectionPoint;
	flashLeft: number[];
	rows: readonly string[];
}

function covered(doc: Document, row: number, start: number, end: number): boolean {
	const { overlays, indicator, flashLeft, scrollbar } = doc.paint;
	if (end > (flashLeft[row] ?? Infinity)) return true;
	if (scrollbar && end > doc.rect.x + doc.rect.width - 1) return true;
	if (indicator?.row === row && indicator.column < end && start < indicator.column + indicator.width) return true;
	return overlays.some(o => row >= o.row && row < o.row + o.height && o.col < end && start < o.col + o.width);
}

function body(doc: Document, row: number, col?: number) {
	const { clip, rect } = doc;
	if (row < clip.y || row >= clip.y + clip.height) return;
	if (col !== undefined && (col < clip.x || col >= clip.x + clip.width || covered(doc, row, col, col + 1))) return;
	const line = doc.lines[row - rect.y];
	if (!line || line.includes("\x1b_G") || line.includes("\x1b]1337;File=")) return;
	const { frame, table, wrap } = parseSelectionMarkers(line, false);
	if (table || frame?.role !== "body" || frame.partCount !== 1 || visibleWidth(line) !== rect.width) return;
	const left = rect.x + frame.origin + frame.left;
	const right = rect.x + frame.origin + frame.frameWidth - frame.right;
	if (left < clip.x || right > clip.x + clip.width || right <= left) return;
	if (col !== undefined && (col < left || col >= right)) return;
	return { id: frame.id, prose: !!wrap };
}

export function watchChatDrag(proto: object) {
	const paints = new WeakMap<string[], Paint>();
	const drags = new WeakMap<SelectionPoint, Drag>();
	const current = (host: Host) => documentAt(host, paints.get(host.previousScreen));
	const matches = (doc: Document | undefined, { origin }: Drag): doc is Document => !!doc &&
		doc.view === origin.view && doc.document === origin.document && doc.lines === origin.lines && doc.geometry === origin.geometry;

	// Capture Flash output in the actual paint, not by rendering a live timer
	// stack again at copy time. No document walk on idle frames.
	const render = wrapMethod<Host, [], void>(proto, "doRender", function (next) {
		const anchor = this.selectionAnchor;
		const drag = anchor && drags.get(anchor);
		if (!this.overlayStack?.length || typeof this.flashes?.render !== "function") {
			if (drag) drags.delete(anchor!);
			return next();
		}
		let flashLeft: number[] | undefined;
		const restore = wrapMethod<object, [number], string[]>(this.flashes, "render", (draw, width) => {
			const lines = draw(width);
			flashLeft = lines.slice(-this.terminal.rows).map(line => width - visibleWidth(line));
			return lines;
		});
		try { next(); } finally { restore(); }
		if (flashLeft) paints.set(this.previousScreen, {
			layout: this.currentLayout, overlays: this.renderedOverlayLayouts,
			indicator: this.scrollToEndIndicatorRect, flashLeft,
			scrollbar: this.currentLayout?.primaryScrollView?.isScrollbarVisible ?? false,
		});
		if (drag && anchor) {
			if (!matches(current(this), drag)) drags.delete(anchor);
			// Flashes are right-aligned. Keep the union of their actual footprints
			// so expiry cannot reveal text under an earlier part of the gesture.
			flashLeft?.forEach((left, row) => {
				drag.flashLeft[row] = Math.min(left, drag.flashLeft[row] ?? Infinity);
			});
		}
	});

	const mouse = wrapMethod<Host, [Mouse], void>(proto, "handleMouseEvent", function (next, event) {
		const press = !event.release && !(event.button & 32) && (event.button & 3) === 0;
		const old = this.selectionAnchor;
		const drag = old && this.selectionPressActive && drags.get(old);
		const doc = press || drag ? current(this) : undefined;
		if (drag && old) {
			if (press || !matches(doc, drag) || body(doc, event.y, event.x)?.id !== drag.id) drags.delete(old);
			else {
				// Pi may read the new focus synchronously inside mouse-up.
				drag.pointer = event;
				drag.focus = undefined;
			}
		}
		next(event);
		if (drag && old) {
			if (event.release && !this.selectionDragged) drags.delete(old);
			else drag.focus = this.selectionFocus;
		}
		const anchor = this.selectionAnchor;
		if (!press || !doc || !anchor || anchor === old || anchor !== this.selectionFocus || anchor.scrollView ||
			!this.selectionPressActive || this.selectionGranularity !== "character" ||
			anchor.row !== event.y || anchor.col !== event.x) return;
		const id = body(doc, event.y, event.x)?.id;
		if (id === undefined) return;
		const top = doc.clip.y - doc.rect.y;
		drags.set(anchor, {
			origin: doc, id, press: event, pointer: event,
			flashLeft: [...doc.paint.flashLeft],
			rows: doc.lines.slice(top, top + doc.clip.height),
		});
	});

	function plan(owner: object, selection: SelectionBounds, columns: ColumnFn) {
		const host = owner as Host;
		const { selectionAnchor: anchor, selectionFocus: focus } = host;
		const drag = anchor && drags.get(anchor);
		if (!anchor || !focus || !drag || !host.selectionDragged || host.selectionGranularity !== "character") return;
		if (anchor.row === focus.row || anchor.boundary || focus.boundary || anchor.scrollView || focus.scrollView) return;
		if (anchor.col !== drag.press.x || anchor.row !== drag.press.y || (drag.focus && focus !== drag.focus) ||
			focus.col !== drag.pointer.x || focus.row !== drag.pointer.y) return;
		const forward = anchor.row < focus.row;
		if (selection.start !== (forward ? anchor : focus) || selection.end !== (forward ? focus : anchor)) return;
		const doc = current(host);
		if (!matches(doc, drag)) return;
		const { start, end } = selection;
		const local = {
			start: { row: 0, col: start.col - doc.rect.x },
			end: { row: end.row - start.row, col: end.col - doc.rect.x },
		};
		// Bound the planner's backward searches to the proved rows only.
		const lines: string[] = [];
		let prose = false;
		for (let row = start.row; row <= end.row; row++) {
			const cells = columns(host.previousScreen[row]!, row, selection);
			if (covered(doc, row, cells.start, cells.end) || cells.end > (drag.flashLeft[row] ?? Infinity)) return;
			const col = row === start.row ? start.col : row === end.row ? end.col : undefined;
			const line = doc.lines[row - doc.rect.y];
			const hit = body(doc, row, col);
			if (!line || line !== drag.rows[row - doc.clip.y] || hit?.id !== drag.id) return;
			prose ||= hit.prose;

			// An overlay cutting a wide glyph can leave a blank just outside its
			// rectangle. Never let document grapheme snapping cross that edge.
			const source = columns(line, lines.length, local);
			if (doc.rect.x + source.start < cells.start || doc.rect.x + source.end > cells.end) return;
			lines.push(line);
		}
		// Code and math cards share the frame protocol but have no prose markers.
		return prose ? planSelection(lines, local, columns) : undefined;
	}

	return { plan, dispose() { mouse(); render(); } };
}
