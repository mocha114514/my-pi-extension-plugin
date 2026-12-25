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
import { layoutDraft, pressDraft, type DraftLine } from "./input-layout.ts";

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
	draft?: DraftLine;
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
	private layoutHeight = 0;
	private draftStart = 0;
	private draftDirty = true;
	private caretRow = -1;
	private pressedChoice?: number;
	private confirmStart = 0;
	private painted = false;
	maxHeight = 0;

	constructor(private readonly host: PanelHost) {}

	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		if (value && !this.hasFocus && this.custom) this.reveal = true;
		this.hasFocus = value;
		this.syncInputFocus();
	}

	private get custom(): boolean {
		return !!this.card && this.selected === this.card.options.length;
	}

	update(card: AskCard | undefined, count: number): void {
		this.count = count;
		// Appending a question must not reset the active choice, text cursor or scroll position.
		if (card?.questionId === this.card?.questionId) return;
		this.card = card;
		this.pressedChoice = undefined;
		this.input = new Input(); // Never carry undo/kill history to the next question.
		this.selected = card?.options.length === 0 ? 0 : -1;
		this.input.focused = this.focused && this.custom;
		this.offset = 0;
		this.reveal = this.input.focused;
		this.submitted = false;
		this.invalidate();
	}

	invalidate(): void {
		this.rows = [];
		this.painted = false;
	}

	private select(index: number, reveal: boolean): void {
		this.selected = index;
		this.reveal = reveal;
		this.syncInputFocus();
	}

	private syncInputFocus(): void {
		const focused = this.focused && this.custom;
		if (focused === this.input.focused) return;
		this.input.focused = focused;
		this.draftDirty = true;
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
			this.draftDirty = true;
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
		// Moving the caret on press can remove an end-only row and shift the
		// viewport before Pi delivers the click. Keep the original choice.
		if (event.type === "press") this.pressedChoice = row?.choice;
		const choice = event.type === "click" ? this.pressedChoice ?? row?.choice : row?.choice;
		if (!close && !confirm && choice === undefined) return undefined;
		if (event.type === "press") {
			if (row?.draft) {
				// The input starts after the frame and the two-cell selection marker.
				pressDraft(this.input, row.draft, { ...event, x: x - 3, width: width - 4 });
				this.draftDirty = true;
			}
			return { handled: true, capture: true, focus: row?.choice !== undefined };
		}
		if (event.type !== "click") return undefined;
		this.pressedChoice = undefined;
		if (close) this.host.close();
		else if (confirm) {
			if ((event.clickCount ?? 1) === 1) this.submit();
		} else if (choice !== undefined) {
			this.select(choice, choice === this.card?.options.length || choice !== row?.choice);
			return { handled: true, focus: true };
		}
		// Never refocus a panel that a synchronous confirmation may already have closed.
		return { handled: true };
	}

	private layoutOptions(width: number): void {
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
	}

	private layout(width: number): void {
		const resized = width !== this.layoutWidth || this.maxHeight !== this.layoutHeight;
		if (resized && this.input.focused) this.reveal = true;
		this.layoutHeight = this.maxHeight;
		if (!this.rows.length || width !== this.layoutWidth) {
			this.layoutWidth = width;
			this.layoutOptions(width);
			this.draftStart = this.rows.length;
			this.draftDirty = true;
		}
		// Editing only changes the suffix. The widget's pulse and manual scroll
		// should not repeatedly measure long questions, options or pasted drafts.
		if (!this.card || !this.draftDirty) return;
		this.draftDirty = false;
		this.rows.length = this.draftStart;
		this.caretRow = -1;
		const choice = this.card.options.length;
		const lines = layoutDraft(this.input, width - 2, t("ask.panel.custom"));
		for (const draft of lines) {
			if (draft.caret) this.caretRow = this.rows.length;
			this.rows.push({ text: draft.text, choice, first: draft.column === 0, draft });
		}
	}

	render(width: number): string[] {
		this.painted = false;
		if (width < 10 || this.maxHeight < 3) return [];
		const theme = this.host.theme();
		const inner = width - 2;
		this.layout(inner);
		this.pageSize = Math.min(this.rows.length, this.maxHeight - 2);
		if (this.reveal) {
			const target = this.custom && this.caretRow >= 0
				? this.caretRow
				: this.rows.findIndex(row => row.choice === this.selected);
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
				text = theme.fg(selected ? "accent" : "muted", marker + row.text);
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
