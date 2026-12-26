import { AsyncLocalStorage } from "node:async_hooks";
import {
	canKillSelectAll,
	isTranscriptSelection,
	screenGraphemes,
	watchEditorDrag,
	type EditorBox,
	type NativeSelection,
	type SelectionPoint,
	type VisibleRows,
} from "./editor-reflow.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";
import { TOP_BORDER_MIN_WIDTH } from "../shared/editor/border.ts";
import {
	editorPadding,
	logicalColumn,
	readEditorLayout,
	supportsEditorLayout,
	visualMaps,
	type VisualEditor,
	type VisualLayout,
} from "../shared/editor/visual-map.ts";
import { CustomEditor, copyToClipboard, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	type TuiAltScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

const PASTE_START = "\x1b[200~";
const PASTE_MARKER = /^\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]$/;
const BAR_CURSOR = "\x1b[5 q";
const DEFAULT_CURSOR = "\x1b[0 q";

// Pi exposes resetting and copying, but not selection coordinates or pre-insertion hooks.
interface NativeSelectionReader {
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	getSelectionBounds?(): NativeSelection | undefined;
	getActiveSelectionText?(): string | undefined;
}

// Only a projected editor layout carries these spans. They use the same
// visual UTF-16 offsets as its rows, not screen cells or buffer offsets.
interface SelectionLayout extends VisualLayout {
	chips?: readonly (readonly { start: number; end: number }[] | undefined)[];
}

interface EditorInsertionInternals extends VisualEditor {
	getPaddingX(): number;
	isInPaste: boolean;
	pasteBuffer: string;
	pasteCounter: number;
	pastes: Map<number, string>;
	killRing: { push(text: string, options: { prepend: boolean; accumulate: boolean }): void };
	pushUndoSnapshot(): void;
	cancelAutocomplete(): void;
	exitHistoryBrowsing(): void;
	expandPasteMarkers(text: string): string;
	insertCharacter(text: string, skipUndoCoalescing?: boolean): void;
	insertTextAtCursorInternal(text: string): void;
	lastAction: string | null;
}

interface EditorServices {
	copyText?: typeof copyToClipboard;
	notifyError?: (message: string) => void;
}

interface SelectionSnapshot {
	version: number;
	cursor: { line: number; col: number };
	buffer: string;
	expandedBuffer: string;
	internal: InternalSelection | null;
	native: NativeSelection | undefined;
	nativeText: string | undefined;
	range: EditorRange | null;
}

interface ClipboardRequest {
	source: "keyboard" | "right";
	editor: StylizedDesignEditor;
	id: symbol;
	selection: SelectionSnapshot;
}

const clipboardContext = new AsyncLocalStorage<ClipboardRequest>();

interface EditorRange {
	startLine: number;
	startCol: number;
	endLine: number;
	endCol: number;
	selectedText: string;
	expandedMarker?: boolean;
}

// null means no draft range. An obscured editor drag or unverified marker
// expansion must suppress cursor edits: falling back could delete a neighbor.
type DraftSelection = EditorRange | null | undefined;

/**
 * Editor-internal selection (logical buffer coordinates), currently only produced by Ctrl+A.
 *
 * Why not reuse the terminal-native drag selection: its coordinate API is private and,
 * more importantly, it operates on rendered screen rows. Editor lines scrolled out of the input
 * box's visible window are not part of the rendered document at all, so a native "select all"
 * could never cover them. An internal selection covers the whole buffer and flows through the
 * same delete/copy/replace pipeline as the native selection (see handleInput).
 */
interface InternalSelection {
	anchorLine: number;
	anchorCol: number;
	focusLine: number;
	focusCol: number;
}

export class StylizedDesignEditor extends CustomEditor {
	private readonly editorKeybindings: ConstructorParameters<typeof CustomEditor>[2];
	private readonly normalBorderColor: CustomEditor["borderColor"];
	private readonly services: EditorServices;
	private ctrlCPending: { timer: NodeJS.Timeout } | null = null;
	private internalSelection: InternalSelection | null = null;
	private latestClipboardRequest: symbol | undefined;
	private pasteRenderer?: object;
	private releasePasteHooks?: () => void;
	private rightPress?: { clear?: InternalSelection };
	private pasteReplacement?: { range: EditorRange; previousCounter: number };
	private drag?: ReturnType<typeof watchEditorDrag>;
	private version = 0;
	private disposed = false;

	private get insertionInternals(): EditorInsertionInternals {
		return this as unknown as EditorInsertionInternals;
	}

