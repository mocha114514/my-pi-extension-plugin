/** Navigate the same physical rows the browser paints and hit-tests. */
import type { GitChangeCategory, GitChangeFile } from "../../shared/git/changes.ts";
import type { GitFileSource } from "../../shared/git/file-diff.ts";
import type { PanelNavigation } from "../../shared/interaction/navigation.ts";

export interface PreviewSection {
	id: string;
	source: GitFileSource;
	expanded: boolean;
	categories: Set<GitChangeCategory>;
	files?: GitChangeFile[];
	loading?: boolean;
	failed?: boolean;
}

export interface PreviewRow {
	key: string;
	text: string;
	section?: PreviewSection;
	category?: GitChangeCategory;
	file?: GitChangeFile;
	history?: boolean;
	/** Content-relative hit range: statistics are not part of the file link. */
	pathStart?: number;
	pathEnd?: number;
}

function selectable(row: PreviewRow): boolean {
	return !!(row.history || row.section);
}

/** A multi-line path is one action, but the same path in two categories isn't. */
export function sameItem(a: PreviewRow, b: PreviewRow): boolean {
	return selectable(a) && a.section === b.section && a.category === b.category &&
		a.file === b.file && a.history === b.history;
}

export class BrowserCursor {
	// Prepending commits, folding a section or changing width moves row indices.
	// Keep the exact wrapped line where possible; fall back to its first line.
	key = "workspace:header:0";
	private index = 0;

	locate(rows: PreviewRow[]): number {
		if (rows[this.index]?.key === this.key) return this.index;
		let index = rows.findIndex(row => row.key === this.key);
		if (index < 0) {
			const first = this.key.replace(/:\d+$/, ":0");
			index = rows.findIndex(row => row.key === first);
		}
		if (index < 0) index = rows.findIndex(row => row.key === "workspace:header:0");
		this.key = rows[index].key;
		this.index = index;
		return index;
	}

	/** Wheel scrolling is free: move the cursor into the viewport, not vice versa. */
	align(rows: PreviewRow[], top: number, height: number): void {
		const current = this.locate(rows);
		const last = Math.min(top + height, rows.length) - 1;
		if (current >= top && current <= last) return;
		const step = current < top ? 1 : -1;
		for (let i = step > 0 ? top : last; i >= top && i <= last; i += step) {
			if (selectable(rows[i])) {
				this.key = rows[i].key;
				return;
			}
		}
		// A very small viewport can show only statistics or a status message.
		// Keep it scrollable, without activating an invisible file on Enter.
		if (rows[top]) this.key = rows[top].key;
	}

	move(key: PanelNavigation, rows: PreviewRow[], height: number): void {
		const current = this.locate(rows);
		const step = key === "up" || key === "pageUp" || key === "end" ? -1 : 1;
		let target: number;
		if (key === "home") target = 0;
		else if (key === "end") target = rows.length - 1;
		else if (key === "pageUp" || key === "pageDown") {
			target = Math.max(0, Math.min(rows.length - 1, current + step * Math.max(1, height - 1)));
		} else {
			target = current + step;
			// Skip continuation lines in one step unless the item itself is
			// taller than a page, so even a very long path remains readable.
			while (rows[target] && sameItem(rows[current], rows[target]) && Math.abs(target - current) < height) {
				target += step;
			}
		}
		while (rows[target] && !selectable(rows[target])) target += step;
		if (!rows[target]) return;
		this.index = target;
		this.key = rows[target].key;
	}

	/** Reveal a newly selected item, including continuations that fit on the page. */
	follow(rows: PreviewRow[], top: number, height: number): number {
		if (!height) return top;
		const index = this.locate(rows);
		let first = index;
		let last = index;
		while (first > 0 && last - first + 1 < height && sameItem(rows[first - 1], rows[index])) first--;
		while (last + 1 < rows.length && last - first + 1 < height && sameItem(rows[last + 1], rows[index])) last++;
		return Math.max(last - height + 1, Math.min(top, first));
	}

	/** Left on a leaf or a folded category selects its containing header. */
	parent(row: PreviewRow): void {
		if (!row.section) return;
		const id = row.file ? `${row.section.id}:${row.category}` : row.section.id;
		this.key = `${id}:header:0`;
	}
}
