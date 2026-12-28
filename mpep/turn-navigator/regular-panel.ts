import {
	replaceControlCharacters,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
} from "@earendil-works/pi-tui";
import { readRenderedChildLayout } from "../shared/rendered-child-layout.ts";
import { NavigationPanel, type NavigatorTheme } from "./navigation-panel.ts";
import { previewContent, visible } from "./preview-content.ts";
import { ReadingContentSource, regularDocument, type ReadingContent } from "./reading-content.ts";
import type { Reader, ReadingView } from "./reader.ts";
import { activeTurn, TurnIndex, type TurnAnchor } from "./turn-index.ts";

function fit(text: string, width: number): string {
	const line = truncateToWidth(text, width, "");
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}

/** The main screen only owns its bottom viewport. Keep all navigation in an
 * overlay with its own top and rail; never scroll or expand the original. */
export class RegularPanel implements Component, ReadingView {
	readonly panel = this;
	focused = false;
	private readonly rail: NavigationPanel;
	private readonly source: ReadingContentSource;
	private readonly index = new TurnIndex();
	private reader?: Reader;
	private content?: ReadingContent;
	private anchors: TurnAnchor[] = [];
	private top = 0;
	private landing?: Component;
	private height = 0;

	constructor(private readonly tui: TUI, private readonly theme: () => NavigatorTheme) {
		this.source = new ReadingContentSource(tui);
		this.rail = new NavigationPanel({
			theme,
			jump: index => this.jump(index),
			preview() {},
			swapPosition() {},
			redraw: () => tui.requestRender(),
		});
	}

	start(reader: Reader): boolean {
		this.reader = reader;
		return this.sync();
	}

	stop(): void {
		this.reader = undefined;
		this.content = undefined;
		this.source.invalidate();
	}

	jump(index: number): void {
		const anchor = this.anchors[index];
		if (!anchor) return;
		this.landing = anchor.component;
		this.top = anchor.row;
	}

	scroll(top: number): void {
		this.landing = undefined;
		this.top = top;
	}

	changed(): void {
		this.source.invalidate();
		this.tui.requestRender();
	}

	invalidate(): void {
		this.source.invalidate();
	}

	handleInput(data: string): void {
		if (!this.focused) return;
		const top = this.top;
		const landing = this.landing;
		this.reader?.input(data);
		// Several keys can arrive before Pi paints the next terminal frame.
		if (this.reader && (top !== this.top || landing !== this.landing)) this.sync();
	}

	private sync(): boolean {
		const reader = this.reader;
		const document = regularDocument(this.tui);
		const { columns, rows } = this.tui.terminal;
		if (!reader || !document || columns < 8 || rows < 4) return false;
		const content = this.source.read(document, columns - 1);
		if (!content) return false;
		this.height = rows - 1;
		const max = Math.max(0, content.rows.length - this.height);
		if (content !== this.content) {
			// Follow the same leaf across a resize or a fold above the page.
			// A streaming tail never moves an explicit reading position to the end.
			const previous = this.content;
			if (!previous) this.top = max;
			else {
				const leaf = previous.leaves.findLast(item => item.row <= this.top);
				const next = leaf && content.byComponent.get(leaf.component);
				if (leaf && next) this.top = next.row + Math.min(this.top - leaf.row, next.height - 1);
				else if (leaf?.retained) this.top = content.byComponent.get(leaf.retained.header)?.row ?? this.top;
			}
			const selected = reader.selectedIndex;
			const choice = selected === undefined ? undefined : this.anchors[selected];
			this.content = content;
			this.anchors = this.index.collect(content.leaves.filter(leaf => !leaf.retained || leaf.prompt));
			// A disappearing private turn is not the turn now at its old index.
			// Cancel the preview, including any pending Enter, without choosing a neighbour.
			if (choice && previous?.byComponent.get(choice.component)?.retained &&
				!this.anchors.some(anchor => anchor.component === choice.component)) reader.body();
		}
		const anchors = this.anchors;
		const chosen = this.landing ? anchors.findIndex(anchor => anchor.component === this.landing) : -1;
		if (chosen >= 0) this.top = anchors[chosen].row;
		else this.landing = undefined;
		this.top = Math.max(0, Math.min(max, this.top));
		const active = chosen >= 0 ? chosen : this.top === max ? anchors.length - 1 : activeTurn(anchors, this.top, this.height);
		const current = () => {
			if (this.content !== content || this.tui.terminal.rows !== rows || !content.current()) return false;
			// A pending edit may have replaced a live child before the parent
			// has painted a new ChildLines snapshot. Never jump by its old row.
			const height = Reflect.get(content.chat, "childLines")?.height;
			return !!readRenderedChildLayout(content.chat, columns, height);
		};
		if (!reader.update({
			anchors, active, top: this.top, height: this.height, length: content.rows.length,
			keepBody: content.hasRetainedToggle,
			targets: content.targets,
			current,
			preview: anchor => {
				const leaf = content.byComponent.get(anchor.component);
				if (!leaf || !current()) return;
				if (leaf.retained) return leaf.prompt ? { text: leaf.prompt, current } : undefined;
				// Native offsets are still relative to Pi's original chat paint.
				if (leaf.source) return previewContent(content.chat, { ...anchor, ...leaf.source }, current);
			},
		})) return false;
		this.rail.update(anchors, active, this.height, reader.selectedIndex, reader.targetRow);
		return true;
	}

	render(width: number): string[] {
		const reader = this.reader;
		if (!reader) return [];
		if (width !== this.tui.terminal.columns || !this.sync() || !this.content) {
			// Pi is iterating its overlay stack. Remove only our own visit after composition.
			queueMicrotask(() => { if (reader === this.reader) reader.close(); });
			return [];
		}
		const theme = this.theme();
		const inner = width - 1;
		const markers = this.rail.render(1);
		const label = reader.targetLabel ? replaceControlCharacters(visible(reader.targetLabel)) : "";
		const heading = label ? `◀ ${label}` : `↕ ${this.top + 1}/${this.content.rows.length}  ⇥  ↵  Esc`;
		const result = [theme.fg("accent", fit(heading, width))];
		const boxWidth = Math.min(inner, 58);
		const preview = reader.renderPreview(boxWidth, Math.min(10, this.height));
		const marker = this.rail.markerRow(reader.selectedIndex ?? -1) ?? reader.targetRow ?? 0;
		const start = Math.max(0, Math.min(marker, this.height - preview.length));
		for (let i = 0; i < this.height; i++) {
			const line = this.content.rows[this.top + i] ?? "";
			const overlay = preview[i - start];
			const left = inner - boxWidth;
			const prefix = left > 0 && overlay !== undefined ? fit(sliceByColumn(line, 0, left, true), left) : "";
			const body = overlay === undefined ? fit(line, inner) : prefix + fit(overlay, boxWidth);
			result.push(body + markers[i]);
		}
		return result;
	}
}
