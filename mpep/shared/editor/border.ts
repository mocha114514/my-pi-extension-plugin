import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
	Container,
	ScrollView,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { readRenderedChildLayout } from "../rendered-child-layout.ts";

interface BorderStatus {
	renderInBorder(width: number): string;
	renderSpinnerInBorder(width: number): string;
}

// Editor and label plugins can be evaluated separately. Let the editor reserve
// cells for host-owned text without exposing its input state to contributors.
export const TOP_BORDER_MIN_WIDTH = Symbol.for("mpep.editor-border.minimum-width.v1");

interface EditorInternals {
	[TOP_BORDER_MIN_WIDTH]?(width: number): number;
	workingStatusIndicator?: BorderStatus;
	renderedVisibleLineCount?: number;
	borderColor(text: string): string;
	renderTopBorder(width: number, hiddenLineCount: number): string;
	renderBottomBorder(width: number, hiddenLineCount: number): string;
}

interface LayoutBox {
	component: Component;
	rect: { x: number; y: number; width: number; height: number };
	children: readonly LayoutBox[];
	clip?: { x: number; y: number; width: number; height: number };
	lines?: readonly string[];
	lineOffset?: number;
}

export interface EditorAnchor {
	row: number;
	col: number;
	width: number;
}

export interface EditorBorderContribution {
	position: "idle-left" | "right" | "bottom-right";
	/** Top-right labels run left to right in ascending order, independent of plugin load order. */
	order?: number;
	/** Higher values keep their space first. Ties use ascending order, as before. */
	priority?: number;
	label(): string;
	/** Optional validity check for this button only, captured on mouse-down. */
	captureClick?(): () => boolean;
	onClick?(event: TuiMouseEvent): void;
}

export interface EditorBorderHandle {
	sync(): boolean;
	/** Current mount only; callers must not retain it across dialog or editor changes. */
	getEditor(): CustomEditor | undefined;
	getAnchor(): EditorAnchor | undefined;
	dispose(): void;
}

interface BorderMount {
	contributions: Map<symbol, EditorBorderContribution>;
	remove(token: symbol): void;
}

const REGISTRY = Symbol.for("mpep.editor-border.mounts.v1");
const shared = globalThis as typeof globalThis & {
	[REGISTRY]?: WeakMap<CustomEditor, BorderMount>;
};
// Pi may evaluate this shared source separately for each extension. One registry
// keeps every border label on one hook, with independent disposal and hit targets.
const mounts = shared[REGISTRY] ??= new WeakMap<CustomEditor, BorderMount>();

function findEditor(components: readonly Component[]): CustomEditor | undefined {
	for (let index = components.length - 1; index >= 0; index--) {
		const component = components[index];
		if (component instanceof CustomEditor) return component;
		if (component instanceof Container && !(component instanceof ScrollView)) {
			const editor = findEditor(component.children);
			if (editor) return editor;
		}
	}
	return undefined;
}

/** Query on each use: Pi can replace the editor or temporarily mount a dialog instead. */
export function getMainEditor(tui: TUI): CustomEditor | undefined {
	return findEditor(tui.children ?? []);
}

function restoreMethod(
	editor: CustomEditor,
	name: "renderTopBorder" | "renderBottomBorder" | "handleMouse",
	wrapper: unknown,
	descriptor: PropertyDescriptor | undefined,
): boolean {
	if (Reflect.get(editor, name) !== wrapper) return false;
	if (descriptor) Object.defineProperty(editor, name, descriptor);
	else Reflect.deleteProperty(editor, name);
	return true;
}

function layoutRoot(tui: TUI): LayoutBox | undefined {
	const host = tui.valueOf() as TUI & { currentLayout?: { root: LayoutBox } };
	return host.currentLayout?.root;
}

