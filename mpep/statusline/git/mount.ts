/** One footer owns the Git shortcut, pending probe and popup together. */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { getMainEditor } from "../../shared/editor/border.ts";
import { canUsePopup, isPopupRoot, popupPress } from "../../shared/exclusive-popup.ts";
import type { GitStatusTracker } from "../../shared/git/status.ts";
import { registerInteraction } from "../../shared/interaction/shortcuts.ts";
import type { GitPreviewPanel, showGitPreview } from "./preview.ts";

export function mountGitBrowser(
	tui: TUI,
	ui: ExtensionUIContext,
	tracker: GitStatusTracker,
	openPreview: typeof showGitPreview,
) {
	const host = tui as TUI & {
		getFocusedComponent?(): Component | null;
		getTopmostVisibleOverlay?(): { component: Component } | undefined;
	};
	let panel: GitPreviewPanel | undefined;
	let close: (() => void) | undefined;
	let pending: ((root: string | null) => void) | undefined;
	let press: (() => boolean) | undefined;
	let disposed = false;

	// A selector can replace the editor without being an overlay. Conversely,
	// a visible approval can lose focus without relinquishing its input slot.
	function canOpen(): boolean {
		if (disposed || !canUsePopup(tui)) return false;
		const top = host.getTopmostVisibleOverlay?.()?.component;
		if (top && !isPopupRoot(tui, top)) return false;
		const focused = host.getFocusedComponent?.();
		if (!focused) return !host.getFocusedComponent;
		if (isPopupRoot(tui, focused)) return true;
		const editor = getMainEditor(tui);
		return focused === editor && editor.focused && !editor.isShowingAutocomplete?.() && !Reflect.get(editor, "isInPaste");
	}

	function updated(): void {
		if (disposed || !pending) return;
		const root = tracker.getPreviewRoot();
		if (root === undefined) return;
		// Consume even a failed gesture. A later background recovery cannot open it.
		const deliver = pending;
		pending = undefined;
		deliver(root);
	}

	function open(root?: string): () => void {
		pending = undefined;
		close = openPreview({
			tui,
			theme: () => ui.theme,
			root,
			onMount: mounted => { panel = mounted; },
			requestRoot(ready) {
				pending = ready;
				tracker.refresh({ manual: true });
			},
			onClose() {
				pending = undefined;
				panel = undefined;
				close = undefined;
			},
		});
		return close;
	}

	const binding = registerInteraction(tui, ui, "git", {
		getEditor: () => getMainEditor(tui),
		getPanel: () => panel,
		allowSwitch: () => !!panel?.acceptsShortcut,
		canHandle(source) {
			if (disposed) return false;
			if (panel) return panel.acceptsShortcut && source !== "peer";
			return !!tracker.getSnapshot() && !!getMainEditor(tui) &&
				tui.terminal.columns >= 8 && tui.terminal.rows >= 5;
		},
		onKey() {
			if (close) {
				close();
				return true;
			}
			// F6 claims and focuses the loading view now. Only its data waits
			// for the manual probe; completion never takes focus or opens a view.
			const dismiss = open();
			if (panel?.focused && isPopupRoot(tui, panel)) return true;
			dismiss();
			return false;
		},
	});

	return {
		label: binding.label,
		updated,
		press() { press = popupPress(tui); },
		click(count: number) {
			const valid = press;
			press = undefined;
			if (disposed || !(valid?.() ?? canUsePopup(tui))) return;
			if (count === 1) {
				if (!close) pending = undefined;
				tracker.refresh({ manual: true });
			} else if (count === 2) {
				if (close) return close();
				if (!canOpen()) return;
				const current = popupPress(tui);
				const owner = host.getFocusedComponent?.();
				pending = root => {
					if (root && current() && owner === host.getFocusedComponent?.() && canOpen()) open(root);
				};
				updated();
			}
		},
		dispose() {
			disposed = true;
			binding.dispose();
			pending = undefined;
			close?.();
		},
	};
}
