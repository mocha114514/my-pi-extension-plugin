import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	replaceControlCharacters,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { panelFrame as box } from "../shared/panel-frame.ts";
import type { PreviewContent } from "./preview-content.ts";
import {
	markerRows,
	navigationBand,
	navigationMarkers,
	type NavigationMarker,
	sameAnchors,
	type TurnAnchor,
} from "./turn-index.ts";

export type NavigatorTheme = Pick<Theme, "fg" | "bg" | "bold">;

export interface PanelActions {
	theme(): NavigatorTheme;
	jump(index: number): void;
	swapPosition(): void;
	preview(index: number | undefined, row?: number): void;
	redraw(): void;
}

export class NavigationPanel implements Component {
	private readonly actions: PanelActions;
	private anchors: readonly TurnAnchor[] = [];
	private height = 0;
	private band = navigationBand(0);
	private active = -1;
	private selected?: number;
	private targetRow?: number;
	private hasFocus = false;
	private start = 0;
	private hovered: number | undefined;
	private entries: readonly NavigationMarker[] = [];
	private markers = new Map<number, NavigationMarker>();

	readonly capturesViewportInput = true;
	handleInput?: (data: string) => void;
	onRetiredFocus?: () => void;

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		// A modal opened above the inline rail may restore its old focus after
		// this visit ended. Let Pi finish the focus change before redirecting.
		if (value && !this.handleInput && this.onRetiredFocus) queueMicrotask(this.onRetiredFocus);
	}

	constructor(actions: PanelActions) {
		this.actions = actions;
	}

	get markerBand(): Readonly<{ top: number; height: number }> {
		return this.band;
	}

	markerRow(index: number): number | undefined {
		for (const [row, value] of this.markers) if (value === index) return row + this.band.top;
	}

	update(anchors: readonly TurnAnchor[], active: number, height: number, selected?: number, targetRow?: number): boolean {
		const moved = selected !== this.selected || targetRow !== this.targetRow;
		this.selected = selected;
		this.targetRow = targetRow;
		if (!moved && height === this.height && active === this.active && sameAnchors(this.anchors, anchors)) {
			// Changed reply text can leave every anchor in place. Retain the new
			// index so subsequent scroll frames compare by identity, not by value.
			this.anchors = anchors;
			return false;
		}
		const countChanged = anchors.length !== this.anchors.length;
		if (countChanged) this.entries = navigationMarkers(anchors.length);
		if (height !== this.height || countChanged) this.band = navigationBand(height, anchors.length);
		this.anchors = anchors;
		this.active = active;
		this.height = Math.max(0, height);
		const capacity = Math.max(0, this.band.height - 2);
		const activeRow = this.entries.indexOf(selected ?? active);
		this.start = Math.max(0, Math.min(activeRow - Math.floor(capacity / 2), this.entries.length - capacity));
		this.markers = markerRows(this.entries, this.band.height, this.start);
		this.leave();
		return true;
	}

	leave(): void {
		if (this.hovered === undefined) return;
		this.hovered = undefined;
		this.actions.preview(undefined);
		this.actions.redraw();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.actions.theme();
		return Array.from({ length: this.height }, (_, screenRow) => {
			const target = screenRow === this.targetRow && width > 0;
			const row = screenRow - this.band.top;
			if (row < 0 || row >= this.band.height) return target ? theme.fg("accent", "◀") : " ".repeat(width);
			const marker = this.markers.get(row);
			const index = typeof marker === "number" ? marker : undefined;
			let glyph = "";
			let enabled = false;
			if (this.band.height >= 3 && row === 0) {
				glyph = "\u25b2";
				enabled = this.active > 0;
			} else if (this.band.height >= 3 && row === this.band.height - 1) {
				glyph = "\u25bc";
				enabled = this.active >= 0 && this.active < this.anchors.length - 1;
			} else if (typeof marker === "string") {
				glyph = marker;
			} else if (index !== undefined) {
				glyph = index === (this.selected ?? this.active) ? "\u2550" : "\u2500";
				enabled = true;
			}
			if (target && !glyph) glyph = "◀";
			glyph = truncateToWidth(glyph, width, "");
			const pad = " ".repeat(Math.max(0, width - visibleWidth(glyph)));
			if (!glyph) return pad;
			const painted =
				target || (this.hovered === row && enabled) || (index !== undefined && index === this.selected)
					? theme.bg("selectedBg", theme.fg("accent", glyph))
					: theme.fg(index === (this.selected ?? this.active) && index !== undefined ? "accent" : enabled ? "muted" : "dim", glyph);
			return pad + painted;
		});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// The modified click belongs to the entire rail, including blank margins.
		// Claim the press so Pi suppresses clicks after a drag, just as on a marker.
		if (event.ctrl && event.button === "left" && (event.type === "press" || event.type === "click")) {
			if (event.type === "press") this.actions.redraw();
			else this.actions.swapPosition();
			return { handled: true, render: false };
		}
		const row = event.y - this.band.top;
		if (row < 0 || row >= this.band.height || this.band.height < 3) {
			this.leave();
			return undefined;
		}
		// Pi routes a claimed press back to this panel until release, even if
		// we return nothing. A drag that merely crosses the rail belongs to Pi.
		if (event.type === "drag" || event.type === "release") return undefined;
		const marker = this.markers.get(row);
		const turnIndex = typeof marker === "number" ? marker : undefined;
		if (event.type === "move") {
			if (this.hovered !== row) {
				this.hovered = row;
				this.actions.preview(turnIndex, row);
				this.actions.redraw();
			}
		} else if (event.type === "wheel") {
			const capacity = this.band.height - 2;
			if (this.entries.length <= capacity) return undefined;
			// Never skip a row between windows, even when a separator fills the only slot.
			const delta = Math.sign(event.wheelDelta ?? 0) * Math.min(3, capacity);
			const start = Math.max(0, Math.min(this.start + delta, this.entries.length - capacity));
			if (start !== this.start) {
				this.start = start;
				this.markers = markerRows(this.entries, this.band.height, this.start);
				this.leave();
				this.actions.redraw();
			}
		} else if (event.type === "press") {
			// Pi clears any transcript selection when a component claims the press.
			this.actions.redraw();
		} else if (event.type === "click" && event.button === "left") {
			const index =
				row === 0 ? this.active - 1 : row === this.band.height - 1 ? this.active + 1 : turnIndex;
			if (index !== undefined && index >= 0 && index < this.anchors.length) this.actions.jump(index);
		}
		// The adapter invalidates only the panel output, not the transcript render cache.
		return { handled: true, render: false };
	}
}

