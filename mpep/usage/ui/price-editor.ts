import type { Theme } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n/index.ts";
import { panelFrame as box } from "../../shared/panel-frame.ts";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	stripTerminalSequences,
	Text,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	type ModelTarget,
	type PriceActions,
	type PriceDraft,
	type PriceNotice,
	type Prices,
	parsePrice,
	priceFields,
} from "../pricing/prices.ts";

export const historyPriceNotice = () => t("price.historyNotice");
type PriceKey =
	| "tui.select.cancel"
	| "tui.input.tab"
	| "tui.select.up"
	| "tui.select.down"
	| "tui.select.pageUp"
	| "tui.select.pageDown"
	| "tui.input.submit";
interface EditorOptions {
	target: ModelTarget;
	actions: PriceActions;
	theme: Theme;
	rows(): number;
	matches(data: string, key: PriceKey): boolean;
	redraw(): void;
	close(): void;
}

export class PriceEditor implements Component, Focusable {
	private readonly options: EditorOptions;
	private readonly inputs = priceFields.map(() => new Input());
	private active = 0;
	private isFocused = false;
	private draft?: PriceDraft;
	private receipt?: PriceNotice;
	private disposed = false;
	private saving = false;
	private error = "";
	private positions: { x: number; y: number; index: number; width: number }[] =
		[];
	private pending: Promise<void>;
	private scrollOffset = 0;
	private maxScroll = 0;
	private pageHeight = 1;
	private fieldStart = -1;
	private revealField = true;

	constructor(options: EditorOptions) {
		this.options = options;
		this.pending = options.actions
			.load(options.target)
			.then((draft) => {
				this.draft = draft;
				for (const [index, field] of priceFields.entries())
					this.inputs[index].setValue(String(draft.prices[field]));
			})
			.catch((error: unknown) => {
				this.error = error instanceof Error ? error.message : t("price.readFailed");
			})
			.finally(() => {
				if (!this.disposed) options.redraw();
			});
	}

	get focused(): boolean {
		return this.isFocused;
	}
	set focused(value: boolean) {
		this.isFocused = value;
		this.inputs.forEach((input, index) => {
			input.focused = value && index === this.active;
		});
	}
	invalidate(): void {}
	dispose(): void {
		this.disposed = true;
	}
	async settled(): Promise<void> {
		await this.pending;
	}

	private commit(draft: PriceDraft): void {
		const prices = {} as Prices;
		for (const [index, field] of priceFields.entries()) {
			const value = parsePrice(this.inputs[index].getValue());
			if (value === undefined) {
				this.active = index;
				this.focused = this.isFocused;
				this.error = t("price.nonNegative", { field: t(`column.${field}`) });
				this.revealField = true;
				this.options.redraw();
				return;
			}
			prices[field] = value;
		}
		if (priceFields.every((field) => prices[field] === draft.prices[field])) {
			this.options.close();
			return;
		}
		this.saving = true;
		this.error = "";
		this.options.redraw();
		this.pending = this.options.actions
			.save(this.options.target, prices, draft.revision)
			.then((notice) => {
				// Retire the revision before displaying a receipt or closing the overlay.
				this.draft = undefined;
				if (this.disposed) return;
				if (!notice) return this.options.close();
				this.receipt = notice;
				this.scrollOffset = 0;
			}, (error: unknown) => {
				this.error = error instanceof Error ? error.message : t("price.saveFailed");
			})
			.finally(() => {
				this.saving = false;
				if (!this.disposed) this.options.redraw();
			});
	}

