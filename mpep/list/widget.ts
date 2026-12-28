import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { canUsePopup, claimPopup, isPopupRoot, popupPress, type PopupVisit } from "../shared/exclusive-popup.ts";
import { createEditorBorder, type EditorAnchor, type EditorBorderHandle } from "../shared/editor/border.ts";
import { t } from "../shared/i18n/index.ts";
import { showShortcutHints } from "../shared/interaction/hints.ts";
import { registerInteraction, type InteractionBinding, type InteractionSource } from "../shared/interaction/shortcuts.ts";
import type { ListState } from "./model.ts";
import { ListPanel, PANEL_WIDTH } from "./panel.ts";

const WIDGET_KEY = "mpep-list-bridge";

interface PanelBounds {
	width: number;
	height: number;
	col: number;
}

export interface ListWidget {
	changed(): void;
	/** Direct fullscreen previews stay passive; the slash command requests keyboard focus. */
	toggle(source?: "keyboard" | "mouse"): void;
	dispose(): void;
}

// A click outside an approval can leave it visible but no longer focused.
// The shared router checks this for F3; command and mouse entry need it too.
function available(tui: TUI, editor?: Component): boolean {
	if (!canUsePopup(tui)) return false;
	const host = tui as TUI & {
		getFocusedComponent?(): Component | null;
		getTopmostVisibleOverlay?(): { component: Component } | undefined;
	};
	const focused = host.getFocusedComponent?.();
	if (editor && focused !== editor && !(focused && isPopupRoot(tui, focused))) return false;
	const top = host.getTopmostVisibleOverlay?.()?.component;
	return !top || isPopupRoot(tui, top);
}

/** Pi may deliver a mouse-up after a dialog or a different visit has intervened. */
class MountedPanel extends ListPanel {
	private press?: () => boolean;

	constructor(private readonly tui: TUI, ...args: ConstructorParameters<typeof ListPanel>) {
		super(...args);
	}

	override handleMouse(event: TuiMouseEvent) {
		if (!isPopupRoot(this.tui, this) || !available(this.tui)) return { handled: true };
		if (event.type === "press") this.press = popupPress(this.tui);
		if (event.type === "click") {
			const valid = this.press;
			this.press = undefined;
			if (!valid?.()) return { handled: true };
		}
		return super.handleMouse(event);
	}
}

