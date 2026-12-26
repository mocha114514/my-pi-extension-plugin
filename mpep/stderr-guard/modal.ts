// Central terminal-style scrollable modal for browsing captured stderr logs.

import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getLocale } from "../shared/i18n/index.ts";
import { panelFrame as box } from "../shared/panel-frame.ts";
import type { StderrLogBuffer } from "./buffer.ts";
import { type OverlayOwner, standalone, StderrOverlay } from "./overlay.ts";

const CLOSE_LABEL = "[Esc/q] Close";

export interface StderrModalOptions {
	owner?: OverlayOwner;
	buffer: StderrLogBuffer;
	tui: TUI;
	getTheme: () => Theme;
	onClose: () => void;
}

export class StderrModalComponent extends StderrOverlay {
	private readonly buffer: StderrLogBuffer;
	private readonly getTheme: () => Theme;
	private readonly onClose: () => void;
	// No history anchor means follow the tail. A taller viewport can expose
	// earlier rows without changing the row the reader chose to keep in view.
	private historyAnchorId?: number;
	private topId?: number;
	private viewportHeight = 0;
	private closeColumn: number | undefined;
	private isCopying = false;
	private copyStatus?: string;
	private unsubscribeBuffer?: () => void;

	constructor(options: StderrModalOptions) {
		super(options.tui, options.owner);
		this.buffer = options.buffer;
		this.getTheme = options.getTheme;
		this.onClose = options.onClose;

		this.unsubscribeBuffer = this.buffer.subscribe(() => this.requestRender());
	}

	private offsetFor(id: number | undefined, maxOffset: number): number {
		const first = this.buffer.getEntries()[0];
		if (id === undefined || !first) return maxOffset;

		// The buffer retains consecutive IDs. Eviction can move an existing row
		// up or remove it entirely, in which case the oldest survivor is closest.
		return Math.max(0, Math.min(maxOffset, id - first.id));
	}

	private scrollBy(delta: number): void {
		const entries = this.buffer.getEntries();
		const maxOffset = Math.max(0, entries.length - this.viewportHeight);
		// Scrolling up while a temporary expansion fits every row must not resume following.
		if (delta < 0 && maxOffset === 0) return;

		// Start from the last paint (or the preceding input), not an unseen append.
		const current = this.offsetFor(this.topId, maxOffset);
		const next = Math.max(0, Math.min(maxOffset, current + delta));
		this.topId = entries[next]?.id;
		this.historyAnchorId = next === maxOffset ? undefined : this.topId;
		this.requestRender();
	}

	render(width: number): string[] {
		if (!this.active || width <= 0) return [];

		// Pi allocates the overlay width, including any clamping after a resize.
		// Keep at least one log row even when the usual chrome cannot fit.
		let rows: number;
		let theme: Theme;
		try {
			rows = this.tui.terminal.rows;
			theme = this.getTheme();
		} catch {
			this.dispose();
			return [];
		}
		const height = Math.min(rows, Math.max(12, Math.min(45, Math.floor(rows * 0.8))));
		const header = height >= 2 && width >= 16;
		const footer = height >= 3 && header;
		const columns = height >= 4 && width >= 26;
		const entries = this.buffer.getEntries();
		const viewportHeight = height - Number(header) - Number(footer) - Number(columns);
		const maxOffset = Math.max(0, entries.length - viewportHeight);
		// Restore the chosen anchor on resize. Between resizes, pin the actual
		// first row even if the previous frame happened to fit the entire tail.
		const anchor = viewportHeight === this.viewportHeight ? this.topId : this.historyAnchorId;
		const scrollOffset = this.historyAnchorId === undefined ? maxOffset : this.offsetFor(anchor, maxOffset);
		this.viewportHeight = viewportHeight;
		this.topId = entries[scrollOffset]?.id;

		const lines: string[] = [];
		const border = (text: string) => text ? theme.fg(box.color, text) : "";
		const side = border(box.side);
		const title = "\x1b[1;38;5;214m";
		const meta = "\x1b[38;5;246m";
		const time = "\x1b[38;5;242m";
		const reset = "\x1b[0m";
		const scrollThumb = `\x1b[38;5;244m█${reset}`;
		const edge = (top: boolean, left: string, right: string) => {
			const room = width - 2 - visibleWidth(right);
			const label = truncateToWidth(left, room, "…");
			const rule = box.line(room - visibleWidth(label));
			return border(top ? box.topLeft : box.bottomLeft) +
				`${top ? title : meta}${label}${reset}` +
				border(rule) +
				`${top ? meta : title}${right}${reset}` +
				border(top ? box.topRight : box.bottomRight);
		};

		this.closeColumn = undefined;
		if (header) {
			const keys = width >= 54 ? " [c] Copy  [x] Clear  " : "";
			this.closeColumn = width - 1 - visibleWidth(CLOSE_LABEL);
			lines.push(edge(true, ` 📟 Captured stderr Logs (${entries.length} lines) `, keys + CLOSE_LABEL));
		}
		if (columns) {
			lines.push(`${side} ${meta}TIME      ${"LOG CONTENT".padEnd(width - 14)}${reset} ${side}`);
		}

		const thumbHeight = Math.max(1, Math.floor(this.viewportHeight ** 2 / Math.max(1, entries.length)));
		const thumbTop = maxOffset ? Math.round(scrollOffset / maxOffset * (this.viewportHeight - thumbHeight)) : 0;
		for (let row = 0; row < this.viewportHeight; row++) {
			const entry = entries[scrollOffset + row];
			const prefix = columns && entry ? `${time}${entry.timeStr}${reset}  ` : "";
			const empty = !entries.length && row === Math.min(2, this.viewportHeight - 1);
			const text = entry?.plain ?? (empty ? "(No stderr output captured yet. System is clean.)" : "");
			if (!header) {
				lines.push(truncateToWidth(text, width, "…"));
				continue;
			}
			const content = truncateToWidth(prefix + text, width - 4, "…");
			const padding = " ".repeat(width - 4 - visibleWidth(content));
			const thumb = maxOffset > 0 && row >= thumbTop && row < thumbTop + thumbHeight;
			lines.push(`${side} ${content}${padding}${thumb ? scrollThumb : " "}${side}`);
		}
		if (footer) {
			const lastVisible = Math.min(entries.length, scrollOffset + this.viewportHeight);
			const percent = entries.length ? Math.round(lastVisible / entries.length * 100) : 100;
			const hint = this.copyStatus ?? "↑/↓: Scroll • PgUp/PgDn: Page • c: Copy • Esc/q: Close";
			lines.push(edge(false, ` ${hint} `, ` [${percent}%] `));
		}
		return lines;
	}

