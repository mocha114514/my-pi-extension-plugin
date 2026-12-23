import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	decodePrintableKey,
	getKeybindings,
	Input,
	isKeyRepeat,
	Key,
	matchesKey,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { AskCard } from "../shared/ask.ts";
import { t } from "../shared/i18n/index.ts";
import { panelFrame as box } from "../shared/panel-frame.ts";

interface PanelHost {
	theme(): Theme;
	key?: string;
	close(): void;
	confirm(questionId: string, answer: string): boolean;
}

// An option can occupy multiple rows. Keep its index on every wrapped line so
// hit testing, wheel scrolling and keyboard navigation all use the same layout.
interface Row {
	text: string;
	choice?: number;
	first?: boolean;
}

function optionName(index: number): string {
	let name = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
		name = String.fromCharCode(65 + (n - 1) % 26) + name;
	}
	return name;
}

function wrap(text: string, width: number): string[] {
	const plain = stripTerminalSequences(text)
		.split(/\r\n?|\n/)
		.map(replaceControlCharacters)
		.join("\n");
	return wrapTextWithAnsi(plain, width);
}

/** Only the current draft belongs to the UI. The core owns the queue and all confirmed answers. */
export class AskPanel implements Component, Focusable {
	private card?: AskCard;
	private input = new Input();
	private count = 0;
	private selected = -1;
	private submitted = false;
	private hasFocus = false;
	private offset = 0;
	private reveal = false;
	private pageSize = 1;
	private rows: Row[] = [];
	private layoutWidth = 0;
	private confirmStart = 0;
	private painted = false;
	maxHeight = 0;

