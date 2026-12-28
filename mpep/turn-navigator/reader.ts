import { isKeyRelease, isKeyRepeat, Key, matchesKey, type Component, type Focusable } from "@earendil-works/pi-tui";
import { readPanelNavigation, type PanelNavigation } from "../shared/interaction/navigation.ts";
import { PromptPreview, type NavigatorTheme, type PreviewScroll } from "./navigation-panel.ts";
import type { PreviewContent } from "./preview-content.ts";
import type { LocatedTarget } from "./reading-content.ts";
import type { TurnAnchor } from "./turn-index.ts";

export interface ReadingPage {
	anchors: readonly TurnAnchor[];
	active: number;
	top: number;
	height: number;
	length: number;
	/** Folding the last visible prompt must not strand its own disclosure. */
	keepBody?: boolean;
	targets: readonly LocatedTarget[];
	current(): boolean;
	preview(anchor: TurnAnchor): PreviewContent | undefined;
}

export interface ReadingView {
	readonly panel: Component & Focusable;
	start(reader: Reader): boolean;
	stop(): void;
	jump(index: number): void;
	scroll(top: number): void;
	changed(): void;
}

function move(key: PanelNavigation, at: number, max: number, page: number): number {
	switch (key) {
		case "up": return Math.max(0, at - 1);
		case "down": return Math.min(max, at + 1);
		case "pageUp": return Math.max(0, at - page);
		case "pageDown": return Math.min(max, at + page);
		case "home": return 0;
		case "end": return max;
		default: return at;
	}
}

function sameTarget(a: LocatedTarget, b: LocatedTarget): boolean {
	return a.retained?.header === b.retained?.header &&
		a.provider === b.provider && a.component === b.component && a.target.id === b.target.id &&
		a.target.kind === b.target.kind && (a.target.kind !== "link" || b.target.kind === "link" &&
			a.target.detail === b.target.detail);
}

/** Keyboard state belongs to one popup visit, not to the mouse's last landing.
 * A moving viewport and a pending turn choice are intentionally independent. */
export class Reader {
	private page?: ReadingPage;
	private region: "rail" | "prompt" | "body" | "link" = "rail";
	private choice?: TurnAnchor;
	private selected?: LocatedTarget;
	private shown?: LocatedTarget;
	private prompt?: { owner: Component; content: PreviewContent };
	private card?: { content: PreviewContent; label: string | number; height: number; view: PromptPreview };
	private readonly scroll: PreviewScroll = { top: 0, limit: 0, page: 1, focused: false };

	constructor(
		private readonly view: ReadingView,
		private readonly theme: () => NavigatorTheme,
		readonly close: () => void,
	) {}

	get selectedIndex(): number | undefined {
		return this.choice && this.page?.anchors.indexOf(this.choice);
	}

	get targetRow(): number | undefined {
		return this.selected && this.page && this.selected.row - this.page.top;
	}

	get targetLabel(): string | undefined {
		return this.selected?.target.current() ? this.selected.target.label : undefined;
	}

	get hasPreview(): boolean {
		return this.region !== "body";
	}

	get onRail(): boolean {
		return this.choice !== undefined;
	}

	get nested(): boolean {
		return this.region === "prompt" || this.region === "link";
	}

	/** Do not inherit a choice by ordinal after a replay, removal or same-row replacement. */
	update(page: ReadingPage): boolean {
		const previous = this.choice;
		if (!this.page) this.choice = page.anchors[page.active];
		else if (previous) this.choice = page.anchors.find(anchor => anchor.component === previous.component);
		this.page = page;
		if (!page.anchors[page.active] && !page.keepBody) return false;
		if ((this.region === "rail" || this.region === "prompt") && !this.choice) return false;
		const selected = this.selected;
		if (selected) {
			// Even an identical destination cannot inherit confirmation from a
			// retired projection. Fold selection itself survives a successful toggle.
			if (selected.target.kind === "link" && (selected.foldGuard?.current() === false ||
				selected.retained && (!selected.retained.current() || !selected.target.current()))) {
				this.body();
				return true;
			}
			const matches = page.targets.filter(item => sameTarget(item, selected));
			const current = matches.length === 1 ? matches[0] : undefined;
			if (current?.target.current() && current.row >= page.top && current.row < page.top + page.height) {
				this.selected = current;
			} else this.body();
		}
		return true;
	}

