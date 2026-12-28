// A section owns its wrapped heading and all the detail lines below it.
// Both end positions are exclusive. Only headings are mouse fold targets.
export interface ListSection {
	/** The goal has no item id. */
	id?: string;
	start: number;
	titleEnd: number;
	end: number;
}

/** Keep keyboard selection and line-based scrolling on the same rendered rows. */
export class ListViewport {
	private sections: ListSection[] = [];
	private index = 0;
	private rows = 0;
	private maximum = 0;
	private aligned = false;
	offset = 0;

	get selected(): ListSection | undefined {
		return this.sections[this.index];
	}

	reset(): void {
		this.sections = [];
		this.index = 0;
		this.offset = 0;
	}

	setSections(sections: ListSection[]): void {
		// A newly inserted numeric id can sort before the selected task.
		const id = this.selected?.id;
		this.sections = sections;
		this.aligned = false;
		this.index = id === undefined ? 0 : Math.max(0, sections.findIndex(section => section.id === id));
	}

	resize(total: number, rows: number, focused: boolean): void {
		const reflow = !this.aligned || this.rows !== rows;
		this.aligned = focused;
		this.rows = rows;
		this.maximum = Math.max(0, total - rows);
		this.offset = Math.min(this.offset, this.maximum);
		// Reconcile the selection on focus or reflow, not on every frame.
		// Paging must be able to cross a separator even in a one-line viewport,
		// and Home must be able to show a very long list title above the goal.
		const section = this.selected;
		if (!focused || !reflow || !section) return;
		if (section.end <= this.offset || section.start >= this.offset + rows) this.reveal();
	}

	/** Mark the first visible row of the selection, even deep in its details. */
	get marker(): number {
		return Math.max(0, Math.min(this.rows - 1, (this.selected?.start ?? 0) - this.offset));
	}

	selectHeading(row: number): boolean {
		const line = this.offset + row;
		const index = this.sections.findIndex(section => line >= section.start && line < section.titleEnd);
		if (index < 0) return false;
		this.index = index;
		return true;
	}

	move(direction: -1 | 1): void {
		const index = this.index + direction;
		if (!this.sections[index]) return;
		this.index = index;
		this.reveal();
	}

	reveal(): void {
		const section = this.selected;
		if (!section || !this.rows) return;
		// Show the complete heading and, when possible, the first detail line.
		const end = Math.min(section.end, section.titleEnd + 1, section.start + this.rows);
		this.offset = Math.min(section.start, Math.max(this.offset, end - this.rows));
	}

	jump(edge: "home" | "end"): void {
		this.index = edge === "home" ? 0 : Math.max(0, this.sections.length - 1);
		this.offset = edge === "home" ? 0 : this.maximum;
	}

	page(direction: -1 | 1): void {
		this.scroll(direction * Math.max(1, this.rows - 1));
	}

	scroll(delta: number): void {
		const next = Math.max(0, Math.min(this.maximum, this.offset + delta));
		if (next === this.offset) return;
		this.offset = next;
		// Follow the page, not the next item: even a single expanded goal can
		// fill many pages. Keep its selection until it leaves the viewport.
		const selected = this.selected;
		if (!selected || (selected.end > next && selected.start < next + this.rows)) return;
		const index = this.sections.findIndex(section => section.end > next);
		this.index = index < 0 ? this.sections.length - 1 : index;
	}
}
