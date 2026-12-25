import { wrapMethod } from "../shared/method-wrappers.ts";
import { readTranscriptLayout } from "../shared/rendered-child-layout.ts";
import { t } from "../shared/i18n/index.ts";
import { SkillInvocationMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	HStack,
	type OverlayHandle,
	ScrollView,
	type ScrollViewScrollbar,
	type StackEntry,
	type TUI,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { NavigationPanel, type NavigatorTheme, PromptPreview } from "./navigation-panel.ts";
import { previewContent } from "./preview-content.ts";
import { readingLayout, type ReadingPosition, type TranscriptFrame } from "./reading-position.ts";
import { activeTurn, NAVIGATOR_COLUMNS, type TurnAnchor } from "./turn-index.ts";

const MIN_RAIL_WIDTH = 20;
const MIN_RAIL_ROWS = 3; // Both arrows and at least one turn marker.

interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface LayoutBox {
	component: Component;
	rect: Rect;
	clip: Rect;
	children: LayoutBox[];
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
}

// Pi exposes widget and overlay APIs, but not the interactive transcript layout or its turn anchors.
// Keep the Pi 1.11 fullscreen renderer access in this adapter.
interface FullscreenInternals {
	layoutRoot?: Component;
	currentLayout?: {
		root: LayoutBox;
		primaryScrollView?: ScrollView;
		renderCache: Map<Component, Map<number, readonly string[]>>;
	};
	doRender(): void;
	requestViewRender(): void;
	handleViewportInput(data: string): { consume?: boolean } | undefined;
	isOverlayFocused(): boolean;
}

interface RootInternals {
	entries: StackEntry[];
}

export interface NavigatorOptions {
	theme(): NavigatorTheme;
	error(message: string): void;
}

function findBox(box: LayoutBox, component: Component): LayoutBox | undefined {
	if (box.component === component) return box;
	for (const child of box.children) {
		const found = findBox(child, component);
		if (found) return found;
	}
	return undefined;
}

function contains(rect: Rect | undefined, x: number, y: number): boolean {
	return rect !== undefined && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

class ViewportAttachment {
	private readonly tui: TuiAltScreen;
	private readonly internals: FullscreenInternals;
	private readonly root: VStack;
	private readonly rootEntries: StackEntry[];
	private readonly entryIndex: number;
	private readonly originalEntry: StackEntry;
	private readonly scrollView: ScrollView;
	private readonly row: HStack;
	private readonly panel: NavigationPanel;
	private readonly options: NavigatorOptions;
	private readonly restorers: Array<() => void> = [];
	private readonly keys = new WeakMap<Component, number>();
	private nextKey = 0;
	private anchors: readonly TurnAnchor[] = [];
	private indexedOutput: TranscriptFrame | undefined;
	private previousPosition: ReadingPosition | undefined;
	private railHasRoom = true;
	private panelRect: Rect | undefined;
	private preview: { handle: OverlayHandle; current(): boolean } | undefined;
	private previewTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingPreview: number | undefined;
	private selection: { key: number; index: number; top: number } | undefined;
	private scrollbar: ScrollViewScrollbar;
	private disposed = false;

	constructor(tui: TuiAltScreen, root: VStack, entries: StackEntry[], entryIndex: number, options: NavigatorOptions) {
		this.tui = tui;
		this.internals = tui as unknown as FullscreenInternals;
		this.root = root;
		this.rootEntries = entries;
		this.entryIndex = entryIndex;
		this.originalEntry = entries[entryIndex];
		this.scrollView = this.originalEntry.component as ScrollView;
		this.scrollbar = this.scrollView.scrollbar;
		this.options = options;
		this.panel = new NavigationPanel({
			theme: options.theme,
			jump: (index) => this.jump(index),
			swapPosition: () => this.swapPosition(),
			preview: (index, row) => this.showPreview(index, row),
			redraw: () => this.redrawPanel(),
		});
		this.row = new HStack([
			{ component: this.scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{
				component: this.panel,
				basis: NAVIGATOR_COLUMNS,
				shrink: 0,
				visible: ({ width, height }) => this.canShowRail(width, height),
			},
		]);
		entries[entryIndex] = { ...this.originalEntry, component: this.row };
		root.children[entryIndex] = this.row;
		const setScrollbar = this.scrollView.setScrollbar;
		const syncScrollbar = () => {
			const { columns, rows } = tui.terminal;
			const mode = this.canShowRail(columns, rows) ? "hidden" : this.scrollbar;
			if (this.scrollView.scrollbar === mode) return;
			// ScrollView.render() pads the cached output differently in "always" mode.
			this.internals.currentLayout?.renderCache.delete(this.scrollView);
			setScrollbar.call(this.scrollView, mode);
		};
		this.replace(this.scrollView, "setScrollbar", (mode: ScrollViewScrollbar) => {
			this.scrollbar = mode;
			syncScrollbar();
		});
		// The timer can observe the same renderer with or without the rail installed.
		this.restorers.push(wrapMethod<TuiAltScreen, [], void>(tui, "doRender", (next) => {
			// Movement before layout is a scroll, even if the resize clamps it back to the chosen turn.
			if (this.selection && this.selection.top !== this.scrollView.scrollTop) this.selection = undefined;
			syncScrollbar();
			next();
			if (!this.disposed) this.sync();
		}));
		const unwrapInput = wrapMethod<TuiAltScreen, [data: string], ReturnType<FullscreenInternals["handleViewportInput"]>>(
			tui, "handleViewportInput", (next, data) => {
				this.observeInput(data);
				return next(data);
			},
		);
		this.restorers.push(unwrapInput);
		tui.requestRender();
	}

	private replace<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
		const descriptor = Object.getOwnPropertyDescriptor(target, key);
		target[key] = value;
		this.restorers.push(() => {
			if (target[key] !== value) return;
			if (descriptor) Object.defineProperty(target, key, descriptor);
			else Reflect.deleteProperty(target, key);
		});
	}

	private canShowRail(width: number, height: number): boolean {
		return width >= MIN_RAIL_WIDTH && height >= MIN_RAIL_ROWS && this.railHasRoom;
	}

	private redrawPanel(): void {
		// Pi reuses cached leaf output on viewport-only frames, so evict just this leaf.
		this.internals.currentLayout?.renderCache.delete(this.panel);
		this.internals.requestViewRender();
	}

	private indexTurns(document: Component, width: number, lines: readonly string[]): TurnAnchor[] {
		const anchors: TurnAnchor[] = [];
		const leaves = readTranscriptLayout(document, width, lines) ?? [];
		const saved = this.previousPosition;
		if (saved && (saved.document !== document || !leaves.some(leaf => leaf.component === saved.anchor.component))) {
			this.previousPosition = undefined;
		}
		// OSC 133 starts also belong to assistant messages; only trust painted components.
		for (const leaf of leaves) {
			const { component } = leaf;
			if (component instanceof SkillInvocationMessageComponent) {
				// Paired skills have a separate user component. Never turn skill data into preview text.
				const skill = Reflect.get(component, "skillBlock");
				if (!skill || skill.userMessage) continue;
			} else if (!(component instanceof UserMessageComponent)) continue;

			let key = this.keys.get(component);
			if (key === undefined) {
				key = this.nextKey++;
				this.keys.set(component, key);
			}
			anchors.push({ ...leaf, key });
		}
		return anchors;
	}

	private sync(): void {
		if (this.preview && !this.preview.current()) {
			this.panel.leave();
			this.hidePreview();
		}
		const layout = this.internals.currentLayout;
		if (!layout || layout.primaryScrollView !== this.scrollView) return;
		const scrollBox = findBox(layout.root, this.scrollView);
		if (!scrollBox) return;
		const railHasRoom = scrollBox.clip.height >= MIN_RAIL_ROWS;
		if (railHasRoom !== this.railHasRoom) {
			// Stack visibility receives terminal dimensions, not the measured transcript height.
			this.railHasRoom = railHasRoom;
			this.internals.requestViewRender();
		}
		const { scrollTop, viewportHeight, isFollowingEnd } = this.scrollView;
		if (isFollowingEnd) this.selection = undefined;
		const panelBox = findBox(layout.root, this.panel);
		if (!panelBox?.clip.width || !railHasRoom) {
			if (this.selection && this.selection.top !== scrollTop) this.selection = undefined;
			this.panelRect = undefined;
			this.panel.leave();
			this.hidePreview();
			return;
		}
		const previous = this.indexedOutput;
		const lines = scrollBox.scrollContentLines;
		const width = this.scrollView.getContentWidth(scrollBox.rect.width);
		const document = this.scrollView.children[0];
		if (!document || !Array.isArray(lines)) {
			this.indexedOutput = undefined;
			this.previousPosition = undefined;
			this.anchors = [];
			this.selection = undefined;
		} else if (!previous || lines !== previous.lines || width !== previous.width || document !== previous.document) {
			// The viewport reuses this exact transcript array on scroll-only frames. A new
			// array can also signal changed turn boundaries at the same total line count.
			this.anchors = this.indexTurns(document, width, lines);
			this.indexedOutput = { document, width, lines };
			if (this.selection) {
				const { key } = this.selection;
				const index = this.anchors.findIndex((anchor) => anchor.key === key);
				this.selection = index < 0 ? undefined : { ...this.selection, index };
			}
		}
		const maxTop = Math.max(0, (lines?.length ?? 0) - viewportHeight);
		// A reflow or dock resize can change the clamped landing without
		// changing scrollTop. Do not pin the rail to a now distant turn.
		if (this.selection) {
			const anchor = this.anchors[this.selection.index];
			if (!anchor || !previous || previous.document !== document || Math.min(anchor.row, maxTop) !== scrollTop) {
				this.selection = undefined;
			} else if (this.selection.top !== scrollTop) {
				// Pi 1.11 keeps the resize anchor only if its component path resolved at the new width.
				// A shared clamped landing alone doesn't tell us which turn Pi kept in view.
				const resizeAnchor = Reflect.get(this.scrollView, "resizeAnchor") as ReadingPosition["anchor"] | undefined;
				if (width !== previous.width && resizeAnchor?.component === anchor.component) {
					this.selection.top = scrollTop;
				} else {
					this.selection = undefined;
				}
			}
		}
		// Without an explicit selection, the last turn owns the end, even if its header
		// is too short to cross the focus line.
		const active =
			this.selection?.index ??
			(scrollTop >= maxTop ? this.anchors.length - 1 : activeTurn(this.anchors, scrollTop, viewportHeight));
		if (this.panel.update(this.anchors, active, panelBox.clip.height)) {
			this.hidePreview();
			this.redrawPanel();
		}
		const band = this.panel.markerBand;
		this.panelRect = { ...panelBox.clip, y: panelBox.clip.y + band.top, height: band.height };
		if (this.internals.isOverlayFocused()) {
			this.panel.leave();
			this.hidePreview();
		}
	}

	private readingPlace() {
		const frame = this.indexedOutput;
		if (!frame || frame.document !== this.scrollView.children[0]) return;
		const layout = readingLayout(frame);
		if (!layout) return;
		const { scrollTop, viewportHeight, isFollowingEnd } = this.scrollView;
		const selectedKey = this.selection?.top === scrollTop ? this.selection.key : undefined;
		const position = layout.capture(scrollTop, isFollowingEnd, selectedKey);
		const maxTop = Math.max(0, frame.lines.length - viewportHeight);
		return position && { position, maxTop, resolve: layout.resolve };
	}

	private swapPosition(): void {
		const saved = this.previousPosition;
		if (!saved) return;
		const current = this.readingPlace();
		const row = current?.resolve(saved);
		if (!current || row === undefined) {
			this.previousPosition = undefined;
			return;
		}
		// A resize can put both places at the same clamped offset. Keep the
		// return available without changing the viewport's follow mode.
		if (Math.min(row, current.maxTop) === this.scrollView.scrollTop) return;
		// Restore follow only if the old content still lands at the end. New
		// output while away must not pull the reader past the saved passage.
		this.scrollView.scrollTo(row, { disableFollow: !saved.followingEnd });
		this.previousPosition = current.position;
		const key = saved.selectedKey;
		const index = key === undefined ? -1 : this.anchors.findIndex(anchor => anchor.key === key);
		this.selection = key !== undefined && index >= 0 ? { key, index, top: this.scrollView.scrollTop } : undefined;
		this.internals.requestViewRender();
	}

	private jump(index: number): void {
		const target = this.anchors[index];
		if (!target) return;
		this.hidePreview();
		const top = this.scrollView.scrollTop;
		const previous = this.readingPlace()?.position;
		this.scrollView.scrollTo(target.row, { disableFollow: true });
		if (this.scrollView.scrollTop !== top) this.previousPosition = previous;
		// Distinct anchors can land on the same offset, and nearby turns may already
		// cross the focus line. Keep the clicked anchor at the actual clamped landing.
		this.selection = { key: target.key, index, top: this.scrollView.scrollTop };
		this.internals.requestViewRender();
	}

	private showPreview(index: number | undefined, row = 0): void {
		this.hidePreview();
		if (index === undefined || !this.panelRect || this.internals.isOverlayFocused()) return;
		this.pendingPreview = index;
		this.previewTimer = setTimeout(() => {
			this.previewTimer = undefined;
			const anchor = this.anchors[index];
			const rect = this.panelRect;
			if (this.disposed || !anchor || !rect || this.pendingPreview !== index || this.internals.isOverlayFocused())
				return;
			const width = Math.min(58, rect.x);
			if (width < 12) return;
			const maxHeight = Math.min(10, this.tui.terminal.rows);
			const frame = this.indexedOutput;
			if (!frame) return;
			const content = previewContent(this.scrollView, frame, anchor);
			if (!content) return;
			const component = new PromptPreview(content, index, maxHeight, this.options.theme, () => {
				this.hidePreview();
				this.tui.renderNow();
			});
			const height = component.render(width).length;
			if (!height) return;
			const handle = this.tui.showOverlay(component, {
				width,
				maxHeight,
				col: rect.x - width,
				row: Math.max(0, Math.min(rect.y + row, this.tui.terminal.rows - height)),
				nonCapturing: true,
			});
			this.preview = { handle, current: content.current };
		}, 160);
		this.previewTimer.unref();
	}

	private hidePreview(): void {
		if (this.previewTimer) clearTimeout(this.previewTimer);
		this.previewTimer = undefined;
		this.pendingPreview = undefined;
		this.preview?.handle.hide();
		this.preview = undefined;
	}

	private observeInput(data: string): void {
		const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
		if (!mouse) {
			this.panel.leave();
			this.hidePreview();
			return;
		}
		const button = Number(mouse[1]);
		const x = Number(mouse[2]) - 1;
		const y = Number(mouse[3]) - 1;
		const bounds = this.preview?.handle.getBounds();
		const insidePreview =
			bounds !== undefined &&
			contains({ x: bounds.col, y: bounds.row, width: bounds.width, height: bounds.height }, x, y);
		const motion = (button & 32) !== 0;
		if (!contains(this.panelRect, x, y) && !insidePreview) {
			this.panel.leave();
			this.hidePreview();
		}
		if (!motion) {
			// Leave the preview in place for Pi's press hit test, but pass wheels through as before.
			if (insidePreview && mouse[4] === "M" && (button & 64) === 0) return;
			this.hidePreview();
			if (insidePreview) this.tui.renderNow();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.previousPosition = undefined;
		this.hidePreview();
		for (const restore of this.restorers.reverse()) restore();
		if (this.rootEntries[this.entryIndex]?.component === this.row)
			this.rootEntries[this.entryIndex] = this.originalEntry;
		if (this.root.children[this.entryIndex] === this.row)
			this.root.children[this.entryIndex] = this.originalEntry.component;
		this.scrollView.setScrollbar(this.scrollbar);
		this.tui.requestRender();
	}
}

export function installNavigator(options: NavigatorOptions): { attach(tui: TUI): boolean; dispose(): void } {
	const attachments = new Map<TuiAltScreen, ViewportAttachment>();
	let disposed = false;
	let reported = false;
	const attach = (reference: TUI): boolean => {
		// InteractiveMode's stable Proxy binds methods, including valueOf, to its active renderer.
		const tui = reference.valueOf();
		if (disposed || !(tui instanceof TuiAltScreen)) return false;
		if (attachments.has(tui)) return true;
		const internals = tui as unknown as FullscreenInternals;
		const root = internals.layoutRoot;
		if (!(root instanceof VStack)) return false;
		const entries = (root as unknown as RootInternals).entries;
		const index = Array.isArray(entries)
			? entries.findIndex((entry) => entry.component instanceof ScrollView && entry.component.primary)
			: -1;
		if (
			index < 0 ||
			typeof internals.doRender !== "function" ||
			typeof internals.requestViewRender !== "function" ||
			typeof internals.handleViewportInput !== "function"
		) {
			if (!reported) options.error(t("navigator.unsupported"));
			reported = true;
			return false;
		}
		attachments.set(tui, new ViewportAttachment(tui, root, entries, index, options));
		return true;
	};
	const unwrapLayout = wrapMethod<TuiAltScreen, [component: Component | undefined], void>(
		TuiAltScreen.prototype,
		"setLayoutRoot",
		function (next, component) {
			attachments.get(this)?.dispose();
			attachments.delete(this);
			next(component);
			if (component) attach(this);
		},
	);
	return {
		attach,
		dispose() {
			if (disposed) return;
			disposed = true;
			unwrapLayout();
			for (const attachment of attachments.values()) attachment.dispose();
			attachments.clear();
		},
	};
}
