// Central terminal-style scrollable modal for browsing captured stderr logs.

import { copyToClipboard, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getMainEditor } from "../shared/editor/border.ts";
import { canUsePopup, claimPopup, isPopupRoot, type PopupVisit } from "../shared/exclusive-popup.ts";
import { getLocale } from "../shared/i18n/index.ts";
import { readPanelNavigation } from "../shared/interaction/navigation.ts";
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
	focused = false;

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

		const navigation = readPanelNavigation(data);
		if (navigation === "cancel" || navigation === "confirm" || data === "q" || data === "Q") {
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

		if (navigation === "up" || data === "k") {
			this.scrollBy(-1);
		} else if (navigation === "down" || data === "j") {
			this.scrollBy(1);
		} else if (navigation === "pageUp") {
			this.scrollBy(-this.viewportHeight);
		} else if (navigation === "pageDown") {
			this.scrollBy(this.viewportHeight);
		} else if (navigation === "home") {
			this.scrollBy(-this.buffer.getCount());
		} else if (navigation === "end") {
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
		if (!canUseStderr(this.tui, "mouse")) return { handled: true };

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

// Only shortcuts pass through the shared input router. Mouse and command entry
// must also respect a covering dialog, even after a click back into the editor.
export function canUseStderr(tui: TUI, source: "mouse" | "command"): boolean {
	const host = tui as TUI & {
		getFocusedComponent?(): Component | null;
		getTopmostVisibleOverlay?(): { component: Component } | undefined;
	};
	const focused = host.getFocusedComponent?.();
	const top = host.getTopmostVisibleOverlay?.()?.component;
	// Independent runners can share a renderer but have separate command targets.
	if (source === "command" && focused instanceof StderrModalComponent && top === focused) return true;
	if (!canUsePopup(tui) || (top && !isPopupRoot(tui, top))) return false;
	return !focused || focused === getMainEditor(tui) || isPopupRoot(tui, focused);
}

export function showStderrModal(
	tui: TUI,
	buffer: StderrLogBuffer,
	getTheme: () => Theme,
	owner: OverlayOwner = standalone,
	source: "mouse" | "command" | "shortcut" = "mouse",
): boolean {
	if (!owner.ensureCurrent() || owner.modal) return false;
	if (source !== "shortcut" && !canUseStderr(tui, source)) return false;

	// An independent runner's command may be stacked over another log reader.
	// In that case let Pi restore the underlying overlay through its focus chain.
	const restoreEditor = source !== "command" || canUsePopup(tui);
	let visit: PopupVisit | undefined;
	const modal = new StderrModalComponent({
		owner,
		buffer,
		tui,
		getTheme,
		onClose() {
			visit?.release();
			if (owner.modal === modal) owner.modal = undefined;
			// Pi's preFocus may be an editor that was replaced during this visit.
			// Never redirect focus away from a dialog now covering the panel.
			if (restoreEditor && modal.focused && owner.isRunnerActive()) {
				const editor = getMainEditor(tui);
				if (editor) tui.setFocus(editor);
			}
		},
	});
	try {
		visit = claimPopup(tui, modal, () => modal.dispose());
		owner.modal = modal;
		modal.mount({
			anchor: "center",
			width: "85%",
			minWidth: 40,
			maxHeight: "100%",
		});
	} catch {
		modal.dispose();
		return false;
	}

	// A failed or synchronously closed mount must not consume F7 or retire the toast.
	if (owner.modal !== modal) return false;
	if (source === "shortcut" && !modal.focused) {
		modal.dispose();
		return false;
	}
	owner.toast?.dispose();
	return true;
}

export function dismissStderrModal(): void {
	standalone.modal?.dispose();
}

export function isStderrModalActive(owner: OverlayOwner = standalone): boolean {
	return owner.modal !== undefined;
}
