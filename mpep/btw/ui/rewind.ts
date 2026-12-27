import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BtwTurn } from "../core/session.ts";
import { plainText } from "./transcript.ts";

/** A view over the existing turns, not a second history. Only render previews
 * for the visible page; the editor always receives the original question. */
export class RewindPicker {
	private index: number;
	private first = 0;
	private top = 0;
	private pageSize = 1;

	constructor(private readonly turns: readonly BtwTurn[]) {
		this.index = turns.length - 1;
	}

	get selected(): BtwTurn { return this.turns[this.index]; }
	get position(): string { return `${this.index + 1}/${this.turns.length}`; }

	move(delta: number): void {
		this.index = Math.max(0, Math.min(this.turns.length - 1, this.index + delta));
	}

	selectRow(row: number): void {
		const offset = row - this.top;
		if (offset >= 0 && offset < this.pageSize && this.first + offset < this.turns.length) {
			this.index = this.first + offset;
		}
	}

	input(data: string): "rewind" | "cancel" | undefined {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) return "cancel";
		if (keys.matches(data, "tui.select.confirm")) return "rewind";
		if (keys.matches(data, "tui.select.up")) this.move(-1);
		else if (keys.matches(data, "tui.select.down")) this.move(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.move(-this.pageSize);
		else if (keys.matches(data, "tui.select.pageDown")) this.move(this.pageSize);
		return undefined;
	}

	render(theme: Theme, hint: string, width: number, height: number): string[] {
		const rows = wrapTextWithAnsi(theme.fg("muted", hint), width).slice(0, height - 2);
		rows.push("");
		this.top = rows.length;
		this.pageSize = height - this.top;
		const centered = this.index - Math.floor(this.pageSize / 2);
		this.first = Math.max(0, Math.min(centered, this.turns.length - this.pageSize));

		for (let i = this.first; rows.length < height && i < this.turns.length; i++) {
			const preview = plainText(this.turns[i].question).replace(/\s+/g, " ").trim();
			const text = truncateToWidth(`${i + 1}. ${preview}`, width - 2);
			rows.push(i === this.index ? theme.bold(theme.fg("accent", `› ${text}`)) : `  ${text}`);
		}
		while (rows.length < height) rows.push("");
		return rows;
	}
}
