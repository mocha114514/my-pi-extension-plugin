import { getKeybindings, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

interface Cell { row: number; column: number }

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));

/** The pointer may land on either cell of a wide grapheme. Snap both ends
 * outwards, without indexing UTF-16 code units or copying color sequences. */
function boundary(text: string, column: number, end: boolean): number {
	let x = 0;
	for (const { segment } of graphemes.segment(text)) {
		const next = x + visibleWidth(segment);
		if (column < next) return end ? next : x;
		x = next;
	}
	return x;
}

/** Document-local coordinates: neither scrolling nor copying touches Pi's
 * primary scroll view, screen selection, URL handler or clipboard. */
export class BtwViewport {
	private rows: readonly string[] = [];
	private height = 1;
	private width = 0;
	private top = 0;
	private follow = true;
	private anchor?: Cell;
	private end?: Cell;

	private get limit(): number { return Math.max(0, this.rows.length - this.height); }

	get position(): string {
		return this.limit ? `${this.top + this.height}/${this.rows.length}` : "";
	}

	bottom(): void {
		this.clear();
		this.follow = true;
		this.top = this.limit;
	}

	scroll(delta: number): void {
		this.top = clamp(this.top + delta, this.limit);
		this.follow = this.top === this.limit;
	}

	navigate(data: string): boolean {
		const keys = getKeybindings();
		const page = Math.max(1, this.height - 1);
		if (keys.matches(data, "tui.altScreen.pageUp")) this.scroll(-page);
		else if (keys.matches(data, "tui.altScreen.pageDown")) this.scroll(page);
		else if (keys.matches(data, "tui.altScreen.top")) this.scroll(-this.limit);
		else if (keys.matches(data, "tui.altScreen.bottom")) this.bottom();
		else if (keys.matches(data, "tui.altScreen.halfPageUp")) this.scroll(-Math.ceil(page / 2));
		else if (keys.matches(data, "tui.altScreen.halfPageDown")) this.scroll(Math.ceil(page / 2));
		else if (keys.matches(data, "tui.altScreen.lineUp")) this.scroll(-1);
		else if (keys.matches(data, "tui.altScreen.lineDown")) this.scroll(1);
		else return false;
		return true;
	}

	clear(): void {
		this.anchor = this.end = undefined;
	}

	start(column: number, row: number): void {
		this.clear();
		if (this.top + row < this.rows.length) this.anchor = { column, row: this.top + row };
	}

	drag(column: number, row: number): void {
		if (!this.anchor) return;
		if (row < 0) this.scroll(-1);
		if (row >= this.height) this.scroll(1);
		this.end = {
			column: clamp(column, this.width - 1),
			row: clamp(this.top + clamp(row, this.height - 1), this.rows.length - 1),
		};
	}

	private range(): [Cell, Cell] | undefined {
		const a = this.anchor, b = this.end;
		if (!a || !b) return;
		return a.row < b.row || (a.row === b.row && a.column <= b.column) ? [a, b] : [b, a];
	}

	private span(row: number, start: Cell, end: Cell): [number, number] {
		const text = stripTerminalSequences(this.rows[row]);
		return [
			row === start.row ? boundary(text, start.column, false) : 0,
			row === end.row ? boundary(text, end.column, true) : visibleWidth(text),
		];
	}

	selection(): string {
		const range = this.range();
		if (!range) return "";
		const lines: string[] = [];
		for (let row = range[0].row; row <= range[1].row; row++) {
			const [left, right] = this.span(row, ...range);
			lines.push(stripTerminalSequences(sliceByColumn(this.rows[row], left, right - left)).trimEnd());
		}
		return lines.join("\n");
	}

	private selectionChanged(rows: readonly string[]): boolean {
		if (!this.anchor) return false;
		// A press already owns a row before the first drag creates a range.
		// Check both directions, but never turn a lone press into a selection.
		const anchor = this.anchor.row;
		const end = this.end?.row ?? anchor;
		if (anchor >= rows.length || end >= rows.length) return true;
		if (rows === this.rows) return false;

		// A streaming tail may change without disturbing the selected rows.
		const last = Math.max(anchor, end);
		for (let row = Math.min(anchor, end); row <= last; row++) {
			if (rows[row] !== this.rows[row]) return true;
		}
		return false;
	}

	render(rows: readonly string[], width: number, height: number): string[] {
		if (this.width !== width || this.selectionChanged(rows)) this.clear();
		this.rows = rows;
		this.width = width;
		this.height = height;
		this.top = this.follow && !this.anchor ? this.limit : clamp(this.top, this.limit);
		const selected = this.range();
		return Array.from({ length: height }, (_, index) => {
			const row = index + this.top;
			const line = rows[row] ?? "";
			if (!selected || row < selected[0].row || row > selected[1].row) return line;
			const [left, right] = this.span(row, ...selected);
			if (left >= right) return line;
			const marked = stripTerminalSequences(sliceByColumn(line, left, right - left));
			return sliceByColumn(line, 0, left) + `\x1b[0;7m${marked}\x1b[0m` + sliceByColumn(line, right, width);
		});
	}
}