// Widget anchors and button hits must agree on the same painted top row.
function findTopBorder(box: LayoutBox, editor: CustomEditor, hit?: TuiMouseEvent): EditorAnchor | undefined {
	if (box.component instanceof ScrollView) return undefined;
	for (let i = box.children.length - 1; i >= 0; i--) {
		const found = findTopBorder(box.children[i]!, editor, hit);
		if (found) return found;
	}
	const { x, y, width } = box.rect;
	let row = y - (box.lineOffset ?? 0);
	if (box.component !== editor) {
		// InteractiveMode puts the editor inside a plain Container. Pi lays
		// out that entire container as a leaf, so the editor itself may have
		// no box. Read the painted rows, never re-render during hit testing.
		if (box.children.length || !box.lines || !(box.component instanceof Container)) return undefined;
		const leaves = readRenderedChildLayout(box.component, width, box.lines.length);
		const leaf = leaves?.find(entry => entry.component === editor);
		if (!leaf) return undefined;
		row += leaf.row;
	}
	const clip = box.clip;
	if (clip && (clip.width <= 0 || row < clip.y || row >= clip.y + clip.height)) return undefined;
	if (hit) {
		if (hit.screenY !== row || hit.screenX !== x + hit.x || hit.x < 0 || hit.x >= width) return undefined;
		if (clip && (hit.screenX < clip.x || hit.screenX >= clip.x + clip.width)) return undefined;
	}
	return { row, col: x, width };
}

/** Keep centered popups clear of the clickable editor rows and footer. Read
 * the last painted dock depth rather than assuming a fixed number of lines:
 * multiline drafts and extension statuses can both move the buttons. */
export function centeredPopup(tui: TUI, width: number | `${number}%`, percent: number, inset = 1) {
	let measured: LayoutBox | undefined;
	let dockRows = 0;

	function bounds() {
		const rows = tui.terminal.rows;
		const root = layoutRoot(tui);
		if (root !== measured) {
			measured = root;
			const editor = root && getMainEditor(tui);
			const anchor = root && editor && findTopBorder(root, editor);
			dockRows = root && anchor ? root.rect.height - anchor.row : 0;
		}
		const height = Math.min(rows - 2 * inset, Math.floor(rows * percent / 100));
		// Preserve normal centering when it fits. On tiny terminals, do not
		// sacrifice the last usable action row just to expose the border.
		const overlaps = dockRows > Math.ceil((rows - height) / 2);
		const bottom = overlaps && rows - dockRows >= inset + 3 ? dockRows : inset;
		return { bottom, height: Math.max(1, Math.min(height, rows - inset - bottom)) };
	}

	return {
		anchor: "center" as const,
		width,
		get maxHeight() { return bounds().height; },
		get margin() { return { left: 1, right: 1, top: inset, bottom: bounds().bottom }; },
	};
}