	constructor(private readonly host: PanelHost) {}

	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		this.hasFocus = value;
		this.input.focused = value && this.custom;
	}

	private get custom(): boolean {
		return !!this.card && this.selected === this.card.options.length;
	}

	update(card: AskCard | undefined, count: number): void {
		this.count = count;
		// Appending a question must not reset the active choice, text cursor or scroll position.
		if (card?.questionId === this.card?.questionId) return;
		this.card = card;
		this.input = new Input(); // Never carry undo/kill history to the next question.
		this.selected = card?.options.length === 0 ? 0 : -1;
		this.input.focused = this.focused && this.custom;
		this.offset = 0;
		this.reveal = false;
		this.submitted = false;
		this.invalidate();
	}

	invalidate(): void {
		this.layoutWidth = 0;
		this.painted = false;
	}

	private select(index: number, reveal: boolean): void {
		this.selected = index;
		this.reveal = reveal;
		this.input.focused = this.focused && this.custom;
	}

	private get answer(): string | undefined {
		const value = this.custom ? this.input.getValue() : this.card?.options[this.selected];
		return value?.trim() ? value : undefined;
	}

	private submit(): void {
		const answer = this.answer;
		if (!this.card || !answer || this.submitted) return;
		// The callback can synchronously call changed() and replace the entire card.
		this.submitted = true;
		if (!this.host.confirm(this.card.questionId, answer)) this.submitted = false;
	}

	private scroll(delta: number): void {
		this.reveal = false;
		this.offset = Math.max(0, Math.min(this.offset + delta, this.rows.length - this.pageSize));
	}

	handleInput(data: string): void {
		if (!this.focused) return;
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) return this.host.close();
		if (!this.card || this.submitted) return;
		if (kb.matches(data, "tui.select.pageUp")) return this.scroll(-this.pageSize);
		if (kb.matches(data, "tui.select.pageDown")) return this.scroll(this.pageSize);
		if (kb.matches(data, "tui.select.confirm") || data === "\n") {
			if (!isKeyRepeat(data)) this.submit();
			return;
		}

		const previous = kb.matches(data, "tui.select.up") || matchesKey(data, Key.shift("tab"));
		if (previous || kb.matches(data, "tui.select.down") || kb.matches(data, "tui.input.tab")) {
			const size = this.card.options.length + 1;
			const start = this.selected < 0 && previous ? 0 : this.selected;
			return this.select((start + (previous ? -1 : 1) + size) % size, true);
		}
		if (this.custom) {
			// Letters, editing keys, IME commits and bracketed paste belong to the child input here.
			this.reveal = true;
			this.input.handleInput(data);
			return;
		}
		const key = decodePrintableKey(data) ?? data;
		if (/^[a-z]$/i.test(key)) {
			const index = key.toUpperCase().charCodeAt(0) - 65;
			if (index < this.card.options.length) this.select(index, true);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.painted) return undefined;
		if (event.type === "wheel") {
			this.scroll(Math.trunc(event.wheelDelta ?? 0));
			return { handled: true, render: true };
		}
		if (event.button !== "left" || event.ctrl || event.alt || event.shift) return undefined;
		const { x, y, width, height } = event;
		const inside = x > 0 && x < width - 1;
		const close = inside && y === 0 && x >= width - 4;
		const confirm = inside && y === height - 1 && x >= this.confirmStart && !!this.card;
		const row = inside && y > 0 && y < height - 1 ? this.rows[this.offset + y - 1] : undefined;
		if (!close && !confirm && row?.choice === undefined) return undefined;
		if (event.type === "press") {
			if (this.card && row?.choice === this.card.options.length) {
				// The input starts after the frame and the two-cell selection marker.
				this.input.handleMouse({ ...event, x: x - 3, y: 0, width: width - 4, height: 1 });
			}
			return { handled: true, capture: true, focus: row?.choice !== undefined };
		}
		if (event.type !== "click") return undefined;
		if (close) this.host.close();
		else if (confirm) {
			if ((event.clickCount ?? 1) === 1) this.submit();
		} else if (row?.choice !== undefined) {
			this.select(row.choice, false);
			return { handled: true, focus: true };
		}
		// Never refocus a panel that a synchronous confirmation may already have closed.
		return { handled: true };
	}

	private layout(width: number): void {
		if (width === this.layoutWidth) return;
		this.layoutWidth = width;
		const card = this.card;
		if (!card) {
			this.rows = [{ text: t("ask.panel.empty") }];
			return;
		}
		this.rows = wrap(card.question, width - 2).map(text => ({ text }));
		card.options.forEach((option, choice) => {
			const label = `${optionName(choice)}. `;
			const lines = wrap(option, Math.max(1, width - 2 - label.length));
			lines.forEach((line, index) => {
				const prefix = index === 0 ? label : " ".repeat(label.length);
				this.rows.push({ text: prefix + line, choice, first: index === 0 });
			});
		});
		this.rows.push({ text: "", choice: card.options.length, first: true });
	}

	render(width: number): string[] {
		this.painted = false;
		if (width < 10 || this.maxHeight < 3) return [];
		const theme = this.host.theme();
		const inner = width - 2;
		this.layout(inner);
		this.pageSize = Math.min(this.rows.length, this.maxHeight - 2);
		if (this.reveal) {
			const target = this.rows.findIndex(row => row.choice === this.selected);
			if (target < this.offset) this.offset = target;
			if (target >= this.offset + this.pageSize) this.offset = target - this.pageSize + 1;
		}
		this.scroll(0);

		const border = (s: string) => theme.fg(box.color, s);
		const side = border(box.side);
		const fit = (s: string, size: number, fill = " ") => {
			const clipped = truncateToWidth(s, size, "");
			return clipped + fill.repeat(Math.max(0, size - visibleWidth(clipped)));
		};
		const progress = this.rows.length > this.pageSize
			? ` ${this.offset + 1}–${this.offset + this.pageSize}/${this.rows.length} ` : "";
		const title = this.count ? ` ask ${this.count} ` : " ask ";
		const header = fit(title + progress, inner - 3, box.horizontal);
		const lines = [border(box.top(`${header} × `))];
		for (const row of this.rows.slice(this.offset, this.offset + this.pageSize)) {
			let text = ` ${row.text}`;
			if (row.choice !== undefined) {
				const selected = this.selected === row.choice;
				const marker = !row.first ? "  " : selected ? "● " : "○ ";
				let content = row.text;
				if (row.choice === this.card?.options.length) {
					content = this.input.focused
						? this.input.render(inner - 2)[0]
						: `> ${this.input.getValue() || t("ask.panel.custom")}`;
				}
				text = theme.fg(selected ? "accent" : "muted", marker + content);
			}
			lines.push(side + fit(text, inner) + side);
		}

		const hint = !this.focused && this.host.key
			? t("ask.panel.focus", { key: this.host.key })
			: t(this.card ? "ask.panel.keys" : "ask.panel.close");
		const button = this.card ? `[ ${t("ask.panel.confirm")} ]` : "";
		const action = visibleWidth(button) <= inner ? button : "[↵]";
		this.confirmStart = width - 1 - visibleWidth(action);
		const footer = fit(` ${hint} `, this.confirmStart - 1, box.horizontal);
		if (action) {
			const confirm = theme.fg(this.answer ? "accent" : "dim", action);
			lines.push(border(box.bottomLeft + footer) + confirm + border(box.bottomRight));
		} else {
			lines.push(border(box.bottom(footer)));
		}
		this.painted = true;
		return lines;
	}
}