	handleInput(data: string): boolean {
		if (!this.active) return false;

		// Close triggers
		if (
			matchesKey(data, "escape") ||
			data === "q" ||
			data === "Q" ||
			matchesKey(data, "enter")
		) {
			this.dispose();
			return true;
		}

		// Copy All trigger
		if (data === "c" || data === "C") {
			void this.copyLogs();
			return true;
		}

		// Clear logs trigger
		if (data === "x" || data === "X") {
			this.buffer.clear();
			this.copyStatus = undefined;
			this.historyAnchorId = undefined;
			this.topId = undefined;
			this.requestRender();
			return true;
		}

		if (matchesKey(data, "up") || data === "k") {
			this.scrollBy(-1);
		} else if (matchesKey(data, "down") || data === "j") {
			this.scrollBy(1);
		} else if (matchesKey(data, "pageUp") || data === "\x1b[5~") {
			this.scrollBy(-this.viewportHeight);
		} else if (matchesKey(data, "pageDown") || data === "\x1b[6~") {
			this.scrollBy(this.viewportHeight);
		} else if (matchesKey(data, "home") || data === "\x1b[H" || data === "\x1b[1~") {
			this.scrollBy(-this.buffer.getCount());
		} else if (matchesKey(data, "end") || data === "\x1b[F" || data === "\x1b[4~") {
			this.scrollBy(this.buffer.getCount());
		}

		// Consume other input while modal is active to prevent leaking to editor
		return true;
	}

	private async copyLogs(): Promise<void> {
		if (this.isCopying) return;
		const text = this.buffer.toPlainText();
		if (!text) return;

		this.isCopying = true;
		let copied = false;
		try {
			await copyToClipboard(text);
			copied = true;
		} catch {
			// Pi rejects when no clipboard route is available.
		} finally {
			this.isCopying = false;
		}

		// The clipboard can finish after the user closes the overlay or the session ends.
		if (!this.active) return;
		this.copyStatus = getLocale() === "zh-CN"
			? (copied ? "已复制到剪贴板" : "复制到剪贴板失败")
			: (copied ? "Copied to clipboard" : "Clipboard copy failed");
		this.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.active) return { handled: false };

		if (event.type === "wheel" && event.wheelDelta) {
			this.scrollBy(event.wheelDelta);
			return { handled: true };
		}

		// The close hit area follows the rendered label, not the nominal terminal width.
		if (
			(event.type === "click" || event.type === "release") && event.button === "left" &&
			event.y === 0 && this.closeColumn !== undefined &&
			event.x >= this.closeColumn && event.x < this.closeColumn + visibleWidth(CLOSE_LABEL)
		) {
			this.dispose();
		}
		return { handled: true };
	}

	protected detach(): void {
		this.unsubscribeBuffer?.();
		this.unsubscribeBuffer = undefined;
		this.onClose();
	}
}

export function showStderrModal(
	tui: TUI,
	buffer: StderrLogBuffer,
	getTheme: () => Theme,
	owner: OverlayOwner = standalone,
): void {
	if (!owner.ensureCurrent() || owner.modal) return;

	const modal = new StderrModalComponent({
		owner,
		buffer,
		tui,
		getTheme,
		onClose: () => {
			if (owner.modal === modal) owner.modal = undefined;
		},
	});
	owner.modal = modal;
	modal.mount({
		anchor: "center",
		width: "85%",
		minWidth: 40,
		maxHeight: "100%",
	});

	// A failed or synchronously closed mount clears owner.modal. Only retire
	// this owner's unread toast once the panel has actually opened.
	if (owner.modal === modal) owner.toast?.dispose();
}

export function dismissStderrModal(): void {
	standalone.modal?.dispose();
}

export function isStderrModalActive(owner: OverlayOwner = standalone): boolean {
	return owner.modal !== undefined;
}
