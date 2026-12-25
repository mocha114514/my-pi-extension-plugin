import type { Container } from "@earendil-works/pi-tui";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import type { ColumnFn, SelectionBounds, SelectionPoint } from "../../shared/selection/plan.ts";
import { displacement, paintedChat, type Scene } from "./painted-range.ts";

export interface GestureHost {
	currentLayout?: Scene;
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	selectionInitialRange?: SelectionBounds;
	selectionGranularity: string;
	selectionDragged: boolean;
	selectionPressActive: boolean;
	hasOverlay(): boolean;
	getSelectionBounds(): SelectionBounds | undefined;
	getSelectionColumns: ColumnFn;
}

interface MouseInput {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

// A press on a disclosure header clears Pi's selection *before* the click
// handler runs. Identify the actual handler, never the glyph under the mouse.
let claimed = false;
export function disclosureHit() {
	claimed = true;
	return { handled: true } as const;
}

function snapshot(host: GestureHost, event: MouseInput, chat: Container) {
	const layout = host.currentLayout;
	const bounds = host.getSelectionBounds();
	if (!layout?.primaryScrollView || bounds?.start.scrollView !== layout.primaryScrollView ||
		host.selectionPressActive || host.hasOverlay()) return;
	const frame = paintedChat(layout, chat);
	if (!frame || !frame.spans.some(span => span.row <= bounds.start.row && bounds.start.row < span.row + span.height)) return;
	const { selectionAnchor, selectionFocus, selectionGranularity, selectionInitialRange, selectionDragged } = host;
	return {
		x: event.x, y: event.y,
		restore() {
			if (host.selectionAnchor || host.selectionFocus || host.hasOverlay()) return;
			// Press and release may be on different paints. Never revive a range
			// that was already displaced or replaced before this disclosure fired.
			if (host.currentLayout !== layout) {
				if (!host.currentLayout || host.currentLayout.primaryScrollView !== layout.primaryScrollView) return;
				const current = paintedChat(host.currentLayout, chat);
				if (!current || displacement(frame, current, bounds, host.getSelectionColumns.bind(host)) !== 0) return;
			}
			Object.assign(host, { selectionAnchor, selectionFocus, selectionGranularity, selectionInitialRange, selectionDragged });
		},
	};
}

// Pi samples the release cell again, including on copy-on-select. If the
// selection moved but the physical pointer did not, leave the projected end
// in place. The next real drag still extends the range through Pi as usual.
const pointers = new WeakMap<object, { x: number; y: number; focus: SelectionPoint; moved: boolean }>();

export function movedDuringDrag(screen: object): void {
	const pointer = pointers.get(screen);
	if (pointer) pointer.moved = true;
}

/**
 * Tool/thought text also supports drag selection and links. Keep Pi's press
 * path intact and only restore a previous range after a confirmed fold click.
 */
export function watchDisclosureGestures(chatOf: (screen: GestureHost) => Container | undefined) {
	const pending = new WeakMap<GestureHost, ReturnType<typeof snapshot>>();
	return function (this: GestureHost, next: (input: MouseInput) => void, input: MouseInput) {
		const chat = chatOf(this);
		if (!chat) return next(input);
		const previous = pointers.get(this);
		pointers.delete(this);
		if (previous?.moved && this.selectionPressActive && previous.focus === this.selectionFocus &&
			previous.x === input.x && previous.y === input.y && (this.selectionDragged || this.selectionInitialRange)) {
			if (input.release) {
				const restore = wrapMethod(this, "updateSelectionFocus", () => {});
				try {
					return next(input);
				} finally {
					restore();
				}
			}
			if ((input.button & 32) !== 0) {
				pointers.set(this, previous);
				return;
			}
		}
		if ((input.button & 3) !== 0) {
			pending.delete(this);
			return next(input);
		}
		const drag = (input.button & 32) !== 0;
		const saved = input.release ? pending.get(this) : drag ? undefined : snapshot(this, input, chat);
		pending.delete(this);
		const outer = claimed;
		claimed = false;
		try {
			next(input);
			const focus = this.selectionFocus;
			if (this.selectionPressActive && focus?.scrollView && focus.scrollView === this.currentLayout?.primaryScrollView) {
				pointers.set(this, { x: input.x, y: input.y, focus, moved: false });
			}
			if (!saved) return;
			if (claimed && saved.x === input.x && saved.y === input.y) saved.restore();
			else if (!input.release && this.selectionPressActive) pending.set(this, saved);
		} finally {
			claimed = outer;
		}
	};
}
