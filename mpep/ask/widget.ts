import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	mixColors,
	rgbColor,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { AskCard } from "../shared/ask.ts";
import { canUsePopup, claimPopup, hasPopup, popupPress, type PopupVisit } from "../shared/exclusive-popup.ts";
import { createEditorBorder, type EditorAnchor, type EditorBorderHandle } from "../shared/editor/border.ts";
import { t } from "../shared/i18n/index.ts";
import { showShortcutHints } from "../shared/interaction/hints.ts";
import {
	registerInteraction,
	type InteractionBinding,
	type InteractionSource,
} from "../shared/interaction/shortcuts.ts";
import { AskPanel } from "./panel.ts";

const WIDGET_KEY = "mpep-ask-bridge";
const PANEL_WIDTH = 68;
const PULSE_MS = 2400;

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
		if (!tui || !canUsePopup(tui) || (event.type === "click" && !this.pressedHere?.())) {
			this.pressedHere = undefined;
			return { handled: true };
		}
		const result = super.handleMouse(event);
		if (event.type === "press") this.pressedHere = result?.handled ? popupPress(tui) : undefined;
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
	let tui: TUI | undefined;
	let border: EditorBorderHandle | undefined;
	let overlay: OverlayHandle | undefined;
	let placement: OverlayOptions | undefined;
	let interaction: InteractionBinding | undefined;
	let visit: PopupVisit | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let started = 0;
	let count = 0;
	let scheduled = false;
	let disposed = false;

	const canInteract = () => !disposed && !!tui && canUsePopup(tui);

	const panel = new WidgetPanel({
		theme: () => ui.theme,
		focusHint: () => interaction?.hint() ?? "",
		close: collapse,
		confirm(id, answer) {
			// A click may have been dispatched from the previous frame. Do not
			// answer a replacement card, or call the core after teardown.
			if (!canInteract() || !visit || readPending()[0]?.questionId !== id) return false;
			try {
				confirm(id, answer);
				return true;
			} catch {
				// The inbox rolls back a synchronous delivery failure. Keep the draft editable.
				ui.notify(t("ask.panel.retry"), "error");
				return false;
			}
		},
	}, () => visit && !disposed ? tui : undefined);

	function releasePanel(): void {
		// A preview may outlive its original editor. Only redirect our own
		// focus, never a dialog that has since opened above the card.
		if (panel.focused) {
			const editor = border?.getEditor() ?? null;
			if (overlay) overlay.unfocus({ target: editor });
			else tui?.setFocus(editor);
		}
		overlay?.hide();
		overlay = undefined;
		placement = undefined;
		panel.detach();
	}

	function expand(): void {
		if (!tui || visit) return;
		visit = claimPopup(tui, panel, collapse);
	}

	function collapse(): void {
		visit?.release();
		visit = undefined;
		releasePanel();
		tui?.requestRender();
	}

	function usableAnchor(click?: EditorAnchor): EditorAnchor | undefined {
		const anchor = border?.getAnchor() ?? click;
		if (!anchor || !tui) return;
		const { columns, rows } = tui.terminal;
		if (Math.min(anchor.width, columns) < 10 || Math.min(anchor.row, rows) < 3) return;
		return anchor;
	}

	function canHandle(source: InteractionSource): boolean {
		if (disposed || !tui) return false;
		if (source === "panel") return !!visit;
		if (!border?.getEditor()) return false;
		if (tui.mode === "fullscreen") return !!usableAnchor();
		return tui.terminal.columns >= 10 && tui.terminal.rows >= 6;
	}

	function position(click?: EditorAnchor): void {
		if (disposed || !visit || !tui || tui.mode !== "fullscreen") return;
		const anchor = usableAnchor(click);
		if (!anchor) {
			// Preserve expansion intent through transient dialog mounts and tiny
			// terminal sizes, but never leave an invisible keyboard target behind.
			if (overlay || panel.focused) releasePanel();
			return;
		}
		// A renderer switch can carry the focused inline panel into fullscreen.
		// Otherwise wait for the editor, not a temporary dialog, to own focus.
		if (!overlay && !panel.focused && !border?.getEditor()?.focused) return;
		const { columns, rows } = tui.terminal;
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
		if (visit) return collapse();
		expand();
		position(click);
		tui?.requestRender();
	}

	function onKey(source: InteractionSource): boolean {
		if (!tui) return false;
		if (source === "panel") {
			collapse();
			return true;
		}

		// A visible preview still belongs to the editor until explicitly focused.
		// Claiming a new visit first lets a yielding peer restore the editor.
		const wasOpen = !!visit;
		expand();
		if (tui.mode === "fullscreen") {
			position();
			overlay?.focus();
		} else if (border?.getEditor()?.focused) {
			tui.setFocus(panel);
		}
		if (!panel.focused && !wasOpen) collapse();
		return panel.focused;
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
			// A new batch may announce itself only in an idle UI. A busy arrival
			// updates the counter, never a deferred request to open on peer close.
			if (tui && !hasPopup(tui) && canUsePopup(tui)) expand();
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
		interaction?.dispose();
		collapse();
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
					: ui.theme.fg(visit ? "accent" : "muted", "ask");
				return interaction?.label(label) ?? label;
			},
			captureClick: () => popupPress(host),
			onClick(event) {
				toggle({ row: event.screenY, col: event.screenX - event.x, width: event.width });
			},
		});
		interaction = registerInteraction(host, ui, "ask", {
			getEditor: border.getEditor,
			getPanel: () => visit && panel,
			// A peer can close this visit without discarding the current draft.
			allowSwitch: () => true,
			canHandle,
			onKey,
		});
		border.sync();
		return {
			render(width) {
				if (disposed) return [];
				border?.sync();
				const checkHint = host.mode === "fullscreen" && showShortcutHints(host);
				if (!visit && !checkHint) return [];
				// Regular terminals have no mouse viewport. Render directly above
				// the editor so even a short transcript leaves the prompt visible.
				if (host.mode === "regular") {
					panel.maxHeight = Math.floor(host.terminal.rows / 2);
					if (width >= 10 && panel.maxHeight >= 3) return panel.render(width);
				}
				if (!scheduled) {
					scheduled = true;
					// Layout settles after measurement. On first paint or a dock resize,
					// even a closed Ask may need to gain or lose its fullscreen hint.
					const hadRoom = checkHint && !!usableAnchor();
					queueMicrotask(() => {
						scheduled = false;
						if (disposed) return;
						if (host.mode === "fullscreen") {
							if (visit) position();
							if (checkHint && hadRoom !== !!usableAnchor()) host.requestRender();
						} else if (panel.focused) releasePanel();
					});
				}
				return [];
			},
			invalidate() { panel.invalidate(); },
			dispose: cleanup,
		};
	});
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
