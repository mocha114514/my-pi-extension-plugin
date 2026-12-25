import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	mixColors,
	rgbColor,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { AskCard } from "../shared/ask.ts";
import { canUsePanels, hasBtw, panelPress, watchSidePanel } from "../shared/editor/ask-list.ts";
import { createEditorBorder, type EditorAnchor, type EditorBorderHandle } from "../shared/editor/border.ts";
import { t } from "../shared/i18n/index.ts";
import { AskPanel } from "./panel.ts";

const WIDGET_KEY = "mpep-ask-bridge";
const PANEL_WIDTH = 68;
const PULSE_MS = 2400;

// Never reserve a command or replace the main editor. Prefer a function key not
// assigned to a Pi action; printable input always goes to the actual focus owner.
function answerKey() {
	const used = new Set(Object.values(getKeybindings().getResolvedBindings()).flat());
	const candidates = [Key.f6, Key.f7, Key.f8, Key.f9, Key.f4] as const;
	return candidates.find(key => !used.has(key));
}

function pendingLabel(theme: Theme, count: number, elapsed: number): string {
	const text = `ask ${count}`;
	// Keep the hue stable even in a theme where muted and accent are identical.
	// Both endpoints retain contrast; the number shares the same color span.
	if (!theme.colors || !theme.style) return theme.fg("accent", text);
	const amount = (1 - Math.cos(elapsed * 2 * Math.PI / PULSE_MS)) / 2;
	const accent = theme.colors.accent;
	const dark = mixColors(accent, rgbColor(0, 0, 0), 0.38, "srgb");
	const light = mixColors(accent, rgbColor(255, 255, 255), theme.appearance === "light" ? 0.18 : 0.42, "srgb");
	return theme.style(text, { fg: mixColors(dark, light, amount, "srgb") });
}

// Pi sends a captured click back to the original component, even if the
// overlay was removed and remounted between press and release. The draft
// belongs to the card, but the press belongs to a single mount.
class WidgetPanel extends AskPanel {
	private pressedHere?: () => boolean;

	constructor(host: ConstructorParameters<typeof AskPanel>[0], private readonly currentTui: () => TUI | undefined) {
		super(host);
	}

	detach(): void {
		this.pressedHere = undefined;
		this.invalidate();
	}

	override handleMouse(event: TuiMouseEvent) {
		// Pi can still dispatch to the uncovered part of a card below a modal.
		const tui = this.currentTui();
		if (!tui || !canUsePanels(tui) || (event.type === "click" && !this.pressedHere?.())) {
			this.pressedHere = undefined;
			return { handled: true };
		}
		const result = super.handleMouse(event);
		if (event.type === "press") this.pressedHere = result?.handled ? panelPress(tui) : undefined;
		if (event.type === "click") this.pressedHere = undefined;
		return result;
	}
}