	private scrollBy(lines: number): void {
		this.scrollOffset = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + lines));
		this.revealField = false;
		this.options.redraw();
	}

	handleInput(data: string): void {
		// A save may already have replaced the file. Let it settle before
		// accepting another action; cancellation only discards an unsaved draft.
		if (this.saving || this.disposed) return;
		const match = (key: PriceKey) => this.options.matches(data, key);
		if (match("tui.select.cancel")) {
			this.options.close();
			return;
		}
		if (match("tui.select.pageUp")) return this.scrollBy(-this.pageHeight);
		if (match("tui.select.pageDown")) return this.scrollBy(this.pageHeight);
		if (!this.draft) {
			// Receipts and load errors have no input to own the cursor keys.
			if (match("tui.select.up")) this.scrollBy(-1);
			else if (match("tui.select.down")) this.scrollBy(1);
			else if (matchesKey(data, Key.home)) this.scrollBy(-this.maxScroll);
			else if (matchesKey(data, Key.end)) this.scrollBy(this.maxScroll);
			return;
		}
		if (matchesKey(data, Key.ctrl("s"))) {
			this.commit(this.draft);
			return;
		}
		if (
			match("tui.input.tab") ||
			match("tui.select.down") ||
			match("tui.input.submit")
		)
			this.active = (this.active + 1) % this.inputs.length;
		else if (match("tui.select.up") || matchesKey(data, Key.shift("tab")))
			this.active = (this.active + this.inputs.length - 1) % this.inputs.length;
		else this.inputs[this.active].handleInput(data);
		this.focused = this.isFocused;
		this.revealField = true;
		this.options.redraw();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (event.type === "wheel") {
			this.scrollBy(event.wheelDelta ?? 0);
			return { handled: true, render: true };
		}
		if (!this.draft || this.saving) return { handled: true };
		const position = this.positions.find(
			(item) =>
				event.y === item.y && event.x >= 2 && event.x < item.x + item.width,
		);
		if (position && event.button === "left" && event.type === "press") {
			this.active = position.index;
			this.revealField = true;
			this.focused = this.isFocused;
			this.inputs[this.active].handleMouse({
				...event,
				x: Math.max(0, event.x - position.x),
				y: 0,
			});
			return { handled: true, render: true };
		}
		return { handled: true };
	}

	render(width: number): string[] {
		if (width < 6) return [" ".repeat(Math.max(0, width))];
		const { theme, target } = this.options;
		const inner = width - 4;
		const title = truncateToWidth(t("price.title"), width - 2, "");
		const border = (text: string) => theme.fg(box.color, text);
		const side = border(box.side);
		const frame = (line: string) => {
			const display = truncateToWidth(line, inner, "");
			return `${side} ${display}${" ".repeat(inner - visibleWidth(display))} ${side}`;
		};
		const rows = this.options.rows();
		const available = Math.max(1, Math.min(Math.floor(rows * 0.9), rows - 2) - 2);
		if (available !== this.pageHeight) this.revealField = true;
		this.pageHeight = available;
		const panel = (content: readonly string[]) => [
			border(box.top(title + box.line(width - 2 - visibleWidth(title)))),
			...content.slice(this.scrollOffset, this.scrollOffset + available).map(frame),
			border(box.bottom(box.line(width - 2))),
		];
		if (this.receipt) {
			const lines = new Text(theme.fg("warning", t(this.receipt)), 0, 0).render(inner);
			this.maxScroll = Math.max(0, lines.length - available);
			this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
			return panel(lines);
		}
		const name = stripTerminalSequences(
			`${target.provider}/${target.model}`,
		).replace(/[\r\n\t]/g, " ");
		const content = [...new Text(theme.bold(name), 0, 0).render(inner)];
		content.push(theme.fg("dim", "USD / 1M tokens"));
		const status =
			this.error ||
			(this.saving ? t("price.saving") : this.draft ? "" : t("price.reading"));
		if (status)
			content.push(
				...new Text(
					theme.fg(this.error ? "error" : "dim", status),
					0,
					0,
				).render(inner),
			);
		const fieldStart = content.length;
		const prefixWidth = Math.min(11, Math.max(0, inner - 5));
		this.positions = [];
		for (const [index, field] of priceFields.entries()) {
			const fieldLabel = truncateToWidth(t(`column.${field}`), prefixWidth, "");
			const label = fieldLabel + " ".repeat(prefixWidth - visibleWidth(fieldLabel));
			const value = this.draft
				? index === this.active
					? this.inputs[index].render(inner - prefixWidth)[0]
					: `> ${this.inputs[index].getValue()}`
				: "...";
			content.push(
				`${theme.fg(index === this.active ? "accent" : "text", label)}${value}`,
			);
		}
		content.push("");
		content.push(
			...new Text(theme.fg("dim", historyPriceNotice()), 0, 0).render(inner),
		);
		if (this.draft?.tiered)
			content.push(
				...new Text(theme.fg("dim", t("price.tiersPreserved")), 0, 0).render(
					inner,
				),
			);
		this.maxScroll = Math.max(0, content.length - available);
		this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
		// Wrapping the model name or replacing the loading message shifts every input.
		if (this.revealField || fieldStart !== this.fieldStart) {
			this.fieldStart = fieldStart;
			const activeRow = fieldStart + this.active;
			if (activeRow < this.scrollOffset) this.scrollOffset = activeRow;
			if (activeRow >= this.scrollOffset + available)
				this.scrollOffset = activeRow - available + 1;
			this.scrollOffset = Math.min(this.scrollOffset, this.maxScroll);
			this.revealField = false;
		}
		const start = this.scrollOffset;
		for (const [index] of priceFields.entries()) {
			const y = 1 + fieldStart + index - start;
			if (y > 0 && y <= available)
				this.positions.push({
					x: 2 + prefixWidth,
					y,
					index,
					width: inner - prefixWidth,
				});
		}
		return panel(content);
	}
}
