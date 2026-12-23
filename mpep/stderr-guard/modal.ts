// Central terminal-style scrollable modal for browsing captured stderr logs.

import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type OverlayHandle,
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

const CLOSE_LABEL = "[Esc/q] Close";

export interface StderrModalOptions {
	buffer: StderrLogBuffer;
	tui: TUI;
	getTheme: () => Theme;
	onClose: () => void;
}

export class StderrModalComponent implements Component {
	private readonly buffer: StderrLogBuffer;
	private readonly tui: TUI;
	private readonly getTheme: () => Theme;
	private readonly onClose: () => void;
	private handle?: OverlayHandle;
	private scrollOffset = 0;
	private viewportHeight = 0;
	private closeColumn: number | undefined;
	private isDisposed = false;
	private isCopying = false;
	private copyStatus?: string;
	private unsubscribeBuffer?: () => void;

	constructor(options: StderrModalOptions) {
		this.buffer = options.buffer;
		this.tui = options.tui;
		this.getTheme = options.getTheme;
		this.onClose = options.onClose;

		// Update if new logs arrive while modal is open
		this.unsubscribeBuffer = this.buffer.subscribe(() => {
			this.scrollToBottom();
			this.tui.requestRender();
		});
	}

	setHandle(handle: OverlayHandle): void {
		this.handle = handle;
	}

	private scrollToBottom(): void {
		const count = this.buffer.getCount();
		this.scrollOffset = Math.max(0, count - this.viewportHeight);
	}

	invalidate(): void {}

	render(width: number): string[] {
		if (this.isDisposed || width <= 0) return [];

		// Pi allocates the overlay width, including any clamping after a resize.
		// Keep at least one log row even when the usual chrome cannot fit.
		const rows = this.tui.terminal.rows;
		const height = Math.min(rows, Math.max(12, Math.min(45, Math.floor(rows * 0.8))));
		const header = height >= 2 && width >= 16;
		const footer = height >= 3 && header;
		const columns = height >= 4 && width >= 26;
		const entries = this.buffer.getEntries();
		const atTail = this.viewportHeight === 0 || this.scrollOffset + this.viewportHeight >= entries.length;
		this.viewportHeight = height - Number(header) - Number(footer) - Number(columns);
		const maxOffset = Math.max(0, entries.length - this.viewportHeight);
		this.scrollOffset = atTail ? maxOffset : Math.min(maxOffset, this.scrollOffset);

		const lines: string[] = [];
		const theme = this.getTheme();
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
		const thumbTop = maxOffset ? Math.round(this.scrollOffset / maxOffset * (this.viewportHeight - thumbHeight)) : 0;
		for (let row = 0; row < this.viewportHeight; row++) {
			const entry = entries[this.scrollOffset + row];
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
			const lastVisible = Math.min(entries.length, this.scrollOffset + this.viewportHeight);
			const percent = entries.length ? Math.round(lastVisible / entries.length * 100) : 100;
			const hint = this.copyStatus ?? "↑/↓: Scroll • PgUp/PgDn: Page • c: Copy • Esc/q: Close";
			lines.push(edge(false, ` ${hint} `, ` [${percent}%] `));
		}
		return lines;
	}

	handleInput(data: string): boolean {
		if (this.isDisposed) return false;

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
			this.scrollOffset = 0;
			this.tui.requestRender();
			return true;
		}

		const entries = this.buffer.getEntries();
		const maxOffset = Math.max(0, entries.length - this.viewportHeight);

		// Up
		if (matchesKey(data, "up") || data === "k") {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.tui.requestRender();
			return true;
		}

		// Down
		if (matchesKey(data, "down") || data === "j") {
			this.scrollOffset = Math.min(maxOffset, this.scrollOffset + 1);
			this.tui.requestRender();
			return true;
		}

		// Page Up
		if (matchesKey(data, "pageUp") || data === "\x1b[5~") {
			this.scrollOffset = Math.max(0, this.scrollOffset - this.viewportHeight);
			this.tui.requestRender();
			return true;
		}

		// Page Down
		if (matchesKey(data, "pageDown") || data === "\x1b[6~") {
			this.scrollOffset = Math.min(maxOffset, this.scrollOffset + this.viewportHeight);
			this.tui.requestRender();
			return true;
		}

		// Home
		if (matchesKey(data, "home") || data === "\x1b[H" || data === "\x1b[1~") {
			this.scrollOffset = 0;
			this.tui.requestRender();
			return true;
		}

		// End
		if (matchesKey(data, "end") || data === "\x1b[F" || data === "\x1b[4~") {
			this.scrollOffset = maxOffset;
			this.tui.requestRender();
			return true;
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
		if (this.isDisposed) return;
		this.copyStatus = getLocale() === "zh-CN"
			? (copied ? "已复制到剪贴板" : "复制到剪贴板失败")
			: (copied ? "Copied to clipboard" : "Clipboard copy failed");
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (this.isDisposed) return { handled: false };

		const entries = this.buffer.getEntries();
		const maxOffset = Math.max(0, entries.length - this.viewportHeight);

		// Mouse wheel scrolling
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset + delta));
				this.tui.requestRender();
				return { handled: true };
			}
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

	dispose(): void {
		if (this.isDisposed) return;
		this.isDisposed = true;
		if (this.unsubscribeBuffer) {
			this.unsubscribeBuffer();
			this.unsubscribeBuffer = undefined;
		}
		this.handle?.hide();
		this.handle = undefined;
		this.onClose();
		this.tui.requestRender();
	}
}

/**
 * Helper to show the central stderr Log Viewer modal.
 */
let activeModal: StderrModalComponent | undefined;

export function showStderrModal(tui: TUI, buffer: StderrLogBuffer, getTheme: () => Theme): void {
	if (activeModal) return;

	const modal = new StderrModalComponent({
		buffer,
		tui,
		getTheme,
		onClose: () => {
			activeModal = undefined;
		},
	});

	const handle = tui.showOverlay(modal, {
		anchor: "center",
		width: "85%",
		minWidth: 40,
		maxHeight: "100%",
	});
	modal.setHandle(handle);
	activeModal = modal;
}

export function dismissStderrModal(): void {
	activeModal?.dispose();
}

export function isStderrModalActive(): boolean {
	return activeModal !== undefined;
}