export function installAskWidget(
	ctx: ExtensionContext,
	readPending: () => readonly AskCard[],
	confirm: (questionId: string, answer: string) => void,
): { changed(): void; dispose(): void } {
	if (ctx.mode !== "tui" || !ctx.hasUI) return { changed() {}, dispose() {} };

	const ui = ctx.ui;
	const key = answerKey();
	let tui: TUI | undefined;
	let border: EditorBorderHandle | undefined;
	let overlay: OverlayHandle | undefined;
	let placement: OverlayOptions | undefined;
	let unsubscribe: (() => void) | undefined;
	let unwatchSide: (() => void) | undefined;
	let closeSide: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let started = 0;
	let count = 0;
	let expanded = false;
	let scheduled = false;
	let disposed = false;

	// Temporary suspension must not overwrite the user's expansion choice or
	// freeze the queue: changed() still handles arrivals and withdrawals.
	const shouldShow = () => expanded && !closeSide;
	const canInteract = () => !disposed && !!tui && canUsePanels(tui);

	const panel = new WidgetPanel({
		theme: () => ui.theme,
		key: key?.toUpperCase(),
		close: collapse,
		confirm(id, answer) {
			// A click may have been dispatched from the previous frame. Do not
			// answer a replacement card, or call the core after teardown.
			if (!canInteract() || !shouldShow() || readPending()[0]?.questionId !== id) return false;
			try {
				confirm(id, answer);
				return true;
			} catch {
				// The inbox rolls back a synchronous delivery failure. Keep the draft editable.
				ui.notify(t("ask.panel.retry"), "error");
				return false;
			}
		},
	}, () => shouldShow() && !disposed ? tui : undefined);

	function releasePanel(): void {
		// Only remove our handle, even if another extension has a dialog above it.
		if (overlay) overlay.hide();
		else if (panel.focused && tui) tui.setFocus(border?.getEditor() ?? null);
		overlay = undefined;
		placement = undefined;
		panel.detach();
	}

	function collapse(): void {
		expanded = false;
		releasePanel();
		tui?.requestRender();
	}

	function position(click?: EditorAnchor): void {
		if (disposed || !shouldShow() || !tui || tui.mode !== "fullscreen") return;
		const anchor = border?.getAnchor() ?? click;
		const { columns, rows } = tui.terminal;
		if (!anchor || Math.min(anchor.width, columns) < 10 || Math.min(anchor.row, rows) < 3) {
			// Preserve expansion intent through transient dialog mounts and tiny
			// terminal sizes, but never leave an invisible keyboard target behind.
			if (overlay) releasePanel();
			return;
		}
		// Defer mounting while another dialog owns the keyboard. An overlay remembers
		// its initial focus target; a temporary dialog is not a safe return target.
		if (!overlay && !border?.getEditor()?.focused) return;
		const width = Math.min(PANEL_WIDTH, columns, anchor.width);
		const height = Math.min(rows, anchor.row);
		const col = Math.max(0, Math.min(columns, anchor.col + anchor.width) - width);
		const bottom = rows - height;
		if (placement?.width === width && placement.col === col && placement.maxHeight === height &&
			typeof placement.margin === "object" && placement.margin.bottom === bottom) return;

		// Keep the handle stable. Pi retains this options object, and bottom
		// anchoring lets shorter cards grow upwards without measuring twice.
		panel.maxHeight = height;
		placement ??= { anchor: "bottom-right", nonCapturing: true };
		placement.width = width;
		placement.col = col;
		placement.maxHeight = height;
		placement.margin = { bottom };
		if (!overlay) overlay = tui.showOverlay(panel, placement);
		else tui.requestRender();
	}

	function toggle(click: EditorAnchor): void {
		if (!canInteract()) return;
		if (shouldShow()) return collapse();
		closeSide?.();
		expanded = true;
		position(click);
		tui?.requestRender();
	}

	function onKey(data: string) {
		if (disposed || !tui || !key || !matchesKey(data, key)) return;
		if (isKeyRelease(data) || isKeyRepeat(data) || !canInteract()) return;
		if (panel.focused) {
			collapse();
			return { consume: true };
		}
		// Do not steal focus from a selector, an approval dialog or another overlay.
		if (!border?.getEditor()?.focused && !(closeSide && hasBtw(tui))) return;
		closeSide?.();
		expanded = true;
		if (tui.mode === "fullscreen") {
			position();
			overlay?.focus();
		} else if (tui.terminal.columns >= 10 && tui.terminal.rows >= 6) {
			tui.setFocus(panel);
		}
		tui.requestRender();
		return { consume: true };
	}

	function changed(): void {
		if (disposed) return;
		const pending = readPending();
		const wasEmpty = count === 0;
		count = pending.length;
		panel.update(pending[0], count);
		// Only an empty -> nonempty edge opens a batch. Appending or advancing
		// within the same batch never undoes an explicit collapse.
		if (wasEmpty && count) {
			expanded = true;
			started = Date.now();
			timer = setInterval(() => tui?.requestRender(), 60);
			timer.unref?.();
		} else if (!wasEmpty && !count) {
			clearInterval(timer);
			timer = undefined;
			collapse();
			return;
		}
		position();
		tui?.requestRender();
	}

	function cleanup(): void {
		if (disposed) return;
		disposed = true;
		clearInterval(timer);
		unsubscribe?.();
		unwatchSide?.();
		releasePanel();
		panel.update(undefined, 0);
		border?.dispose();
		tui = undefined;
	}

	ui.setWidget(WIDGET_KEY, host => {
		tui = host;
		border = createEditorBorder(host, {
			position: "right",
			order: -1, // Immediately before List's default-order label, regardless of load order.
			label() {
				const label = count ? pendingLabel(ui.theme, count, Date.now() - started)
					: ui.theme.fg(shouldShow() ? "accent" : "muted", "ask");
				return host.mode === "regular" && key ? `${label} ${key.toUpperCase()}` : label;
			},
			onClick(event) {
				toggle({ row: event.screenY, col: event.screenX - event.x, width: event.width });
			},
		});
		border.sync();
		unwatchSide = watchSidePanel(host, panel, close => {
			closeSide = close;
			// Removing our own handle lets Pi restore the editor or keep a dialog
			// focused. Remounting is non-capturing; only an explicit key takes focus.
			if (close) releasePanel();
			else position();
		});
		return {
			render(width) {
				if (disposed) return [];
				border?.sync();
				if (!shouldShow()) return [];
				// Regular terminals have no mouse viewport. Render directly above
				// the editor so even a short transcript leaves the prompt visible.
				if (host.mode === "regular") {
					panel.maxHeight = Math.floor(host.terminal.rows / 2);
					if (width >= 10 && panel.maxHeight >= 3) return panel.render(width);
				}
				if (!scheduled) {
					scheduled = true;
					// Widget measurement comes before the final dock layout. Re-anchor
					// after it settles, including editor growth and renderer changes.
					queueMicrotask(() => {
						scheduled = false;
						if (disposed || !shouldShow()) return;
						if (host.mode === "fullscreen") position();
						else if (panel.focused) releasePanel();
					});
				}
				return [];
			},
			invalidate() { panel.invalidate(); },
			dispose: cleanup,
		};
	});
	if (key) unsubscribe = ui.onTerminalInput(onKey);
	changed();
	return {
		changed,
		dispose() {
			if (disposed) return;
			cleanup();
			ui.setWidget(WIDGET_KEY, undefined);
		},
	};
}
