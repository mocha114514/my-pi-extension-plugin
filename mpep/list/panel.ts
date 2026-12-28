// The regular widget and the fullscreen overlay share this checklist view.
// Scroll is counted in rendered lines, not items, and it is remembered for
// the displayed list id. Completing an item keeps the position (clamped if
// the text got shorter). Opening the popup returns to the newest list;
// switching lists resets the viewport and folds the goal and every item.
// History navigation is local to the panel and never writes checklist data.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { getLocale, t } from "../shared/i18n/index.ts";
import { readPanelNavigation } from "../shared/interaction/navigation.ts";
import { hitsPopupClose, panelFrame as box, popupBorder, popupCloseStart } from "../shared/panel-frame.ts";
import { blockedBy, type ListItem, type ListState } from "./model.ts";
import { itemsInDisplayOrder } from "./order.ts";
import { type ListSection, ListViewport } from "./viewport.ts";

/** Preferred frame width. The controller still clamps it to the screen. */
export const PANEL_WIDTH = 64;

// Chalk's strikethrough is a no-op when the color level is 0. The title has
// to stay struck through in the rendered cells, so the SGR is written directly:
// 9 turns it on and 29 turns it off without clearing the theme color.
const STRIKE_ON = "\x1b[9m";
const STRIKE_OFF = "\x1b[29m";

type Ink = Parameters<Theme["fg"]>[0];