export interface PreviewScroll {
	top: number;
	limit: number;
	page: number;
	focused: boolean;
}

export class PromptPreview implements Component {
	private readonly text: string;
	private readonly current: () => boolean;
	private wrapped?: { width: number; lines: string[] };
	private readonly label: string;
	private readonly maxHeight: number;
	private readonly theme: () => NavigatorTheme;

	constructor(
		content: PreviewContent,
		index: number | string,
		maxHeight: number,
		theme: () => NavigatorTheme,
		private readonly dismiss: () => void,
		private readonly scroll?: PreviewScroll,
	) {
		this.current = content.current;
		this.text = stripTerminalSequences(content.text)
			.replace(/\r\n?/g, "\n")
			.replace(/\t/g, "    ")
			.split("\n")
			.map(replaceControlCharacters)
			.join("\n");
		this.label = ` ${typeof index === "number" ? index + 1 : index} `;
		this.maxHeight = Math.max(3, maxHeight);
		this.theme = theme;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "press") return;
		// Pi retargets the rest of a handled gesture here even after the overlay closes.
		this.dismiss();
		return { handled: true, render: false };
	}

	invalidate(): void {}

	render(width: number): string[] {
		// Pi composites overlays before the adapter receives the completed frame.
		if (width < 4 || !this.current()) return [];
		const theme = this.theme();
		const inner = width - 4;
		// Sizing and every streaming frame share this immutable display snapshot.
		// Only a keyboard preview needs rows past the first page.
		if (this.wrapped?.width !== inner) {
			const body = wrapTextWithAnsi(this.text, Math.max(1, inner));
			const limit = this.maxHeight - 2;
			const lines = this.scroll ? body : body.slice(0, limit);
			if (!this.scroll && body.length > limit) lines[limit - 1] = truncateToWidth(lines[limit - 1] + "...", inner, "...");
			this.wrapped = { width: inner, lines };
		}
		let lines = this.wrapped.lines;
		let labelText = this.label;
		const scroll = this.scroll;
		if (scroll) {
			scroll.page = this.maxHeight - 2;
			scroll.limit = Math.max(0, lines.length - scroll.page);
			scroll.top = Math.max(0, Math.min(scroll.top, scroll.limit));
			lines = lines.slice(scroll.top, scroll.top + scroll.page);
			if (scroll.limit) labelText += (scroll.top ? "↑" : "") + (scroll.top < scroll.limit ? "↓" : "");
		}
		const label = truncateToWidth(labelText, width - 2, "");
		const border = (text: string) => theme.fg(scroll?.focused ? "accent" : box.color, text);
		const fill = box.line(Math.max(0, width - 2 - visibleWidth(label)));
		return [
			border(box.top(label + fill)),
			...lines.map((line) => {
				const text = truncateToWidth(line, inner, "");
				return (
					border(box.side + " ") +
					theme.fg("text", text + " ".repeat(Math.max(0, inner - visibleWidth(text)))) +
					border(" " + box.side)
				);
			}),
			border(box.bottom(box.line(width - 2))),
		];
	}
}
