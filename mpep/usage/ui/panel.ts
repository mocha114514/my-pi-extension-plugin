import type { Theme } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n/index.ts";
import { readPanelNavigation } from "../../shared/interaction/navigation.ts";
import { panelFrame as box } from "../../shared/panel-frame.ts";
import type {
	Component,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	ScrollView,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ModelTarget } from "../pricing/prices.ts";
import {
	buildReport,
	columns,
	type HeaderCell,
	type ModelCell,
	type ModelStop,
	type ReportSource,
	type SortColumn,
	type SortOrder,
} from "./table.ts";

type PanelKey = "tui.input.tab" | "tui.altScreen.top" | "tui.altScreen.bottom";

export interface PanelOptions {
	source: ReportSource;
	days: number;
	theme: Theme;
	modelOrder: readonly string[];
	rows(): number;
	redraw(): void;
	close(): void;
	editPrice?(target: ModelTarget): void;
	matches(data: string, action: PanelKey): boolean;
}

export class UsagePanel implements Component {
	private readonly options: PanelOptions;
	private readonly scroll: ScrollView;
	private body: string[] = [];
	private cells: HeaderCell[] = [];
	private models: ModelCell[] = [];
	private sort: SortOrder | undefined;
	private columnIndex = 0;
	private bodyFocused = false;
	private stops: ModelStop[] = [];
	private modelIndex = -1;
	private layoutDirty = false;
	private hovered: SortColumn | undefined;
	private hoveredModel: string | undefined;
	private renderedWidth = 0;
	private renderedHeight = 0;
	private bodyCount = 0;

	constructor(options: PanelOptions) {
		this.options = options;
		this.scroll = new ScrollView(
			{ invalidate() {}, render: () => this.body },
			{ overscroll: "contain" },
		);
	}

	invalidate(): void {
		this.layoutDirty = true;
	}

	handleInput(data: string): void {
		if (isKeyRelease(data) || data.includes("\x1b[200~")) return;
		const key = readPanelNavigation(data);
		if (key === "cancel") return this.options.close();
		const matches = (action: PanelKey) => this.options.matches(data, action);
		const tab = matches("tui.input.tab") || matchesKey(data, Key.shift("tab"));
		const top = matches("tui.altScreen.top");
		const bottom = matches("tui.altScreen.bottom");
		if (!key && !top && !bottom && (!tab || isKeyRepeat(data))) return;

		// A sort or a completed scan can change every target before the next paint.
		if (this.layoutDirty && this.renderedWidth) this.render(this.renderedWidth);
		this.hovered = undefined;
		this.hoveredModel = undefined;
		if (key === "confirm") {
			if (!this.bodyFocused) this.sortBy(columns[this.columnIndex].key);
			else {
				const stop = this.stops[this.modelIndex];
				if (stop) this.options.editPrice?.(stop.target);
			}
		} else if (key === "left" || key === "right") {
			this.bodyFocused = false;
			const step = key === "left" ? -1 : 1;
			this.columnIndex = (this.columnIndex + step + columns.length) % columns.length;
		} else if (key === "up" || key === "down") {
			this.moveModel(key === "up" ? -1 : 1);
		} else if (key === "pageUp" || key === "pageDown") {
			this.bodyFocused = true;
			this.scrollBy((key === "pageUp" ? -1 : 1) * this.bodyCount);
		} else if (key === "home" || key === "end" || top || bottom) {
			const start = key === "home" || top;
			this.bodyFocused = true;
			if (start) this.scroll.scrollToStart();
			else this.scroll.scrollToEnd();
			this.modelIndex = start ? 0 : this.stops.length - 1;
			// Pi's viewport shortcuts also reach trailing diagnostics beyond the last model.
			if (top || bottom) this.selectVisible();
		} else if (tab) {
			if (this.bodyFocused) this.bodyFocused = false;
			else this.focusModels();
		}
		this.revealModel();
		this.options.redraw();
	}