/** Capture the TUI without replacing the editor, footer, or another plugin's widget. */
export function installListWidget(
	ctx: ExtensionContext,
	readState: (listNumber?: number) => ListState | undefined,
	readCount?: () => number,
): ListWidget {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		return { changed() {}, toggle() {}, dispose() {} };
	}
	const ui = ctx.ui;
	let tui: TUI | undefined;
	let border: EditorBorderHandle | undefined;
	let interaction: InteractionBinding | undefined;
	let panel: MountedPanel | undefined;
	let overlay: OverlayHandle | undefined;
	let placement: OverlayOptions | undefined;
	let visit: PopupVisit | undefined;
	let disposed = false;
	let scheduled = false;

	function close(): void {
		if (!visit) return;
		const editor = border?.getEditor();
		if (overlay) {
			// The original preFocus may be an editor Pi has since replaced.
			// Never redirect input away from a dialog covering this panel.
			if (overlay.isFocused() && editor) overlay.unfocus({ target: editor });
			overlay.hide();
		} else if (panel?.focused) {
			tui?.setFocus(editor ?? null);
		}
		overlay = undefined;
		placement = undefined;
		visit.release();
		visit = undefined;
		tui?.requestRender();
	}

	// Explicit dismissal resets the view. A switch to a peer only releases
	// the visit, preserving the scroll position, folds and history selection.
	function dismiss(): void {
		close();
		panel?.resetNavigation();
	}

	function bounds(click?: EditorAnchor, inlineWidth?: number): PanelBounds | undefined {
		if (!tui || !border?.getEditor()) return;
		const { columns, rows } = tui.terminal;
		if (tui.mode === "regular") {
			const width = Math.min(columns, inlineWidth ?? columns);
			const height = Math.floor(rows / 2);
			if (width >= 8 && height >= 3) return { width, height, col: 0 };
			return;
		}
		const anchor = border.getAnchor() ?? click;
		if (!anchor) return;
		const width = Math.min(PANEL_WIDTH, anchor.width, columns);
		const height = Math.min(rows, anchor.row);
		if (width < 8 || height < 3) return;
		const col = Math.max(0, Math.min(anchor.col + anchor.width, columns) - width);
		return { width, height, col };
	}

	function canHandle(source: InteractionSource): boolean {
		return !disposed && (source === "panel" ? !!visit : !!bounds());
	}

	function position({ width, height, col }: PanelBounds): void {
		if (!tui || !panel) return;
		const bottom = tui.terminal.rows - height;
		if (placement?.width === width && placement.col === col && placement.maxHeight === height &&
			typeof placement.margin === "object" && placement.margin.bottom === bottom) return;

		// Pi keeps this options object. A bottom anchor follows folds without
		// removing the focused overlay or remeasuring its content to place it.
		panel.configure(width, height);
		placement ??= { anchor: "bottom-right", nonCapturing: true };
		placement.width = width;
		placement.maxHeight = height;
		placement.col = col;
		placement.margin = { bottom };
		if (!overlay) overlay = tui.showOverlay(panel, placement);
		else tui.requestRender();
	}

	function activate(source: "shortcut" | "keyboard" | "mouse", click?: EditorAnchor): boolean {
		if (disposed || !tui || !panel || !available(tui, border?.getEditor())) return false;
		// F3 takes over an existing mouse preview instead of closing it.
		if (visit && (source !== "shortcut" || panel.focused)) {
			dismiss();
			return true;
		}
		const room = bounds(click);
		if (!room) {
			if (source !== "shortcut") ui.notify(t("list.noRoom"), "warning");
			return false;
		}

		const wasOpen = !!visit;
		visit ??= claimPopup(tui, panel, close);
		try {
			if (tui.mode === "fullscreen") {
				position(room);
				if (source === "mouse") return !!overlay;
				overlay?.focus();
			} else {
				panel.configure(room.width, room.height);
				tui.setFocus(panel);
				tui.requestRender();
			}
			if (!panel.focused && !wasOpen) close();
			return panel.focused;
		} catch (error) {
			close();
			throw error;
		}
	}

	function afterLayout(host: TUI): void {
		const checkHint = showShortcutHints(host);
		if (scheduled || (!visit && !checkHint)) return;
		scheduled = true;
		const hadRoom = checkHint && !!bounds();
		// Dock measurement precedes the final layout. Even a closed panel may
		// gain or lose its F3 label after the first paint or an editor resize.
		queueMicrotask(() => {
			scheduled = false;
			if (disposed || host.mode !== "fullscreen") return;
			const room = bounds();
			if (visit) {
				if (room) position(room);
				else close();
			}
			if (checkHint && hadRoom !== !!room) host.requestRender();
		});
	}

	// Pi can replace the named widget before the old owner disposes it.
	function cleanup(): void {
		if (disposed) return;
		disposed = true;
		interaction?.dispose();
		close();
		border?.dispose();
		tui = undefined;
	}

	ui.setWidget(WIDGET_KEY, host => {
		tui = host;
		panel = new MountedPanel(host, readState, () => ui.theme, readCount, dismiss);
		border = createEditorBorder(host, {
			position: "right",
			label: () => ui.theme.fg(visit ? "accent" : "muted", interaction?.label("list") ?? "list"),
			captureClick: () => popupPress(host),
			onClick(event) {
				activate("mouse", { row: event.screenY, col: event.screenX - event.x, width: event.width });
			},
		});
		interaction = registerInteraction(host, ui, "list", {
			getEditor: border.getEditor,
			getPanel: () => visit && panel,
			allowSwitch: () => true,
			canHandle,
			onKey: () => activate("shortcut"),
		});
		border.sync();
		return {
			render(width) {
				if (disposed || !panel) return [];
				border?.sync();
				if (host.mode === "fullscreen") {
					afterLayout(host);
					return [];
				}
				// Regular mode has no painted viewport anchor. Use the actual
				// above-editor slot so a short transcript still leaves a prompt.
				if (!visit) return [];
				const room = bounds(undefined, width);
				if (!room || overlay) {
					close();
					return [];
				}
				panel.configure(room.width, room.height);
				return panel.render(room.width);
			},
			invalidate() { panel?.invalidate(); },
			dispose: cleanup,
		};
	});

	return {
		changed() {
			panel?.invalidate();
			tui?.requestRender();
		},
		toggle(source = "mouse") { activate(source); },
		dispose() {
			if (disposed) return;
			cleanup();
			ui.setWidget(WIDGET_KEY, undefined);
		},
	};
}