	private get selectionTui() {
		return this.tui as typeof this.tui & NativeSelectionReader & Partial<Pick<TuiAltScreen,
			"flash" | "hasActiveSelection" | "copyActiveSelectionToClipboard" | "resetTextSelection"
		>>;
	}

	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		options?: ConstructorParameters<typeof CustomEditor>[3],
		services: EditorServices = {},
	) {
		super(tui, theme, keybindings, options);
		this.services = services;
		this.editorKeybindings = keybindings;
		this.normalBorderColor = theme.borderColor;

		const editor = this.insertionInternals;
		const insertCharacter = editor.insertCharacter.bind(this);
		const insertText = editor.insertTextAtCursorInternal.bind(this);
		// Commit replacement only if Pi really inserts. Remapped commands, autocomplete and
		// Kitty/modifyOtherKeys decoding retain Pi's precedence and behavior.
		editor.insertCharacter = (text, skipUndoCoalescing) => {
			const range = this.getActiveEditorRange();
			if (range === undefined) return;
			if (range) this.deleteSelectionRange(range, { notify: false });
			insertCharacter(text, range ? true : skipUndoCoalescing);
		};
		editor.insertTextAtCursorInternal = (text) => {
			if (text) {
				const paste = editor.isInPaste ? this.pasteReplacement : undefined;
				const clipboard = clipboardContext.getStore()?.editor === this;
				const range = paste?.range ?? (clipboard ? this.getActiveEditorRange() : null);
				if (range) {
					if (paste) text = this.removePasteSeparator(text, paste.previousCounter);
					// Pi already saved undo. Do not delete until it delivers nonempty input.
					this.deleteSelectionRange(range, { snapshot: false, notify: false });
				}
			}
			insertText(text);
		};
		this.bindWindowsPaste();
	}

	private startClipboardPaste(source: ClipboardRequest["source"], start: () => void): void {
		const range = this.getActiveEditorRange();
		if (range === undefined) return;
		const request: ClipboardRequest = {
			source,
			editor: this,
			id: Symbol(),
			selection: this.snapshotSelection(range),
		};
		this.latestClipboardRequest = request.id;
		// Pi starts its async read synchronously. The continuation inherits
		// this request, independent of the order in which reads complete.
		return clipboardContext.run(request, start);
	}

	private takeClipboardPaste(request: ClipboardRequest): boolean {
		if (request.editor !== this || request.id !== this.latestClipboardRequest) return false;
		this.latestClipboardRequest = undefined;
		return this.isCurrentSelection(request.selection);
	}

	private bindWindowsPaste(): void {
		if (process.platform !== "win32" || this.disposed) return;
		// Pi's stable TUI reference follows mode switches. Only decorate the
		// concrete fullscreen instance, never the shared prototype or the proxy.
		const host = this.tui.valueOf() as TuiAltScreen;
		if (this.pasteRenderer === host) return;
		this.releasePasteHooks?.();
		this.releasePasteHooks = undefined;
		this.pasteRenderer = host;
		const required = [
			"onRightClickPaste", "getFocusedComponent", "setFocusInternal", "handleViewportInput", "beforeTerminalStop",
		];
		if (host.mode !== "fullscreen" || !required.every(key => typeof Reflect.get(host, key) === "function")) return;

		const invalidate = () => { this.latestClipboardRequest = undefined; };
		const releaseInput = wrapMethod<TuiAltScreen, [string], unknown>(host, "handleViewportInput", (next, data) => {
			// Pi consumes terminal focus reports before later input listeners.
			if (data === "\x1b[O") invalidate();
			const pending = this.latestClipboardRequest;
			if ((!this.internalSelection && !pending) || !data.startsWith("\x1b[<")) return next(data);
			const tui = this.selectionTui;
			const { selectionAnchor, selectionFocus } = tui;

			// Component dispatch precedes Pi's paste decision. Defer only the
			// right press's Ctrl+A cleanup until that synchronous decision is known.
			const previous = this.rightPress;
			const press: { clear?: InternalSelection } = {};
			this.rightPress = press;
			try {
				return next(data);
			} finally {
				this.rightPress = previous;
				if (press.clear && this.internalSelection === press.clear) this.clearInternalSelection();
				// A transcript gesture can start and disappear before delivery without
				// ever reaching the editor. Reflow, in contrast, retains both points.
				if (pending && pending === this.latestClipboardRequest &&
					(selectionAnchor !== tui.selectionAnchor || selectionFocus !== tui.selectionFocus)) invalidate();
			}
		});
		const releasePaste = wrapMethod<TuiAltScreen, [], void>(host, "onRightClickPaste", next => {
			// Only Pi decides whether a click starts a read and which component
			// receives it. This includes clicks outside the editor's own box.
			if (host.getFocusedComponent() !== this || this.tui.valueOf() !== host) return next();
			if (this.rightPress) this.rightPress.clear = undefined;
			this.version++;
			return this.startClipboardPaste("right", next);
		});
		const releaseFocus = wrapMethod<TuiAltScreen, [unknown], void>(host, "setFocusInternal", (next, options) => {
			// Checking only at delivery misses an overlay that opened and closed.
			next(options);
			if (host.getFocusedComponent() !== this) invalidate();
		});
		const releaseStop = wrapMethod<TuiAltScreen, [unknown], void>(host, "beforeTerminalStop", (next, options) => {
			invalidate();
			return next(options);
		});
		this.releasePasteHooks = () => {
			invalidate();
			releaseStop();
			releaseFocus();
			releasePaste();
			releaseInput();
		};
	}

	private removePasteSeparator(text: string, previousCounter: number): string {
		const editor = this.insertionInternals;
		// Pi may prefix paths with a space based on the old cursor. Never remove
		// whitespace supplied by the user, even when pasting a literal marker.
		if (!/^[./~]/.test(editor.pasteBuffer)) return text;
		const id = editor.pasteCounter;
		if (id === previousCounter) return text.startsWith(" ") ? text.slice(1) : text;

		const stored = editor.pastes.get(id);
		if (!stored?.startsWith(" ")) return text;
		const payload = stored.slice(1);
		// Pi 1.11 counts the separator before applying its 1000-character limit.
		// A line-count marker stays large regardless of that one character.
		const byChars = text.endsWith(" chars]");
		if (byChars && payload.length === 1000) {
			editor.pastes.delete(id);
			editor.pasteCounter = previousCounter;
			return payload;
		}
		editor.pastes.set(id, payload);
		return byChars ? `[paste #${id} ${payload.length} chars]` : text;
	}

	override setText(text: string): void {
		// Even an equal replacement resets Pi's paste registry and cursor. An
		// invisible stale Ctrl+A or delayed clipboard callback must not edit it.
		this.version++;
		this.latestClipboardRequest = undefined;
		this.cancelExit();
		this.resetEditorSelection();
		super.setText(text);
	}

	override insertTextAtCursor(text: string): void {
		if (!text || this.disposed) return;
		const request = clipboardContext.getStore();
		if (request && (request.source !== "keyboard" || !this.takeClipboardPaste(request))) return;
		if (!request) this.resetEditorSelection();
		this.version++;
		super.insertTextAtCursor(text);
	}

	dispose(): void {
		this.disposed = true;
		this.releasePasteHooks?.();
		this.releasePasteHooks = undefined;
		this.pasteRenderer = undefined;
		if (this.drag) this.resetNativeEditorSelection();
		this.cancelExit();
		this.internalSelection = null;
		this.latestClipboardRequest = undefined;
	}

	private cancelExit(): void {
		if (!this.ctrlCPending) return;
		clearTimeout(this.ctrlCPending.timer);
		this.ctrlCPending = null;
		this.tui.requestRender();
	}

	private resetEditorSelection(): void {
		this.clearInternalSelection();
		this.resetNativeEditorSelection();
	}

	private resetNativeEditorSelection(): void {
		const selection = this.selectionTui.getSelectionBounds?.();
		if (this.drag || (selection && this.editorBoxFor(selection))) {
			this.drag?.stop();
			this.selectionTui.resetTextSelection?.();
		}
	}

	// Only trust an actual editor hit. Matching a selected substring elsewhere
	// in the UI against the input text can delete unrelated text on Ctrl+X.
	private editorBox(): EditorBox | undefined {
		return this.findComponentBox(Reflect.get(this.tui, "currentLayout")?.root, this);
	}

	private editorBoxFor(selection: NativeSelection): EditorBox | undefined {
		if (selection.start.scrollView || selection.end.scrollView) return undefined;
		const box = this.editorBox();
		if (!box) return undefined;
		const { rect } = box;
		if (selection.start.row < rect.y || selection.end.row >= rect.y + rect.height) return undefined;
		return box;
	}

	private getEditorSelectionRange(
		selection = this.selectionTui.getSelectionBounds?.(),
		painted?: VisibleRows,
	): DraftSelection {
		if (!selection) return null;
		const box = painted?.box ?? this.editorBoxFor(selection);
		if (!box) return null;
		// Pi clips a short dock around the cursor *after* the editor has scrolled.
		// Native selection points are screen cells, not offsets into the rendered leaf.
		const { rect, lineOffset = 0 } = box;
		const layout = painted?.layout ?? readEditorLayout(this);
		const padding = editorPadding(this.getPaddingX(), rect.width);
		const convert = (point: SelectionPoint, end: boolean) => this.cellToLogicalPos(
			layout, point.row - rect.y + lineOffset, point.col - rect.x - padding, end, !!point.boundary,
		);
		const start = convert(selection.start, false);
		const end = convert(selection.end, true);
		if (!start || !end || start.line > end.line || (start.line === end.line && start.col >= end.col)) return null;
		// A wrapped chip can extend beyond the painted rows of a short dock.
		// Finish snapping in buffer space, after rejecting empty padding drags.
		start.col = this.chipBoundary(layout, start.line, start.col, false);
		end.col = this.chipBoundary(layout, end.line, end.col, true);
		// Snap once, in buffer space. A word can be clear while a different
		// part of its live marker is obscured. Check the expanded span too.
		const from = this.markerBoundary(start.line, start.col, false);
		const to = this.markerBoundary(end.line, end.col, true);
		const expandedMarker = from !== start.col || to !== end.col;
		// With a floating panel Pi also stores transcript drags in screen cells.
		// A growing dock can put those cells over unrelated text. Only the
		// original editor gesture may turn the painted interval into an edit.
		if (!painted && !this.drag?.ownsRange(
			layout,
			from !== start.col ? { line: start.line, col: from } : undefined,
			to !== end.col ? { line: end.line, col: to } : undefined,
		)) {
			// A foreign selection leaves normal cursor editing intact. An obscured
			// drag or unverified paste expansion must not fall back to cursor deletion.
			return this.drag || expandedMarker ? undefined : null;
		}
		start.col = from;
		end.col = to;
		// A border drag must not expand a clipped fragment into an unseen
		// path or paste. Compare the snapped buffer interval, not its label.
		if (painted) {
			const { first, last } = painted;
			if (start.line === first.logicalLine && start.col < logicalColumn(layout, first, 0)) return null;
			if (end.line === last.logicalLine && end.col > logicalColumn(layout, last, last.length)) return null;
		}
		const selected = this.insertionInternals.state.lines.slice(start.line, end.line + 1);
		selected[selected.length - 1] = selected[selected.length - 1]!.slice(0, end.col);
		selected[0] = selected[0]!.slice(start.col);
		return {
			startLine: start.line,
			startCol: start.col,
			endLine: end.line,
			endCol: end.col,
			selectedText: selected.join("\n"),
			expandedMarker,
		};
	}

	private chipBoundary(layout: SelectionLayout, line: number, col: number, end: boolean): number {
		const map = layout[visualMaps]?.[line];
		const chips = layout.chips?.[line];
		if (!map || !chips) return col;
		for (const chip of chips) {
			const from = map.toLogical[chip.start]!;
			const to = map.toLogical[chip.end]!;
			if (col <= from) break;
			if (col < to) return end ? to : from;
		}
		return col;
	}

	private cellToLogicalPos(
		layout: VisualLayout,
		y: number,
		x: number,
		end: boolean,
		boundary: boolean,
	): { line: number; col: number } | null {
		const host = this.insertionInternals;
		// Exclude borders and autocomplete rows. Native drags include their last
		// grapheme; a boundary from a word/line selection is already exclusive.
		if (y < 1 || y > host.renderedVisibleLineCount) return null;
		const row = layout.rows[host.scrollOffset + y - 1];
		if (!row) return null;
		let cell = 0;
		let offset = x < 0 ? 0 : row.text.length;
		if (x >= 0) {
			// Pi's editor segmenter treats a live paste as one unit. Using it
			// here would map both ends of an interior word to the opening '['.
			for (const { index, segment } of screenGraphemes.segment(row.text)) {
				cell += visibleWidth(segment);
				if (x < cell) {
					offset = end && !boundary ? index + segment.length : index;
					break;
				}
			}
		}
		return { line: row.logicalLine, col: logicalColumn(layout, row, offset) };
	}

	private findComponentBox(box: any, target: any): any {
		if (!box) return undefined;
		if (box.component === target) return box;
		// Support container components (e.g. editorContainer.children includes target)
		if (!box.children?.length && Array.isArray(box.component?.children) && box.component.children.includes(target)) {
			return box;
		}
		if (Array.isArray(box.children)) {
			for (const child of box.children) {
				const found = this.findComponentBox(child, target);
				if (found) return found;
			}
		}
		return undefined;
	}

	/**
	 * Atomically excise the selected text, move the cursor exactly to the selection start, and clear the terminal's highlighted selection
	 */
	private deleteSelectionRange(
		range: EditorRange,
		{ snapshot = true, notify = true }: { snapshot?: boolean; notify?: boolean } = {},
	): void {
		this.version++;
		if (snapshot) this.insertionInternals.pushUndoSnapshot();
		this.insertionInternals.cancelAutocomplete();
		this.insertionInternals.exitHistoryBrowsing();

		const lines = this.insertionInternals.state.lines;
		const startLineText = lines[range.startLine] ?? "";
		const endLineText = lines[range.endLine] ?? "";

		const prefix = startLineText.slice(0, range.startCol);
		const suffix = endLineText.slice(range.endCol);
		const mergedLine = prefix + suffix;

		lines.splice(range.startLine, range.endLine - range.startLine + 1, mergedLine);
		// Only old markers can be removed. Pi registers a large paste before
		// insertion, so a literal in the old selection may now match its new id.
		if (range.selectedText.includes("[paste #")) {
			for (const match of range.selectedText.matchAll(/\[paste #(\d+)\b/g)) {
				const id = Number(match[1]);
				if (this.pasteReplacement && id > this.pasteReplacement.previousCounter) continue;
				if (!lines.some((line) => line.includes("[paste #" + id + " ") || line.includes("[paste #" + id + "]"))) {
					this.insertionInternals.pastes.delete(id);
				}
			}
		}

		// Move the cursor exactly back to the selection start
		this.insertionInternals.state.cursorLine = range.startLine;
		this.insertionInternals.setCursorCol(range.startCol);

		this.insertionInternals.lastAction = null;
		this.clearActiveSelection();
		if (notify) this.onChange?.(this.getText());
	}

	/**
	 * Clear the TUI-level selection highlight (anchor/focus state) and request a re-render.
	 * Shared by the cut path and both copy paths so the highlight always disappears after the action.
	 * Also collapses the editor-internal selection (Ctrl+A) so both selection kinds stay in sync.
	 */
	private clearActiveSelection(): void {
		this.internalSelection = null;
		this.drag?.stop();
		this.selectionTui.resetTextSelection?.();
		this.tui.requestRender();
	}

	/**
	 * Collapse only the editor-internal selection (used when the mouse takes over: press/click).
	 */
	private clearInternalSelection(): void {
		if (!this.internalSelection) return;
		this.internalSelection = null;
		this.tui?.requestRender?.();
	}

	/**
	 * Ctrl+A: select the entire buffer and move the cursor to the selection end, like desktop editors.
	 * This intentionally overrides pi's default ctrl+a binding (cursor to line start, emacs style);
	 * line-start movement stays reachable via Home / Ctrl+Home.
	 */
	private selectAllBuffer(): void {
		const lines = this.insertionInternals.state.lines;
		const lastLine = Math.max(0, lines.length - 1);
		const lastCol = (lines[lastLine] ?? "").length;
		// Empty buffer: nothing to select
		if (lastLine === 0 && lastCol === 0) return;
		this.clearActiveSelection();
		this.internalSelection = { anchorLine: 0, anchorCol: 0, focusLine: lastLine, focusCol: lastCol };
		// Repositioning ends both typing coalescence and yank-pop eligibility.
		this.insertionInternals.lastAction = null;
		this.insertionInternals.state.cursorLine = lastLine;
		this.insertionInternals.setCursorCol(lastCol);
		this.tui?.requestRender?.();
	}

	/**
	 * Normalize the editor-internal selection into an EditorRange (same shape the native drag
	 * selection produces), so every downstream consumer (copy / cut / delete / replace) works
	 * unchanged. Both ends are clamped into the current buffer, so a selection that went stale
	 * after an external buffer change (undo, history, programmatic setText) degrades gracefully;
	 * a fully out-of-range selection collapses to null.
	 */
	private getInternalSelectionRange(): EditorRange | null {
		const sel = this.internalSelection;
		if (!sel) return null;
		// A transcript drag never reaches Editor.handleMouse. Check at both paint and
		// edit time: a key can arrive before Pi paints the newly selected text.
		if (this.selectionTui.getSelectionBounds?.()) {
			this.internalSelection = null;
			return null;
		}
		const lines = this.insertionInternals.state.lines;
		if (lines.length === 0) {
			this.internalSelection = null;
			return null;
		}

		const anchorFirst =
			sel.anchorLine < sel.focusLine || (sel.anchorLine === sel.focusLine && sel.anchorCol <= sel.focusCol);
		const rawStart = anchorFirst ? { line: sel.anchorLine, col: sel.anchorCol } : { line: sel.focusLine, col: sel.focusCol };
		const rawEnd = anchorFirst ? { line: sel.focusLine, col: sel.focusCol } : { line: sel.anchorLine, col: sel.anchorCol };

		const clampPos = (pos: { line: number; col: number }) => {
			const line = Math.max(0, Math.min(pos.line, lines.length - 1));
			const col = Math.max(0, Math.min(pos.col, (lines[line] ?? "").length));
			return { line, col };
		};
		const start = clampPos(rawStart);
		const end = clampPos(rawEnd);
		if (start.line === end.line && start.col === end.col) {
			this.internalSelection = null;
			return null;
		}

		// Slice the exact text from the buffer (identical logic to the native-selection path)
		let selectedText = "";
		if (start.line === end.line) {
			selectedText = (lines[start.line] ?? "").slice(start.col, end.col);
		} else {
			const parts = [
				(lines[start.line] ?? "").slice(start.col),
				...lines.slice(start.line + 1, end.line),
				(lines[end.line] ?? "").slice(0, end.col),
			];
			selectedText = parts.join("\n");
		}

		return {
			startLine: start.line,
			startCol: start.col,
			endLine: end.line,
			endCol: end.col,
			selectedText,
		};
	}

	private getActiveEditorRange(): DraftSelection {
		return this.getInternalSelectionRange() ?? this.getEditorSelectionRange();
	}

	// A narrow row may contain only a fragment of a marker. Segment the full
	// logical line so Pi, not a label-shaped literal, decides which IDs are live.
	private markerBoundary(line: number, col: number, end: boolean): number {
		const editor = this.insertionInternals;
		const text = editor.state.lines[line] ?? "";
		if (!editor.pastes.size || !text.includes("[paste #")) return col;
		for (const { segment, index } of editor.segment(text, "grapheme")) {
			if (index >= col) break;
			const after = index + segment.length;
			if (col < after && PASTE_MARKER.test(segment)) return end ? after : index;
		}
		return col;
	}

	private selectionIdentity(range: EditorRange | null): NativeSelection | undefined {
		const tui = this.selectionTui;
		// Chip expansion can replace the displayed points and soft wraps can
		// change native copy text. Check the raw gesture plus the exact buffer
		// range instead; leave transcript and Ctrl+A validation unchanged.
		if (range && !this.internalSelection && tui.selectionAnchor && tui.selectionFocus) {
			return { start: tui.selectionAnchor, end: tui.selectionFocus };
		}
		return tui.getSelectionBounds?.();
	}

	private snapshotSelection(range: EditorRange | null): SelectionSnapshot {
		return {
			version: this.version,
			cursor: this.getCursor(),
			buffer: this.getText(),
			expandedBuffer: this.getExpandedText(),
			internal: this.internalSelection,
			native: this.selectionIdentity(range),
			nativeText: range && !this.internalSelection ? undefined : this.selectionTui.getActiveSelectionText?.(),
			range,
		};
	}

	private isCurrentSelection(snapshot: SelectionSnapshot): boolean {
		const cursor = this.getCursor();
		if (cursor.line !== snapshot.cursor.line || cursor.col !== snapshot.cursor.col) return false;
		if (this.disposed || snapshot.version !== this.version || snapshot.buffer !== this.getText() ||
			snapshot.expandedBuffer !== this.getExpandedText() || snapshot.internal !== this.internalSelection) return false;
		const before = snapshot.range;
		const native = this.selectionIdentity(before);
		if (native?.start !== snapshot.native?.start || native?.end !== snapshot.native?.end) return false;
		if ((!before || this.internalSelection) && this.selectionTui.getActiveSelectionText?.() !== snapshot.nativeText) return false;
		const now = this.getActiveEditorRange();
		if (!before || !now) return before === now;
		return before.startLine === now.startLine && before.startCol === now.startCol &&
			before.endLine === now.endLine && before.endCol === now.endCol && before.selectedText === now.selectedText;
	}

	private showClipboardError(action: "copy" | "cut", error?: unknown): void {
		if (this.disposed) return;
		const zh = getLocale() === "zh-CN";
		const label = action === "cut" ? (zh ? "剪切失败" : "Cut failed") : (zh ? "复制失败" : "Copy failed");
		const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
		const message = detail ? `${label}: ${detail}` : label;
		if (this.selectionTui.flash) this.selectionTui.flash(message, 3500);
		else this.services.notifyError?.(message);
	}

	private selectionText(range: EditorRange | null): string {
		// An empty buffer interval (e.g. padding across a soft wrap) should
		// not trigger a clipboard write. Real spaces, including tails, count.
		return range ? this.insertionInternals.expandPasteMarkers(range.selectedText) : "";
	}

	private async copySelection(selection: EditorRange | null, cut = false): Promise<void> {
		const tui = this.selectionTui;
		const snapshot = this.snapshotSelection(selection);
		try {
			if (selection) {
				const text = this.selectionText(selection);
				await (this.services.copyText ?? copyToClipboard)(text);
			} else if (!tui.copyActiveSelectionToClipboard) {
				this.showClipboardError("copy");
				return;
			} else if (!(await tui.copyActiveSelectionToClipboard())) {
				// Pi's native copy already reports its error and returns false.
				return;
			}
		} catch (error) {
			this.showClipboardError(cut ? "cut" : "copy", error);
			return;
		}

		if (this.disposed) return;
		if (!this.isCurrentSelection(snapshot)) {
			if (cut) {
				const message = getLocale() === "zh-CN"
					? "已复制；输入或选区已变化，未剪切"
					: "Copied, but not cut: the input or selection changed";
				if (tui.flash) tui.flash(message, 3500);
				else this.services.notifyError?.(message);
			} else if (selection) tui.flash?.(t("editor.copied"));
			return;
		}
		if (cut && selection) this.deleteSelectionRange(selection);
		else this.clearActiveSelection();
		// Native transcript copy already flashes its own result.
		if (selection) tui.flash?.(cut ? t("editor.cut") : t("editor.copied"));
	}

	private clearKeyLabel(): string {
		return this.editorKeybindings.getKeys("app.clear")
			.map((key) => key.split("+").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("+"))
			.join("/");
	}

	// A shortcut can replace the draft or move focus before Pi reaches the
	// action. A matching range alone does not establish ownership of the drag.
	private captureDraftSelection(action: "kill" | "toggle") {
		const renderer = this.tui.valueOf();
		const ownsDraft = () => {
			if (this.tui.valueOf() !== renderer) return false;
			if (!this.internalSelection) return !!this.drag?.ownsSelection(action);
			if (!this.focused) return false;
			if (action === "toggle") return !this.tui.hasOverlay();
			return canKillSelectAll(renderer, this.insertionInternals, this.editorBox());
		};
		if (!ownsDraft()) return;
		const range = this.getActiveEditorRange();
		// Only a proven empty padding drag may fall back to a native cursor kill.
		// A visible selection without a resolvable draft range is unsafe.
		if (range === undefined) return;
		if (!range) return this.selectionTui.hasActiveSelection?.() === false ? null : undefined;
		const snapshot = this.snapshotSelection(range);
		return {
			range,
			native: snapshot.native,
			current: () => ownsDraft() && this.isCurrentSelection(snapshot),
		};
	}

	private observeSelectionKill(data: string, native?: NativeSelection) {
		// Use the TUI editor's bindings only to scope the hook. Pi still decides
		// whether a shortcut, completion, or earlier editing action wins.
		const kb = getKeybindings();
		const method = kb.matches(data, "tui.editor.deleteToLineStart") ? "deleteToStartOfLine"
			: kb.matches(data, "tui.editor.deleteWordBackward") ? "deleteWordBackwards" : undefined;
		if (!method || typeof Reflect.get(this, method) !== "function") return;

		if (native) {
			if (native.start.scrollView && native.start.scrollView === native.end.scrollView) return;
			const scene = Reflect.get(this.tui, "currentLayout");
			const chat = scene?.primaryScrollView;
			if (!this.drag && chat && isTranscriptSelection(this.tui, native, this.findComponentBox(scene.root, chat))) return;
		}
		const draft = this.captureDraftSelection("kill");
		if (draft === null) return;
		// Keep the hook for an ambiguous or obscured selection: if Pi actually
		// dispatches the kill, it must not delete at the unrelated old cursor.
		const restore = wrapMethod(this, method, () => {
			restore();
			// Never fall back to deleting at a different cursor after a stale selection.
			const editor = this.insertionInternals;
			if (!draft?.current() || typeof editor.killRing?.push !== "function") return;
			// Resolve live paste IDs before deletion retires them. An explicit
			// selection starts its own kill, even immediately after a native kill.
			const text = this.selectionText(draft.range);
			if (!text) return;
			this.deleteSelectionRange(draft.range, { notify: false });
			editor.killRing.push(text, { prepend: true, accumulate: false });
			editor.lastAction = "kill";
			this.onChange?.(this.getText());
		});
		return restore;
	}

	// Pi copies actions into this instance's map directly. Matching a binding
	// is not proof of dispatch: extensions, history and earlier actions can
	// all win. Observe the first matching display handler in Pi's map order
	// without dispatching it ourselves or changing that order.
	private observeDisplayToggle(data: string) {
		const handlers = this.actionHandlers;
		for (const [action, handler] of handlers) {
			if (action !== "app.tools.expand" && action !== "app.thinking.toggle") continue;
			if (!this.editorKeybindings.matches(data, action)) continue;

			const draft = this.captureDraftSelection("toggle");
			if (!draft) return;
			let executed = false;
			const observe = () => {
				restore(); // A nested dispatch must see the real handler.
				handler();
				executed = true;
			};
			const restore = () => {
				if (handlers.get(action) === observe) handlers.set(action, handler);
			};
			handlers.set(action, observe);
			return {
				restore,
				native: draft.native,
				keep: () => executed && draft.current(),
			};
		}
	}

	private dispatchNative(data: string, marker?: EditorRange): void {
		const internal = this.internalSelection;
		const native = this.selectionTui.getSelectionBounds?.();
		const inEditor = native && this.editorBoxFor(native);
		// Even a display toggle invalidates earlier clipboard requests. Only
		// the selection may survive, never an outstanding replacement permit.
		this.version++;
		const hasDraft = internal ? !native : inEditor && this.drag;
		const toggle = hasDraft ? this.observeDisplayToggle(data) : undefined;
		const restoreKill = internal || native ? this.observeSelectionKill(data, native) : undefined;
		// A shortcut can return false after replacing the draft. Do not turn
		// the original marker replacement into a plain insertion in its successor.
		const pending = marker && this.snapshotSelection(marker);
		const restoreInsert = pending && wrapMethod<Editor, [string, boolean?], void>(this, "insertCharacter", (next, ...args) => {
			if (this.isCurrentSelection(pending)) next(...args);
		});
		try {
			// Keep the selection through dispatch. The insertion hooks above consume
			// it only when Pi actually inserts, not for commands or rejected input.
			super.handleInput(data);
		} finally {
			restoreInsert?.();
			restoreKill?.();
			toggle?.restore();
		}
		if (toggle?.keep()) return;
		if (internal === this.internalSelection) this.clearInternalSelection();
		if (!inEditor) return;
		// A chip's projected start can change during a synchronous redraw.
		// Cancel the old gesture on a failed check, never a newer selection.
		const tui = this.selectionTui;
		const unchanged = toggle?.native
			? tui.selectionAnchor === toggle.native.start && tui.selectionFocus === toggle.native.end
			: tui.getSelectionBounds?.()?.start === native?.start;
		if (unchanged) {
			this.drag?.stop();
			tui.resetTextSelection?.();
		}
	}

	private receiveBracketedPaste(data: string, range: DraftSelection): void {
		this.cancelExit();
		this.version++;
		// Only Pi's decoder sees the payload. Resolve the old selection before
		// registering a paste ID that could also occur literally in the draft.
		const previous = this.pasteReplacement;
		// Even a blocked replacement must let Pi consume the packet terminator.
		// Veto the commit before Pi records undo or allocates another paste ID.
		const restore = range === undefined ? wrapMethod(this, "handlePaste", () => {}) : undefined;
		this.pasteReplacement = range ? { range, previousCounter: this.insertionInternals.pasteCounter } : undefined;
		try {
			Editor.prototype.handleInput.call(this, data);
		} finally {
			restore?.();
			this.pasteReplacement = previous;
		}
	}

	override handleInput(data: string): void {
		if (this.disposed) return;
		if (this.insertionInternals.isInPaste || data.includes(PASTE_START)) {
			const request = clipboardContext.getStore();
			if (request?.source === "right") {
				// Reject stale packets before touching Pi's decoder, undo stack or
				// the current selection. Do not tag callbacks triggered by insertion.
				if (!this.takeClipboardPaste(request)) return;
				return clipboardContext.exit(() => this.receiveBracketedPaste(data, request.selection.range));
			}
			return this.receiveBracketedPaste(data, this.getActiveEditorRange());
		}
		if (data.startsWith("\x1b") && isKeyRelease(data)) return;
		const tui = this.selectionTui;
		const matches = (key: Parameters<typeof this.editorKeybindings.matches>[1]) => this.editorKeybindings.matches(data, key);
		const clearing = matches("app.clear");
		const interrupt = matches("app.interrupt") || matchesKey(data, "escape");
		const confirming = !!this.ctrlCPending;
		// Keep the original deadline while a held key repeats. Shortcuts and
		// selection copy still take precedence over the exit guard below.
		const clearRepeat = clearing && isKeyRepeat(data);
		if (!clearRepeat) this.cancelExit();

		// Delegate native actions directly so CustomEditor runs extension shortcuts
		// exactly once. In particular a menu page binding wins over clipboard paste.
		if (this.isShowingAutocomplete() && (matches("tui.select.pageUp") || matches("tui.select.pageDown"))) {
			return this.dispatchNative(data);
		}
		if (matches("app.clipboard.pasteImage")) {
			// Only a real paste owns the async request. An extension shortcut
			// using this key must not inherit selection replacement privileges.
			this.version++;
			if (this.onExtensionShortcut?.(data)) return;
			return this.startClipboardPaste("keyboard", () => this.onPasteImage?.());
		}
		if (matches("tui.editor.historyPrevious") || matches("tui.editor.historyNext")) return this.dispatchNative(data);
		if (!clearing && !matches("app.message.copy") && !interrupt) {
			for (const action of this.actionHandlers.keys()) {
				if (action !== "app.exit" && matches(action)) return this.dispatchNative(data);
			}
		}

		const selection = this.getActiveEditorRange();
		const cut = matches("app.message.copy") && !!selection;
		const copy = matches("tui.input.copy") && !!selection;
		// A blocked marker still owns the delete key; it must not reach Pi's cursor deletion.
		const remove = selection !== null && (matches("tui.editor.deleteCharBackward") || matches("tui.editor.deleteCharForward"));
		const left = matches("tui.editor.cursorLeft");
		const collapse = !!this.internalSelection && (left || matches("tui.editor.cursorRight"));
		const selectAll = matchesKey(data, "ctrl+a");
		const cancel = interrupt && (confirming || !!this.internalSelection);
		const marker = selection?.expandedMarker && this.onExtensionShortcut ? selection : undefined;
		if (!clearing && !cut && !copy && !remove && !collapse && !selectAll && !cancel) {
			return this.dispatchNative(data, marker);
		}
		// These actions are handled here instead of by CustomEditor. Keep its
		// extension shortcut precedence, including for Ctrl+A and destructive keys.
		const pending = marker && this.snapshotSelection(marker);
		if (this.onExtensionShortcut?.(data)) {
			this.version++;
			return;
		}
		if (pending && !this.isCurrentSelection(pending)) return;
		const exitAttempt = clearing && !selection && !tui.hasActiveSelection?.();
		if (exitAttempt && clearRepeat) return;

		this.version++;
		if (exitAttempt) {
			if (confirming) {
				tui.flash?.(t("editor.exiting"));
				const exit = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				exit?.();
			} else {
				this.ctrlCPending = { timer: setTimeout(() => this.cancelExit(), 3000) };
				tui.flash?.(t("editor.exitHint", { key: this.clearKeyLabel() }), 3000);
				tui.requestRender();
			}
		} else if (clearing || copy) {
			void this.copySelection(selection ?? null);
		} else if (cancel) {
			if (confirming) tui.flash?.(t("editor.exitCancelled"), 1500);
			else this.clearActiveSelection();
		} else if (cut && selection) {
			void this.copySelection(selection, true);
		} else if (selectAll) {
			this.selectAllBuffer();
		} else if (remove && selection) {
			this.deleteSelectionRange(selection);
		} else if (collapse && selection) {
			this.internalSelection = null;
			this.insertionInternals.lastAction = null;
			this.insertionInternals.state.cursorLine = left ? selection.startLine : selection.endLine;
			this.insertionInternals.setCursorCol(left ? selection.startCol : selection.endCol);
			tui.requestRender();
		}
	}

	/**
	 * Mouse handling: the base editor deliberately leaves press/drag/release unhandled so the
	 * renderer's native text selection keeps working over the input box, and it ignores wheel
	 * events entirely (they fall through to the chat-area scroll). We add two behaviors on top:
	 *
	 * 1. Wheel over the input box scrolls the editor's own viewport by exactly one visual line
	 *    per wheel event (only when the text actually overflows pi's height cap).
	 * 2. Press/click collapses the editor-internal selection (Ctrl+A), like desktop editors.
	 */
	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "press" || event.type === "click" || event.type === "wheel") {
			if (event.type !== "wheel") this.version++;
			this.cancelExit();
		}
		// Pi 1.11 paints lineOffset but sends leaf-relative mouse coordinates. Do
		// not translate events that a host or another layer has already corrected.
		if (event.type === "click" || event.type === "wheel") {
			const box = this.editorBox();
			if (box?.lineOffset && event.y === event.screenY - box.rect.y) {
				event = { ...event, y: event.y + box.lineOffset };
			}
		}
		const baseResult = super.handleMouse(event);
		if (baseResult) {
			if (event.type === "click") {
				this.clearInternalSelection();
				const editor = this.insertionInternals;
				if (event.button === "left" && event.y > 0 && event.y <= editor.renderedVisibleLineCount) {
					// Pi hit-tests a row fragment. Match its intact-marker click behavior.
					const { cursorLine, cursorCol } = editor.state;
					const col = this.markerBoundary(cursorLine, cursorCol, false);
					if (col !== cursorCol) editor.setCursorCol(col);
				}
			}
			return baseResult;
		}
		if (event.type === "wheel" && event.wheelDelta) return this.scrollByWheel(event.wheelDelta);
		if (event.type !== "press") return;
		if (event.button === "right" && this.rightPress && this.internalSelection) {
			this.rightPress.clear = this.internalSelection;
			return;
		}
		this.clearInternalSelection();
		if (event.button !== "left") return;

		// Pi creates its native anchor after dispatch. Observe an editor body
		// press without consuming it or taking over clicks and transcript drags.
		this.drag?.stop();
		const box = this.editorBox();
		if (!box) return;
		const y = event.screenY - box.rect.y + (box.lineOffset ?? 0);
		if (y < 1 || y > this.insertionInternals.renderedVisibleLineCount) return;
		this.drag = watchEditorDrag(
			this.tui, this.insertionInternals, box,
			root => this.findComponentBox(root, this),
			(selection, rows) => !!this.getEditorSelectionRange(selection, rows),
			(selection, markerOnly) => {
				const range = this.getEditorSelectionRange(selection);
				if (range === undefined || (markerOnly && !range?.expandedMarker)) return;
				return this.selectionText(range);
			},
			() => { this.drag = undefined; },
		);
	}

	/**
	 * Scroll the editor viewport by exactly one visual line per wheel event (the requested fixed
	 * step; the platform's delta magnitude is intentionally ignored, only the direction matters).
	 *
	 * Editor.render() force-pulls scrollOffset back whenever the cursor would leave the visible
	 * window, so a free-floating viewport is impossible without reimplementing render(). The
	 * standard-editor compromise instead: the cursor stays put until the scroll would push it out
	 * of the viewport, then it is dragged along by one line. This never fights render()'s
	 * cursor-follow logic because the cursor always stays visible.
	 *
	 * Returns undefined when the text does not overflow the editor's height cap, so the wheel
	 * event keeps its default behavior of scrolling the chat history.
	 */
	private scrollByWheel(wheelDelta: number): TuiMouseEventResult | undefined {
		const internals = this.insertionInternals;
		const layout = readEditorLayout(this);
		const maxVisibleLines = internals.renderedVisibleLineCount;
		if (layout.rows.length <= maxVisibleLines) return undefined;
		const maxScrollOffset = layout.rows.length - maxVisibleLines;
		const direction = wheelDelta < 0 ? -1 : 1;
		const oldOffset: number = internals.scrollOffset ?? 0;
		const newOffset = Math.max(0, Math.min(maxScrollOffset, oldOffset + direction));
		if (newOffset === oldOffset) {
			// At the scroll edge: still consume the event so the chat history doesn't jump-scroll
			// when the user keeps spinning the wheel inside the input box.
			return { handled: true, render: false };
		}
		// A wheel passed to chat or consumed at the edge leaves pending clipboard
		// requests valid. Only a real scroll can remap screen selection coordinates.
		this.version++;
		// Native drags belong to the last painted cells. Clear them before those
		// cells map to different buffer rows. Ctrl+A uses logical offsets instead.
		this.resetNativeEditorSelection();
		internals.scrollOffset = newOffset;

		// Drag the cursor along by one line when the scroll would push it out of the viewport.
		const cursorVisualLine = internals.findCurrentVisualLine(layout);
		if (cursorVisualLine >= 0 && typeof internals.moveCursor === "function") {
			if (cursorVisualLine < newOffset) internals.moveCursor(1, 0);
			else if (cursorVisualLine >= newOffset + maxVisibleLines) internals.moveCursor(-1, 0);
		}
		return { handled: true, render: true };
	}

	private exitBorderText(width: number): string | undefined {
		if (!this.ctrlCPending) return;
		const key = this.clearKeyLabel();
		if (!key) return;

		// Drop decoration before shortening the warning. Never clip a key chord
		// or present a fragment of either localized instruction.
		const full = t("editor.exitBorder", { key }).trim();
		const text = visibleWidth(full) <= width ? full : t("editor.exitBorderShort", { key });
		const cells = visibleWidth(text);
		if (cells > width) return;
		return cells + 2 <= width ? ` ${text} ` : text;
	}

	[TOP_BORDER_MIN_WIDTH](width: number): number {
		if (!this.ctrlCPending) return 0;
		// Decide against the entire row, before buttons compete for space. Keep
		// the usual two dashes per side when possible; otherwise use the whole row.
		const warning = this.exitBorderText(width);
		return warning ? Math.min(width, visibleWidth(warning) + 4) : width;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const warning = this.exitBorderText(width);
		if (!warning) return super.renderTopBorder(width, hiddenLineCount);

		const spare = width - visibleWidth(warning);
		const left = Math.floor(spare / 2);
		const highlighted = `\x1b[1;33m${warning}\x1b[0m`;
		return this.borderColor("─".repeat(left)) + highlighted + this.borderColor("─".repeat(spare - left));
	}

	/**
	 * Paint the editor-internal selection onto the rendered rows with the same inverse-video style
	 * (\x1b[7m...\x1b[27m) that the renderer uses for the native drag selection.
	 *
	 * Row geometry: rendered[0] is the top border, rows 1..renderedVisibleLineCount are the text
	 * rows (layout lines scrollOffset..scrollOffset+count-1), then the bottom border and optional
	 * autocomplete rows follow. Each text row is `leftPadding + displayText + padding +
	 * rightPadding`, so cell 0 of the text sits at column paddingX.
	 *
	 * The selection lives in logical buffer coordinates while the rows show the *visual* text
	 * (path-links may collapse paths into chips), so columns are translated through the visual map
	 * the same way the mouse hit-testing already does.
	 */
	private overlaySelectionHighlight(rendered: string[], selection: EditorRange, width: number): string[] {
		const { scrollOffset, renderedVisibleLineCount } = this.insertionInternals;
		const paddingX = editorPadding(this.getPaddingX(), width);
		const layout = readEditorLayout(this);
		const result = [...rendered];

		for (let row = 1; row <= renderedVisibleLineCount; row++) {
			const layoutRow = layout.rows[scrollOffset + row - 1];
			if (!layoutRow) continue;
			const line = layoutRow.logicalLine;
			if (line < selection.startLine || line > selection.endLine) continue;
			const map = layout[visualMaps]?.[line];
			const toVisual = (col: number) => map?.toVisual[col] ?? col;
			const selStartVisual = line === selection.startLine ? toVisual(selection.startCol) : 0;
			const selEndVisual = line === selection.endLine ? toVisual(selection.endCol) : layout.lines[line]!.length;

			// Intersect the selection with the visual column range this row actually shows
			const rowStart = layoutRow.startCol;
			const rowEnd = layoutRow.startCol + layoutRow.text.length;
			const hlStart = Math.max(selStartVisual, rowStart);
			const hlEnd = Math.min(selEndVisual, rowEnd);
			if (hlStart >= hlEnd) continue;

			const startCell = paddingX + visibleWidth(layoutRow.text.slice(0, hlStart - rowStart));
			const endCell = paddingX + visibleWidth(layoutRow.text.slice(0, hlEnd - rowStart));
			result[row] = StylizedDesignEditor.applyInverseRange(result[row], startCell, endCell);
		}
		return result;
	}

	/**
	 * Wrap the terminal cells [startCell, endCell) of a rendered row in inverse video.
	 * ANSI escape sequences (CSI colors, OSC-8 hyperlinks, pi's APC-style cursor marker) occupy
	 * no cells and are skipped; printable text is walked grapheme by grapheme so wide characters
	 * (CJK, emoji) count as two cells. SGR 27 only clears inverse, so any styling active around
	 * the highlighted span (chip colors, hyperlinks) survives untouched.
	 */
	private static applyInverseRange(row: string, startCell: number, endCell: number): string {
		// CSI (\x1b[...final), OSC (\x1b]...BEL/ST), APC-style (\x1b_...BEL/ST, e.g. the cursor marker)
		const escapeRe = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/y;
		const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
		let out = "";
		let col = 0;
		let i = 0;
		let inSelection = false;
		while (i < row.length) {
			escapeRe.lastIndex = i;
			const escapeMatch = escapeRe.exec(row);
			if (escapeMatch && escapeMatch.index === i) {
				out += escapeMatch[0];
				i += escapeMatch[0].length;
				continue;
			}
			const grapheme = segmenter.segment(row.slice(i)).containing(0)?.segment ?? row[i];
			const cellStart = col;
			const cellEnd = col + visibleWidth(grapheme);
			const selected = cellStart < endCell && cellEnd > startCell;
			if (selected && !inSelection) {
				out += "\x1b[7m";
				inSelection = true;
			} else if (!selected && inSelection) {
				out += "\x1b[27m";
				inSelection = false;
			}
			out += grapheme;
			col = cellEnd;
			i += grapheme.length;
		}
		if (inSelection) out += "\x1b[27m";
		return out;
	}

	render(width: number): string[] {
		this.bindWindowsPaste();
		// Pi reapplies thinking colors; keep normal input neutral and preserve command-mode colors.
		if (!this.getText().trimStart().startsWith("!")) {
			this.borderColor = this.normalBorderColor;
		}
		const lines = super.render(width);
		// Paint the Ctrl+A selection without modifying Pi's cursor markers.
		const selection = this.getInternalSelectionRange();
		if (!selection) return lines;
		return this.overlaySelectionHighlight(lines, selection, width);
	}
}