	body(): void {
		this.region = "body";
		this.choice = undefined;
		this.selected = this.shown = undefined;
		this.prompt = this.card = undefined;
	}

	private rail(anchor: TurnAnchor): void {
		this.body();
		this.region = "rail";
		this.choice = anchor;
		this.scroll.top = 0;
	}

	private preview(): PreviewContent | undefined {
		const choice = this.choice;
		if (choice) {
			if (this.prompt?.owner === choice.component && this.prompt.content.current()) return this.prompt.content;
			const content = this.page?.preview(choice);
			if (content) this.prompt = { owner: choice.component, content };
			return content;
		}
		const selected = this.selected;
		if (this.region === "link" && selected?.target.kind === "link" && selected.target.current()) {
			return { text: selected.target.detail, current: () => this.valid(selected) };
		}
	}

	renderPreview(width: number, height: number): string[] {
		if (!this.hasPreview || width < 6 || height < 3) return [];
		const label = this.selectedIndex ?? "↗";
		const content = this.preview();
		if (!content) return [];
		this.scroll.focused = this.nested;
		if (this.card?.label !== label || this.card.height !== height ||
			this.card.content.text !== content.text || !this.card.content.current()) {
			const view = new PromptPreview(content, label, height, this.theme, () => {}, this.scroll);
			this.card = { content, label, height, view };
		}
		const rows = this.card.view.render(width);
		// A second Enter may only open a link whose detail was actually painted.
		if (rows.length && this.region === "link") this.shown = this.selected;
		return rows;
	}

	private valid(item: LocatedTarget): boolean {
		const page = this.page;
		if (!page?.current() || !item.target.current()) return false;
		const matches = page.targets.filter(candidate => sameTarget(candidate, item));
		return matches.length === 1 && matches[0].target.current();
	}

	private pick(page: ReadingPage, forward: boolean): void {
		const targets = page.targets;
		const at = this.selected ? targets.indexOf(this.selected) : -1;
		const target = at >= 0 ? targets[at + (forward ? 1 : -1)] : forward
			? targets.find(item => item.row >= page.top)
			: targets.findLast(item => item.row < page.top + page.height);
		if (!target || !this.valid(target)) return;
		this.selected = target;
		if (target.row < page.top || target.row >= page.top + page.height) {
			this.view.scroll(Math.max(0, target.row - Math.floor(page.height / 2)));
		}
	}

	private confirm(page: ReadingPage): void {
		if (this.choice) {
			const index = page.anchors.indexOf(this.choice);
			if (index < 0) return;
			this.body();
			this.view.jump(index);
			return;
		}
		const selected = this.selected;
		if (!selected || !this.valid(selected)) return;
		if (selected.target.kind === "fold") {
			selected.target.toggle();
			this.view.changed();
		} else if (this.region !== "link") {
			this.region = "link";
			this.scroll.top = 0;
			this.shown = undefined;
		} else if (this.shown && sameTarget(this.shown, selected)) {
			this.region = "body";
			this.shown = this.card = undefined;
			selected.target.open();
		}
	}

	input(data: string): void {
		if (isKeyRelease(data) || data.includes("\x1b[200~")) return;
		const key = readPanelNavigation(data);
		if (key === "cancel") {
			if (this.region === "prompt") this.region = "rail";
			else if (this.region === "link") {
				this.region = "body";
				this.shown = this.card = undefined;
			} else this.close();
			return;
		}
		const page = this.page;
		if (!page?.current()) return;
		if (matchesKey(data, Key.tab) && !isKeyRepeat(data)) {
			if (this.choice) this.body();
			else if (page.anchors[page.active]) this.rail(page.anchors[page.active]);
		} else if (!key) return;
		else if (key === "confirm") this.confirm(page);
		else if (this.nested) {
			if (this.region === "prompt" && key === "right") this.region = "rail";
			else this.scroll.top = move(key, this.scroll.top, this.scroll.limit, this.scroll.page);
		} else if (this.choice) {
			if (key === "left" && this.preview()) this.region = "prompt";
			else {
				const index = page.anchors.indexOf(this.choice);
				const next = move(key, index, page.anchors.length - 1, Math.max(1, page.height - 2));
				if (next !== index) this.rail(page.anchors[next]);
			}
		} else if (key === "left" || key === "right") this.pick(page, key === "right");
		else {
			this.selected = undefined;
			this.view.scroll(move(key, page.top, Math.max(0, page.length - page.height), Math.max(1, page.height - 1)));
		}
	}
}