	private sortBy(column: SortColumn): void {
		this.columnIndex = columns.findIndex((item) => item.key === column);
		this.sort = {
			column,
			descending: this.sort?.column !== column || !this.sort.descending,
		};
		this.bodyFocused = false;
		this.modelIndex = -1;
		this.hoveredModel = undefined;
		this.scroll.scrollToStart();
		this.invalidate();
	}

	private selectVisible(): void {
		const top = this.scroll.scrollTop;
		const visible = (stop: ModelStop) => stop.y >= top && stop.y < top + this.bodyCount;
		const current = this.stops[this.modelIndex];
		if (!current || !visible(current)) this.modelIndex = this.stops.findIndex(visible);
	}

	private scrollBy(lines: number): void {
		this.scroll.scrollBy(lines);
		// Paging and the wheel can land entirely inside a wrapped row or warning.
		// Never leave Enter bound to a model whose name has scrolled offscreen.
		this.selectVisible();
	}

	private focusModels(): void {
		this.bodyFocused = true;
		this.selectVisible();
		if (this.modelIndex < 0) {
			this.modelIndex = this.stops.findIndex((stop) => stop.y >= this.scroll.scrollTop);
			if (this.modelIndex < 0) this.modelIndex = this.stops.length - 1;
		}
	}

	private moveModel(step: -1 | 1): void {
		if (!this.stops.length) {
			this.bodyFocused = true;
			this.scrollBy(step);
		} else if (!this.bodyFocused) {
			if (step > 0) this.focusModels();
			else this.scrollBy(-1);
		} else if (this.modelIndex < 0) {
			this.scrollBy(step);
		} else if (this.modelIndex + step < 0) {
			this.bodyFocused = false;
		} else if (this.modelIndex + step >= this.stops.length) {
			this.scrollBy(1);
		} else {
			this.modelIndex += step;
		}
	}

	private revealModel(): void {
		const stop = this.stops[this.modelIndex];
		if (!this.bodyFocused || !stop || !this.bodyCount) return;
		if (stop.y < this.scroll.scrollTop) this.scroll.scrollTo(stop.y);
		else if (stop.y >= this.scroll.scrollTop + this.bodyCount)
			this.scroll.scrollTo(stop.y - this.bodyCount + 1);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (
			event.x < 0 ||
			event.x >= this.renderedWidth ||
			event.y < 0 ||
			event.y >= this.renderedHeight
		)
			return undefined;
		if (event.type === "wheel") {
			this.hoveredModel = undefined;
			this.scrollBy(event.wheelDelta ?? 0);
			return { handled: true, render: true };
		}
		const cell = this.cells.find(
			(cell) =>
				event.y === cell.y &&
				event.x >= cell.x &&
				event.x < cell.x + cell.width,
		);
		const model = this.models.find(
			(cell) =>
				event.y === cell.y &&
				event.x >= cell.x &&
				event.x < cell.x + cell.width,
		);
		if (event.type === "move") {
			const modelKey = model ? `${model.provider}/${model.model}` : undefined;
			if (this.hovered === cell?.column && this.hoveredModel === modelKey)
				return { handled: true };
			this.hovered = cell?.column;
			this.hoveredModel = modelKey;
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left" && cell) {
			this.sortBy(cell.column);
			this.options.redraw();
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left" && model) {
			this.modelIndex = model.stopIndex;
			this.bodyFocused = true;
			this.options.editPrice?.(this.stops[this.modelIndex].target);
		}
		return { handled: true };
	}

