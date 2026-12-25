import type { Component, Editor, TUI } from "@earendil-works/pi-tui";
import { supportsEditorLayout, type VisualEditor } from "../../shared/editor/visual-map.ts";

// The interactive TUI forwards both methods to its current renderer. Neither
// is guaranteed by a minimal TUI implementation, so require the live host.
interface EditorHost {
	getFocusedComponent?(): Component | null;
	isComponentMounted?(component: Component): boolean;
}

type DraftEditor = VisualEditor & Pick<Editor, "getText" | "insertTextAtCursor"> & {
	isInPaste: boolean;
	disposed?: boolean;
};

/** Bind the owner before the overlays take focus, never a snapshot of the draft. */
export function captureDraft(tui: TUI): ((reference: string) => boolean) | undefined {
	const host = tui as TUI & EditorHost;
	const owner = host.getFocusedComponent?.();
	if (!owner || !supportsEditorLayout(owner, ["getText", "insertTextAtCursor"])) return;
	const editor = owner as unknown as DraftEditor;
	return reference => {
		if (!host.isComponentMounted?.(owner) || editor.disposed || editor.isInPaste !== false) return false;
		const { state } = editor;
		if (!Array.isArray(state?.lines) || !state.lines.length) return false;
		const before = editor.getText();
		if (before !== state.lines.join("\n")) return false;
		const suffix = before ? `\n\n${reference}` : reference;
		// setText clears Pi's paste registry; simulated paste can replace a selection
		// or reinterpret terminal sequences. Only move the logical caret, then let
		// Pi perform one undoable insertion, without dispatching any key events.
		state.cursorLine = state.lines.length - 1;
		editor.setCursorCol(state.lines[state.cursorLine].length);
		editor.insertTextAtCursor(suffix);
		return editor.getText() === before + suffix;
	};
}