function mountEditor(editor: CustomEditor, tui: TUI): BorderMount {
	const existing = mounts.get(editor);
	if (existing) return existing;
	const internals = editor as unknown as EditorInternals;
	const originalRender = internals.renderTopBorder;
	const originalRenderBottom = internals.renderBottomBorder;
	const originalMouse = editor.handleMouse;
	const renderDescriptor = Object.getOwnPropertyDescriptor(editor, "renderTopBorder");
	const bottomDescriptor = Object.getOwnPropertyDescriptor(editor, "renderBottomBorder");
	const mouseDescriptor = Object.getOwnPropertyDescriptor(editor, "handleMouse");
	const contributions = new Map<symbol, EditorBorderContribution>();
	let press: { contribution: EditorBorderContribution; valid: () => boolean } | undefined;
	let hits: { start: number; end: number; contribution: EditorBorderContribution }[] = [];
	let bottomHit: { row: number; start: number; end: number; contribution: EditorBorderContribution } | undefined;

	const render = function (this: EditorInternals, width: number, hidden: number): string {
		hits = [];
		if (contributions.size === 0) {
			return originalRender.call(this, width, hidden);
		}
		const values = [...contributions.values()];
		const left = values.findLast(value => value.position === "idle-left");
		// Budget one leading space and the trailing " ──" per label. Leave the
		// native status/overflow renderer a usable prefix even on narrow screens.
		const working = this.workingStatusIndicator;
		const scrollWidth = hidden > 0 ? visibleWidth(` ↑ ${hidden} more `) : 0;
		// Pi centers the overflow label. With an embedded indicator it needs
		// "── " + spinner + two spaces on the left and the same budget on the
		// right. An idle contribution has an empty spinner; it can yield first.
		const embedded = editor.embedWorkingStatus && working;
		const spinnerWidth = hidden && embedded ? visibleWidth(embedded.renderSpinnerInBorder(width)) : 0;
		const withIndicator = scrollWidth + 2 * (5 + spinnerWidth);
		const nativeMinimum = hidden > 0 ? (embedded ? withIndicator : scrollWidth + 2) : 5;
		const minimum = Math.max(nativeMinimum, this[TOP_BORDER_MIN_WIDTH]?.(width) ?? 0);
		let available = width;
		const labels = [];
		// Reserve whole labels by priority, not by where they will be painted.
		// An empty label opts out; a visible one must not be displaced by a smaller
		// lower-priority button when the remaining space runs out.
		const candidates = values.filter(value => value.position === "right");
		candidates.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.order ?? 0) - (b.order ?? 0));
		for (const contribution of candidates) {
			const label = contribution.label();
			const size = visibleWidth(label);
			if (!size) continue;
			if (available - size - 4 < minimum) break;
			available -= size + 4;
			labels.push({ contribution, label, size });
		}
		const showIndicator = hidden === 0 || available >= withIndicator;
		const idleLabel = showIndicator && !working && editor.embedWorkingStatus ? left?.label() : undefined;
		const idleStatus: BorderStatus | undefined = idleLabel ? {
			renderInBorder: space => truncateToWidth(idleLabel, space, ""),
			renderSpinnerInBorder: () => "",
		} : undefined;
		// Fall back to Pi's own plain scroll border if even the spinner would
		// hide the overflow label. Never change the underlying indicator's lifetime.
		const status = embedded && !showIndicator ? undefined : working ?? idleStatus;
		if (status !== working) this.workingStatusIndicator = status;
		let base: string;
		try {
			base = originalRender.call(this, available, hidden);
		} finally {
			if (status !== working && this.workingStatusIndicator === status) this.workingStatusIndicator = working;
		}
		if (!labels.length) return base;
		const clipped = truncateToWidth(base, available, "");
		let line = clipped + this.borderColor("─".repeat(Math.max(0, available - visibleWidth(clipped))));
		labels.sort((a, b) => (a.contribution.order ?? 0) - (b.contribution.order ?? 0));
		for (const { label } of labels) {
			line += this.borderColor(" ") + label + this.borderColor(" ──");
		}

		// Publish hits only after the line is complete, from those same measured
		// labels in paint order. Spaces and separators still belong to the editor.
		let column = available;
		hits = labels.map(({ contribution, size }) => {
			const start = column + 1;
			column += size + 4;
			return { start, end: start + size, contribution };
		});
		return line;
	};

	const renderBottom = function (this: EditorInternals, width: number, hidden: number): string {
		bottomHit = undefined;
		if (contributions.size === 0) {
			return originalRenderBottom.call(this, width, hidden);
		}
		const bottomRight = [...contributions.values()].findLast(value => value.position === "bottom-right");
		const label = bottomRight?.label() ?? "";
		const labelWidth = visibleWidth(label);
		const suffixWidth = labelWidth + 4;
		if (!bottomRight || labelWidth <= 0 || width < suffixWidth + 5) {
			return originalRenderBottom.call(this, width, hidden);
		}
		const available = width - suffixWidth;
		// When the editor is scrolled and hides lines below, yield the bottom
		// border back to Pi's native `↓ N more` scroll indicator if sharing the
		// row would truncate the scroll indicator itself.
		if (hidden > 0) {
			const minScrollWidth = visibleWidth(` ↓ ${hidden} more `) + 2;
			if (available < minScrollWidth && width >= minScrollWidth) {
				return originalRenderBottom.call(this, width, hidden);
			}
		}
		const base = originalRenderBottom.call(this, available, hidden);
		const clipped = truncateToWidth(base, available, "");
		const padding = Math.max(0, available - visibleWidth(clipped));
		const visibleRows = typeof this.renderedVisibleLineCount === "number" && this.renderedVisibleLineCount >= 0
			? this.renderedVisibleLineCount
			: 1;
		// Row 0 is the top border, rows 1..visibleRows are editor content lines,
		// so the bottom border always occupies row `visibleRows + 1` even when
		// autocomplete renders additional rows beneath it.
		bottomHit = {
			row: visibleRows + 1,
			start: available + 1,
			end: available + 1 + labelWidth,
			contribution: bottomRight,
		};
		return clipped + this.borderColor("─".repeat(padding) + " ") + label + this.borderColor(" ──");
	};

	const handleMouse = function (
		this: CustomEditor,
		event: TuiMouseEvent,
	): TuiMouseEventResult | undefined {
		const target = event.y === 0
			? hits.find(hit => event.x >= hit.start && event.x < hit.end)
			: bottomHit && event.y === bottomHit.row && event.x >= bottomHit.start && event.x < bottomHit.end
				? bottomHit
				: undefined;
		if (target && event.button === "left" && target.contribution.onClick) {
			if (event.y === 0) {
				// Pi can paint body text at local row zero. Only gate the button:
				// the editor already translates lineOffset for its own mouse input.
				const root = layoutRoot(tui);
				if (root && !findTopBorder(root, editor, event)) return originalMouse.call(this, event);
			}
			// Claim the press before fullscreen word selection sees it. Otherwise a
			// quick second click inside the label may copy text instead of toggling.
			if (event.type === "press") {
				const { contribution } = target;
				press = contribution.captureClick ? { contribution, valid: contribution.captureClick() } : undefined;
				return { handled: true, capture: true, focus: false };
			}
			// Pi already keeps a captured button press until release. Leave these
			// events unhandled so a selection started elsewhere can finish here.
			if (event.type === "release" || event.type === "drag") return undefined;
			if (event.type === "click") {
				const down = press;
				press = undefined;
				if (!target.contribution.captureClick || (down?.contribution === target.contribution && down.valid())) {
					target.contribution.onClick(event);
				}
				return { handled: true, focus: false };
			}
		}
		return originalMouse.call(this, event);
	};

	internals.renderTopBorder = render;
	internals.renderBottomBorder = renderBottom;
	editor.handleMouse = handleMouse;
	const mount: BorderMount = {
		contributions,
		remove(token) {
			const removed = contributions.get(token);
			hits = hits.filter(hit => hit.contribution !== removed);
			if (bottomHit?.contribution === removed) bottomHit = undefined;
			contributions.delete(token);
			if (contributions.size > 0) return;
			hits = [];
			bottomHit = undefined;
			// Restore all hooks together. If another extension wrapped any one,
			// leave a dormant mount so later attachment reuses that wrapper chain.
			if (
				internals.renderTopBorder !== render ||
				internals.renderBottomBorder !== renderBottom ||
				editor.handleMouse !== handleMouse
			) {
				return;
			}
			restoreMethod(editor, "renderTopBorder", render, renderDescriptor);
			restoreMethod(editor, "renderBottomBorder", renderBottom, bottomDescriptor);
			restoreMethod(editor, "handleMouse", handleMouse, mouseDescriptor);
			mounts.delete(editor);
		},
	};
	mounts.set(editor, mount);
	return mount;
}

/** Isolate Pi's non-public editor-border and fullscreen-layout adaptation here. */
export function createEditorBorder(
	tui: TUI,
	contribution: EditorBorderContribution,
): EditorBorderHandle {
	const token = Symbol("editor-border-contribution");
	let current: CustomEditor | undefined;
	let mount: BorderMount | undefined;
	let disposed = false;
	return {
		sync() {
			if (disposed) return false;
			const found = getMainEditor(tui);
			const next = contribution.position === "idle-left" && !found?.embedWorkingStatus ? undefined : found;
			if (next === current) return current !== undefined;
			mount?.remove(token);
			current = next;
			mount = next ? mountEditor(next, tui) : undefined;
			mount?.contributions.set(token, contribution);
			return next !== undefined;
		},
		getEditor: () => current,
		getAnchor() {
			if (!current || disposed) return undefined;
			const root = layoutRoot(tui);
			return root ? findTopBorder(root, current) : undefined;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			mount?.remove(token);
			mount = undefined;
			current = undefined;
		},
	};
}