function columns(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

// Tabs are three columns in pi-tui's visibleWidth. Expand them before wrapping
// so a terminal tab stop cannot push the right border out of the frame.
// CR becomes a line break; other C0 controls are dropped.
function printable(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.replace(/\t/g, "   ")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function wrapColumns(text: string, width: number): string[] {
	if (width <= 0) return [];
	return wrapTextWithAnsi(printable(text), width)
		.map(line => truncateToWidth(line, width, ""));
}

export class ListPanel implements Component, Focusable {
	focused = false;
	private historyFocused = false;
	private readonly view = new ListViewport();
	private readonly readState: (listNumber?: number) => ListState | undefined;
	private readonly theme: () => Theme;
	private readonly readCount: () => number;
	// Undefined follows the newest checklist, including newly created lists.
	// A historical number stays pinned while the session gains newer lists.
	private historyNumber: number | undefined;
	private listCount = 0;
	private allocatedWidth = PANEL_WIDTH;
	private maxHeight = 0;
	private configured = false;
	private width = PANEL_WIDTH;
	private listId: string | undefined;
	private goalExpanded = false;
	private readonly expandedItems = new Set<string>();
	// Building the body is the expensive part: every item is cleaned, wrapped,
	// and painted, and wheel events, renders, and repositioning all need the
	// result. store.read() returns the same object until a commit replaces it,
	// so (state, width, theme, locale) is a sound key while fold state is
	// unchanged. Toggling a section invalidates the cache; scrolling only moves
	// the viewport over these cached lines instead of rebuilding them.
	private bodyCache:
		| { state: ListState | undefined; width: number; theme: Theme; locale: string; lines: string[] }
		| undefined;

	constructor(
		readState: (listNumber?: number) => ListState | undefined,
		theme: () => Theme,
		readCount?: () => number,
		private readonly onClose?: () => void,
	) {
		this.readState = readState;
		this.theme = theme;
		// Existing callers without history still expose zero or one checklist.
		this.readCount = readCount ?? (() => this.readState() ? 1 : 0);
	}

	/** Remember the allocated frame and return the height render() will use. */
	configure(width: number, maxHeight: number): number {
		this.configured = true;
		this.allocatedWidth = columns(width);
		this.maxHeight = columns(maxHeight);
		this.width = this.allocatedWidth;
		return this.measure().height;
	}

	invalidate(): void {
		// Drop the cached body lines. Scroll belongs to the list the user is
		// reading, so a theme change must not send them back to the top.
		this.bodyCache = undefined;
	}

	/** Reset content presentation without changing the selected checklist. */
	resetView(): void {
		this.goalExpanded = false;
		this.expandedItems.clear();
		this.view.reset();
		this.invalidate();
	}

	/** Start each popup visit at the newest checklist, fully folded. */
	resetNavigation(): void {
		this.historyFocused = false;
		this.historyNumber = undefined;
		this.resetView();
	}

	render(width: number): string[] {
		const given = columns(width);
		const used = this.configured ? Math.min(this.allocatedWidth, given) : given;
		return this.layout(used);
	}

	handleInput(data: string): void {
		if (!this.focused || isKeyRelease(data) || data.includes("\x1b[200~")) return;
		const key = readPanelNavigation(data);
		if (key === "cancel") {
			this.onClose?.();
			return;
		}
		if (!key) {
			const tab = getKeybindings().matches(data, "tui.input.tab") || matchesKey(data, Key.shift("tab"));
			if (tab && !isKeyRepeat(data)) this.historyFocused = !this.historyFocused;
			return;
		}

		// Keys can arrive together, before Pi paints a fold or history change.
		this.measure();
		if (this.historyFocused) {
			if (key === "left") this.selectList(-1);
			if (key === "right") this.selectList(1);
			return;
		}
		switch (key) {
			case "up": this.view.move(-1); break;
			case "down": this.view.move(1); break;
			case "home":
			case "end": this.view.jump(key); break;
			case "pageUp": this.view.page(-1); break;
			case "pageDown": this.view.page(1); break;
			case "left": this.fold(false); break;
			case "right": this.fold(true); break;
			case "confirm": this.fold(); break;
		}
	}

	private fold(expand?: boolean): void {
		const section = this.view.selected;
		if (!section) return;
		const { id } = section;
		const expanded = id === undefined ? this.goalExpanded : this.expandedItems.has(id);
		if (expand === expanded) return;
		if (id === undefined) this.goalExpanded = !expanded;
		else if (expanded) this.expandedItems.delete(id);
		else this.expandedItems.add(id);
		this.invalidate();
		if (this.focused) {
			this.measure();
			this.view.reveal();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.measure();
			this.view.scroll(Math.trunc(event.wheelDelta ?? 0));
			// Non-modal: consume the wheel so the transcript behind the panel
			// does not move, but do not take the editor's keyboard focus.
			return { handled: true, focus: false, render: true };
		}
		if (event.type === "click") {
			if (event.button === "left" && !event.shift && !event.alt && !event.ctrl) {
				if (hitsPopupClose(this.width, event)) {
					// The host checks the visit on press. After a fast reopen Pi may
					// count a new press on the same cell as a second click.
					this.onClose?.();
					return { handled: true, focus: false, render: false };
				}
				const { height, viewport } = this.measure();
				// Navigation stays on the bottom border as the panel grows or shrinks.
				if (height >= 2 && event.y === height - 1) {
					return { handled: true, focus: false, render: this.navigate(event.x) };
				}
				// Arrows accept rapid repeated clicks; body folds remain single-click only.
				if ((event.clickCount ?? 1) !== 1) {
					return { handled: true, focus: false, render: false };
				}
				const inside = event.x > 0 && event.x < this.width - 1 &&
					event.y > 0 && event.y <= viewport;
				if (inside && this.view.selectHeading(event.y - 1)) {
					this.historyFocused = false;
					this.fold();
					return { handled: true, focus: false, render: true };
				}
			}
			// Inert borders, details, and modified clicks neither dismiss nor focus it.
			return { handled: true, focus: false, render: false };
		}
		// press / drag / release / move stay with the renderer so a drag can
		// select the text. Swallowing them would cancel that gesture.
		return undefined;
	}

	private paint(color: Ink, text: string): string {
		return this.theme().fg(color, text);
	}

	private readSelected(): ListState | undefined {
		this.listCount = columns(this.readCount());
		// A restored session can have fewer lists. If the pinned number is no
		// longer historical, return to the latest rather than an invalid entry.
		if (this.historyNumber !== undefined && this.historyNumber >= this.listCount) {
			this.historyNumber = undefined;
		}
		const state = this.readState(this.historyNumber);
		this.sync(state);
		return state;
	}

	private sync(state: ListState | undefined): void {
		const id = state?.id;
		if (id === this.listId) return;
		this.listId = id;
		// Sync resets folds, not navigation: a historical read must stay pinned.
		this.resetView();
	}

	private navigationButtonWidth(width: number): number {
		// Keep both controls in a narrow popup; extremely small direct renders
		// retain the original clipped border instead of overlapping the buttons.
		if (width < 8) return 0;
		return width >= 14 ? 3 : 1;
	}

	private navigate(x: number): boolean {
		const buttonWidth = this.navigationButtonWidth(this.width);
		if (buttonWidth === 0) return false;
		// Match bottom(): both buttons are right-aligned with one border cell between them.
		const nextStart = this.width - buttonWidth - 1;
		const previousStart = nextStart - buttonWidth - 1;
		const direction = x >= previousStart && x < previousStart + buttonWidth
			? -1
			: x >= nextStart && x < nextStart + buttonWidth ? 1 : 0;
		if (direction === 0 || !this.selectList(direction)) return false;
		this.historyFocused = true;
		return true;
	}

	private selectList(direction: -1 | 1): boolean {
		const number = (this.historyNumber ?? this.listCount) + direction;
		if (number < 1 || number > this.listCount) return false;
		this.historyNumber = number === this.listCount ? undefined : number;
		this.resetView();
		return true;
	}

	private frame(bodyLength: number): { height: number; viewport: number } {
		if (this.width <= 0) return { height: 0, viewport: 0 };
		const natural = bodyLength + 2;
		const cap = this.configured ? this.maxHeight : natural;
		const height = Math.min(natural, Math.max(0, cap));
		const viewport = height >= 2 ? height - 2 : 0;
		return { height, viewport };
	}

	private measure() {
		const state = this.readSelected();
		const body = this.width > 2 ? this.body(state, this.width - 2) : [];
		const frame = this.frame(body.length);
		this.view.resize(body.length, frame.viewport, this.focused);
		return { state, body, ...frame };
	}

	private layout(width: number): string[] {
		this.width = width;
		const frame = this.measure();
		const { state, body } = frame;
		if (frame.height <= 0) return [];
		if (frame.height === 1) return [this.seal(this.top(state, width), width, box.topRight)];

		const visible = body.slice(this.view.offset, this.view.offset + frame.viewport);
		const marker = this.focused && !this.historyFocused ? this.view.marker : -1;
		while (visible.length < frame.viewport) visible.push("");
		const lines = [
			this.top(state, width),
			...visible.map((line, index) => this.row(line, width, index === marker)),
			this.bottom(body.length, frame.viewport, width),
		];
		return lines.map((line, index) => {
			const right = index === 0 ? box.topRight : index === lines.length - 1 ? box.bottomRight : box.side;
			return this.seal(line, width, right);
		});
	}

	private body(state: ListState | undefined, width: number): string[] {
		const theme = this.theme();
		const locale = getLocale();
		const cached = this.bodyCache;
		if (
			cached &&
			cached.state === state &&
			cached.width === width &&
			cached.theme === theme &&
			cached.locale === locale
		) {
			return cached.lines;
		}
		const sections: ListSection[] = [];
		const lines = this.bodyLines(state, width, sections);
		this.view.setSections(sections);
		this.bodyCache = { state, width, theme, locale, lines };
		return lines;
	}

	private bodyLines(state: ListState | undefined, inner: number, sections: ListSection[]): string[] {
		if (!state) return this.wrapped(t("list.empty"), inner, "dim");

		const lines: string[] = [];
		if (state.title.trim().length > 0) {
			lines.push(...this.wrapped(state.title, inner, "text"));
			lines.push("");
		}
		const goalTitle = this.wrapped(
			`${this.goalExpanded ? "▾" : "▸"} ${t("list.goal")}`,
			inner,
			"accent",
		);
		const start = lines.length;
		lines.push(...goalTitle);
		// Folding is presentation-only: expanding still wraps the complete goal.
		if (this.goalExpanded) {
			lines.push(...this.wrapped(
				state.goal ?? t("list.goalMissing"),
				inner,
				state.goal === undefined ? "warning" : "muted",
			));
		}
		sections.push({ start, titleEnd: start + goalTitle.length, end: lines.length });
		lines.push("");
		if (state.items.length === 0) {
			lines.push(...this.wrapped(t("list.empty"), inner, "dim"));
			return lines;
		}

		const completion = new Map(state.items.map(item => [item.id, item.done] as const));
		let index = 0;
		for (const item of itemsInDisplayOrder(state.items)) {
			if (index > 0) lines.push("");
			const start = lines.length;
			const { lines: content, titleRows } = this.itemLines(state, item, inner, completion);
			lines.push(...content);
			sections.push({ id: item.id, start, titleEnd: start + titleRows, end: lines.length });
			index += 1;
		}
		return lines;
	}

	private wrapped(text: string, width: number, color: Ink): string[] {
		return wrapColumns(text, width).map(line => this.paint(color, line));
	}

	private itemLines(
		state: ListState,
		item: ListItem,
		inner: number,
		completion: ReadonlyMap<string, boolean>,
	): { lines: string[]; titleRows: number } {
		const expanded = this.expandedItems.has(item.id);
		const disclosure = this.paint("dim", expanded ? "▾" : "▸");
		const mark = item.done ? "[x]" : "[ ]";
		const prefix = `${disclosure} ${this.paint(item.done ? "dim" : "success", mark)} `;
		const gutter = visibleWidth(prefix);
		// The stable id stays visible, including on a struck completed row.
		// Numbering is not implied by order, so the id is not optional chrome.
		const lines = this.hanging(prefix, `${item.id} ${item.title}`, inner, line =>
			item.done
				? `${STRIKE_ON}${this.paint("dim", line)}${STRIKE_OFF}`
				: this.paint("text", line),
		);

		const titleRows = lines.length;
		if (!expanded) return { lines, titleRows };

		// Completed descriptions stay in full. They are dimmed, not struck
		// through, and blank paragraphs are real rows.
		if (item.description.length > 0) {
			lines.push(...this.indented(
				gutter,
				item.description,
				inner,
				line => this.paint(item.done ? "dim" : "muted", line),
			));
		}

		// The full dependency list stays visible after a prerequisite is done.
		// blockedBy is only the ones that are still open.
		if (item.dependsOn.length > 0) {
			lines.push(...this.indented(
				gutter,
				t("list.dependencies", { ids: item.dependsOn.join(", ") }),
				inner,
				line => this.paint("dim", line),
			));
		}
		const waiting = blockedBy(state, item, completion);
		if (waiting.length > 0) {
			lines.push(...this.indented(
				gutter,
				t("list.waiting", { ids: waiting.join(", ") }),
				inner,
				line => this.paint("warning", line),
			));
		}
		return { lines, titleRows };
	}

	private hanging(
		prefix: string,
		text: string,
		inner: number,
		paint: (line: string) => string,
	): string[] {
		if (inner <= 0) return [];
		const gutter = visibleWidth(prefix);
		// Leave room for a double-width glyph even when the status prefix
		// needs a line of its own on a narrow terminal.
		if (inner - gutter < 2) {
			return [truncateToWidth(prefix, inner, ""), ...wrapColumns(text, inner).map(paint)];
		}
		const wrapped = wrapColumns(text, inner - gutter);
		const content = wrapped.length > 0 ? wrapped : [""];
		const hang = " ".repeat(gutter);
		return content.map((line, index) => (index === 0 ? prefix : hang) + paint(line));
	}

	private indented(
		gutter: number,
		text: string,
		inner: number,
		paint: (line: string) => string,
	): string[] {
		if (inner <= 0) return [];
		const indent = inner - gutter < 2 ? 0 : gutter;
		const hang = " ".repeat(indent);
		return wrapColumns(text, inner - indent).map(line => hang + paint(line));
	}

	private top(state: ListState | undefined, width: number): string {
		const items = state?.items ?? [];
		const done = items.filter(item => item.done).length;
		const progress = t("list.progress", { done, total: items.length });
		const number = this.historyNumber ?? this.listCount;
		const current = this.historyNumber === undefined;
		const status = t(current ? "list.current" : "list.history");
		const shortStatus = t(current ? "list.currentShort" : "list.historyShort");
		const numbered = `#${number}`;
		const total = `#${number}/${this.listCount}`;
		const room = popupCloseStart(width) - 1;
		// Prefer full metadata, then drop progress and shorten the identity.
		// Number and status take priority over decoration in narrow terminals.
		const labels = this.listCount > 0
			? [
				` list ${total} ${status} ${progress} `,
				` list ${total} ${status} `,
				` list ${numbered} ${status} `,
				` ${numbered} ${status} `,
				`${numbered}${shortStatus}`,
			]
			: [` list ${progress} `, " list ", "list"];
		const label = labels.find(text => visibleWidth(text) <= room) ?? labels[labels.length - 1]!;
		return popupBorder(this.theme(), width, "top", label);
	}

	private bottom(total: number, viewport: number, width: number): string {
		const label = viewport > 0 && total > viewport
			? ` ${t("list.scroll", {
				start: this.view.offset + 1,
				end: this.view.offset + viewport,
				total,
			})} `
			: "";
		const buttonWidth = this.navigationButtonWidth(width);
		if (buttonWidth === 0) return popupBorder(this.theme(), width, "bottom", label);

		const number = this.historyNumber ?? this.listCount;
		const previous = buttonWidth === 3 ? "[‹]" : "‹";
		const next = buttonWidth === 3 ? "[›]" : "›";
		// Prefix the group without shifting either right-aligned hit target.
		const marker = this.focused && this.historyFocused ? this.paint("accent", "❯") : "";
		const controls = marker + this.paint(number > 1 ? box.labelColor : "dim", previous) +
			this.paint(box.color, box.horizontal) +
			this.paint(number < this.listCount ? box.labelColor : "dim", next);
		return popupBorder(this.theme(), width, "bottom", label, { controls });
	}

	private row(content: string, width: number, selected: boolean): string {
		if (width <= 0) return "";
		const side = this.paint(box.color, box.side);
		if (width === 1) return side;
		const inner = width - 2;
		const text = truncateToWidth(content, inner, "");
		const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
		const left = selected ? this.paint("accent", "❯") : side;
		return left + text + pad + side;
	}

	// The right border is the last column even when the content was wider
	// than the allocated frame. A wide character is not allowed to stick out.
	private seal(line: string, width: number, right: string): string {
		if (width <= 0) return "";
		const measured = visibleWidth(line);
		if (measured === width) return line;
		if (measured < width) return line + " ".repeat(width - measured);
		const edge = this.paint(box.color, right);
		const room = Math.max(0, width - visibleWidth(edge));
		const kept = truncateToWidth(line, room, "");
		const pad = " ".repeat(Math.max(0, room - visibleWidth(kept)));
		return kept + pad + edge;
	}
}