export function setupEditorEnhancements(pi: ExtensionAPI): () => void {
	// Do not replace Pi's working editor or install process listeners on a
	// host that lacks the layout or insertion methods this subclass uses.
	if (!supportsEditorLayout(CustomEditor.prototype, [
		"moveCursor", "getPaddingX", "insertCharacter", "insertTextAtCursorInternal",
		"pushUndoSnapshot", "cancelAutocomplete", "expandPasteMarkers", "isShowingAutocomplete",
	])) return () => {};
	let releaseEditor: (() => void) | undefined;
	let disposed = false;
	const release = () => {
		const cleanup = releaseEditor;
		releaseEditor = undefined;
		cleanup?.();
	};
	const onExit = () => {
		try {
			release();
		} catch {
			// The terminal can already be unavailable on an abrupt process exit.
		}
	};
	process.on("exit", onExit);

	pi.on("session_start", (_event, ctx) => {
		if (disposed) return;
		ctx.ui.setEditorComponent((tui, theme, kb) => {
			release();
			const editor = new StylizedDesignEditor(tui, theme, kb, { embedWorkingStatus: true }, {
				notifyError: (message) => ctx.ui.notify(message, "error"),
			});
			const previousVisibility = tui.getShowHardwareCursor();
			releaseEditor = () => {
				editor.dispose();
				try {
					tui.terminal.write(DEFAULT_CURSOR);
				} finally {
					tui.setShowHardwareCursor(previousVisibility);
				}
			};
			tui.setShowHardwareCursor(true);
			tui.terminal.write(BAR_CURSOR);
			return editor;
		});
	});
	return () => {
		disposed = true;
		process.off("exit", onExit);
		// Pi emits session_shutdown on reload, so reset now even if the process stays alive.
		onExit();
	};
}
