import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth, type Component, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import { createEditorBorder } from "../shared/editor/border.ts";
import { claimPopup, type PopupVisit } from "../shared/exclusive-popup.ts";
import { registerInteraction, type InteractionBinding } from "../shared/interaction/shortcuts.ts";
import { visible } from "./preview-content.ts";
import { Reader, type ReadingView } from "./reader.ts";
import { hasRegularTurn } from "./reading-content.ts";
import { RegularPanel } from "./regular-panel.ts";
import type { NavigatorMount } from "./viewport-adapter.ts";

interface Visit {
	view: ReadingView;
	reader: Reader;
	owner: PopupVisit;
	editor: Component;
	overlay?: OverlayHandle;
}

/** One binding per live widget. Pi keeps this reference across renderer swaps,
 * but editors, overlays and the actual fullscreen rail can all be replaced. */
export function installReadingHost(
	tui: TUI,
	ui: Pick<ExtensionUIContext, "theme" | "onTerminalInput">,
	navigator: NavigatorMount,
) {
	let visit: Visit | undefined;
	let disposed = false;
	let binding: InteractionBinding;
	const theme = () => ui.theme;
	const border = createEditorBorder(tui, {
		position: "right",
		order: 5,
		label() {
			const target = visit?.reader.targetLabel;
			if (target && visit?.view.panel.focused) {
				const label = truncateToWidth(replaceControlCharacters(visible(target)), 24, "…");
				return ui.theme.fg("accent", `◀ ${label}`);
			}
			const hint = binding.hint();
			if (visit?.view.panel.focused && !visit.reader.onRail) return ui.theme.fg("accent", "↕ read");
			return hint ? ui.theme.fg(visit ? "accent" : "muted", `read ${hint}`) : "";
		},
	});

	function close(): void {
		if (!visit) return;
		const { overlay, owner, view } = visit;
		visit = undefined;
		border.sync();
		const editor = border.getEditor() ?? null;
		// A modal may have taken focus since F8. Never redirect that modal's
		// input. Pi removes our overlay by handle, not by popping its stack.
		if (overlay) {
			if (overlay.isFocused()) overlay.unfocus({ target: editor });
			overlay.hide();
		} else if (view.panel.focused) tui.setFocus(editor);
		view.stop();
		owner.release();
		tui.requestRender();
	}

	function activate(): boolean {
		border.sync();
		const editor = border.getEditor();
		if (!editor || disposed) return false;
		if (visit) {
			if (visit.view.panel.focused) close();
			else if (visit.overlay) visit.overlay.focus();
			else tui.setFocus(visit.view.panel);
			return true;
		}
		const regular = tui.mode === "regular";
		const view = regular ? new RegularPanel(tui, theme) : navigator.reading(tui);
		if (!view) return false;
		const reader: Reader = new Reader(view, theme, () => {
			if (visit?.reader === reader) close();
		});
		if (!view.start(reader)) {
			view.stop();
			return false;
		}
		// Only retire a peer after a usable first page was found. Claim before
		// showing the overlay so preFocus is the editor, not the yielding panel.
		const owner = claimPopup(tui, view.panel, close);
		const opened: Visit = { view, reader, owner, editor };
		visit = opened;
		try {
			if (regular) opened.overlay = tui.showOverlay(view.panel, { width: "100%", maxHeight: "100%" });
			else tui.setFocus(view.panel);
			if (!view.panel.focused) close();
			return view.panel.focused;
		} catch (error) {
			close();
			throw error;
		}
	}

	binding = registerInteraction(tui, ui, "reading", {
		getEditor: border.getEditor,
		getPanel: () => visit?.view.panel,
		allowSwitch: () => !visit?.reader.nested,
		canHandle(source) {
			if (disposed || !border.getEditor()) return false;
			if (source === "panel") return !!visit && !visit.reader.nested;
			if (tui.mode === "regular") return tui.terminal.columns >= 8 && tui.terminal.rows >= 4 && hasRegularTurn(tui);
			return !!navigator.reading(tui);
		},
		onKey: activate,
	});
	border.sync();

	return {
		sync() {
			if (disposed) return;
			border.sync();
			if (!visit) return;
			const editor = border.getEditor();
			if (visit.editor !== editor || editor?.focused || !!visit.overlay !== (tui.mode === "regular")) close();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			binding.dispose();
			close();
			border.dispose();
		},
	};
}