	render(width: number): string[] {
		if (width !== this.renderedWidth) this.hoveredModel = undefined;
		this.layoutDirty = false;
		this.renderedWidth = width;
		this.cells = [];
		this.models = [];
		if (width < 6) {
			this.stops = [];
			return [" ".repeat(Math.max(0, width))];
		}
		const { source, days, theme, modelOrder } = this.options;
		const inner = width - 4;
		const view = buildReport(
			source,
			days,
			theme,
			inner,
			modelOrder,
			this.sort,
			this.hovered,
			this.hoveredModel,
			this.bodyFocused ? undefined : columns[this.columnIndex].key,
		);
		const maxHeight = Math.max(
			3,
			Math.min(Math.floor(this.options.rows() * 0.8), this.options.rows() - 2),
		);
		// Keep the chosen column in the header window even on short, narrow screens.
		const showDivider = maxHeight >= 5;
		const headerCount = maxHeight === 3 && this.bodyFocused ? 0 : Math.max(1, maxHeight - 4);
		const headerStart = Math.max(0, view.cells[this.columnIndex].y + 1 - headerCount);
		const headers = view.headers.slice(headerStart, headerStart + headerCount);
		const status = maxHeight >= headers.length + 7 ? [view.status] : [];
		const topCount = 1 + status.length + headers.length + Number(showDivider);
		const remaining = maxHeight - topCount - 1;
		const total = remaining >= view.total.length + 3 ? view.total : [];
		const footer =
			remaining >= total.length + 5
				? view.footers.slice(0, Math.min(2, remaining - total.length - 4))
				: [];
		const bottomCount =
			(total.length ? total.length + 1 : 0) + footer.length + 1;
		this.body = view.body;
		this.bodyCount = Math.max(
			0,
			Math.min(this.body.length, maxHeight - topCount - bottomCount),
		);
		this.scroll.updateLayout(this.body.length, this.bodyCount, () =>
			this.options.redraw(),
		);
		const firstResults = !this.stops.length && view.stops.length > 0;
		this.stops = view.stops;
		if (this.bodyFocused && firstResults) this.selectVisible();
		this.revealModel();
		this.models = view.models
			.filter(
				(cell) =>
					cell.y >= this.scroll.scrollTop &&
					cell.y < this.scroll.scrollTop + this.bodyCount,
			)
			.map((cell) => ({
				...cell,
				x: cell.x + 2,
				y: cell.y - this.scroll.scrollTop + topCount,
			}));
		this.cells = view.cells
			.filter((cell) => cell.y >= headerStart && cell.y < headerStart + headers.length)
			.map((cell) => ({
				...cell,
				x: cell.x + 2,
				y: cell.y - headerStart + 1 + status.length,
			}));
		// Short panels omit the status row. Keep the warning pinned without moving click targets.
		const title = !status.length && source.state.incomplete && source.error === undefined
			? view.status
			: t("usage.title", { period: days ? t("usage.recentDays", { days }) : t("usage.allHistory") });
		const label = truncateToWidth(
			` ${title} `,
			width - 2,
			"",
		);
		const border = (text: string) => theme.fg(box.color, text);
		const side = border(box.side);
		const top = border(box.top(label + box.line(width - 2 - visibleWidth(label))));
		const rule = box.line(width - 2);
		const divider = border(box.divider(rule));
		const bottom = border(box.bottom(rule));
		const frame = (line: string, right = side, selected = false) => {
			const text = truncateToWidth(line, inner, "\u2026");
			const marker = selected ? theme.fg("accent", "❯") : " ";
			return `${side}${marker}${text}${" ".repeat(inner - visibleWidth(text))} ${right}`;
		};
		const visible = this.scroll
			.render(inner)
			.slice(this.scroll.scrollTop, this.scroll.scrollTop + this.bodyCount);
		const thumbSize = Math.max(
			1,
			Math.floor((this.bodyCount * this.bodyCount) / this.body.length),
		);
		const maxScroll = this.body.length - this.bodyCount;
		const thumbTop =
			maxScroll > 0
				? Math.round(
						(this.scroll.scrollTop / maxScroll) * (this.bodyCount - thumbSize),
					)
				: 0;
		const lines = [
			top,
			...status.map((line) => frame(line)),
			...headers.map((line) => frame(line)),
			...(showDivider ? [divider] : []),
			...visible.map((line, index) =>
				frame(
					line,
					maxScroll > 0 && index >= thumbTop && index < thumbTop + thumbSize
						? theme.fg("accent", "\u2503")
						: undefined,
					this.bodyFocused && this.stops[this.modelIndex]?.y === this.scroll.scrollTop + index,
				),
			),
			...(total.length ? [divider, ...total.map((line) => frame(line))] : []),
			...footer.map((line) => frame(theme.fg("dim", line))),
			bottom,
		];
		this.renderedHeight = lines.length;
		return lines;
	}
}
