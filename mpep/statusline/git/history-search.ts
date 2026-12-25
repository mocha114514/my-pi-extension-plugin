/** Temporary, in-memory commit picker. History I/O stays with the browser. */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { GitFileSource } from "../../shared/git/file-diff.ts";
import { t } from "../../shared/i18n/index.ts";
import { commitLabel, displayPath } from "./preview-format.ts";

interface PageStatus {
	pending?: AbortController;
	failed: boolean;
	hasMore: boolean;
}

export class HistorySearch<Section extends { source: GitFileSource }> {
	private readonly input = new Input({ prompt: "/ ", placeholder: t("gitPreview.findPrompt") });
	private query = "";
	private matches: readonly Section[];
	private index = -1;
	private first = 0;
	private firstMatchRow = 2;

	constructor(private sections: readonly Section[]) {
		this.matches = sections;
	}

	get selected(): Section | undefined {
		return this.matches[this.index];
	}

	/** Older pages prepend rows. Keep the selected object, not its former index. */
	refresh(sections: readonly Section[]): void {
		const previous = this.selected;
		this.sections = sections;
		this.matches = this.query ? sections.filter(({ source }) => source.kind === "commit" && (
			source.commit.subject.toLowerCase().includes(this.query) ||
			source.commit.hash.toLowerCase().startsWith(this.query)
		)) : sections;
		this.index = previous ? this.matches.indexOf(previous) : -1;
		if (this.index < 0 && this.query) this.index = this.matches.length - 1;
	}

	private move(delta: number): void {
		if (!this.selected) return;
		this.index = Math.max(0, Math.min(this.index + delta, this.matches.length - 1));
	}

	/** Only a new query invalidates an explicit page request, not cursor motion. */
	edit(data: string): boolean {
		if (matchesKey(data, "up")) this.move(-1);
		else if (matchesKey(data, "down")) this.move(1);
		else {
			this.input.handleInput(data);
			// Bracketed paste may contain terminal controls, unlike ordinary key input.
			const value = this.input.getValue();
			const safe = displayPath(value);
			if (safe !== value) this.input.setValue(safe);
			const query = safe.trim().toLowerCase();
			if (query !== this.query) {
				this.query = query;
				this.index = -1;
				this.refresh(this.sections);
				return true;
			}
		}
		return false;
	}

	/** Return true only for an explicit click on the earlier-page row. */
	mouse(event: TuiMouseEvent): boolean {
		if (event.type === "wheel") this.move(Math.trunc(event.wheelDelta ?? 0));
		if (event.y === 0) this.input.handleMouse({ ...event, x: event.x - 2 });
		if (event.type !== "click" || event.button !== "left" || event.shift || event.alt || event.ctrl) return false;
		if (event.x <= 0 || event.x >= event.width - 1 || event.y <= 0 || event.y >= event.height - 1) return false;
		if (event.y < this.firstMatchRow) return (event.clickCount ?? 1) === 1;
		const index = this.first + event.y - this.firstMatchRow;
		if (this.query && this.matches[index]) this.index = index;
		return false;
	}

	title(width: number, focused: boolean): string {
		this.input.focused = focused;
		return truncateToWidth(" " + this.input.render(width - 1)[0], width, "");
	}

	rows(width: number, height: number, theme: Pick<Theme, "fg">, page: PageStatus, limit: number): string[] {
		const lines: string[] = [];
		// In a one-row body the selected commit takes priority over the pager.
		if (height > 1 || (height === 1 && !this.selected)) {
			const label = page.pending ? t("gitPreview.historyLoading")
				: page.failed ? t("gitPreview.findRetry")
					: page.hasMore ? t("gitPreview.findMore", { count: limit }) : t("gitPreview.historyEnd");
			lines.push(theme.fg(page.failed ? "warning" : "muted", label));
		}
		this.firstMatchRow = lines.length + 1;
		const available = height - lines.length;
		const cursor = this.selected ? this.index : this.matches.length - 1;
		this.first = Math.max(0, Math.min(cursor - Math.floor(available / 2), this.matches.length - available));
		for (const section of this.matches.slice(this.first, this.first + available)) {
			if (section.source.kind !== "commit") continue;
			const label = commitLabel(section.source.commit, width - 2);
			lines.push(section === this.selected ? theme.fg("accent", `› ${label}`) : `  ${label}`);
		}
		if (available > 0 && this.query && !this.matches.length && this.sections.length) {
			lines.push(theme.fg("muted", t("gitPreview.findEmpty")));
		}
		while (lines.length < height) lines.push("");
		return lines;
	}

	footer(): string {
		const scope = t("gitPreview.findRange", { count: this.sections.length });
		const position = this.selected ? ` · ${this.index + 1}/${this.matches.length}` : "";
		return `${scope}${position} · ${t("gitPreview.findHint")}`;
	}
}
