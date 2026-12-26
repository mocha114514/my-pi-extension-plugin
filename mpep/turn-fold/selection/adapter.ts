import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, sliceByColumn, stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import type { SelectionBounds } from "../../shared/selection/plan.ts";
import { bindFoldTranscript, markFoldChange, takeFoldChange } from "../state/fold-change.ts";
import { capturePreview, type PaintedPreview } from "../view/activity-components.ts";
import { displacement, paintedChat, type Scene } from "./painted-range.ts";
import { type GestureHost, movedDuringDrag, watchDisclosureGestures } from "./gestures.ts";

interface Host {
	chatContainer: Container;
	renderer?: object;
	documentContainer?: Container;
}

interface Screen extends GestureHost {
	contentChanged: boolean;
	resetTextSelection(): void;
}

interface ChildLayout {
	width: number;
	height: number;
	children: readonly Component[];
	entries: readonly ({ kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: ChildLayout })[];
}

// The live group sits at the tail. Walk back only as far as each known child,
// using Pi's painted heights, never joining lines or indexing earlier messages.
function locatePreview(scene: Scene, chat: Container, preview: PaintedPreview) {
	const document = scene.primaryScrollView?.children[0];
	if (!document) return;
	let layout = Reflect.get(document, "childLines") as ChildLayout | undefined;
	const width = layout?.width;
	let row = 0;
	const path = document === chat ? preview.path : [chat, ...preview.path];
	for (const child of path) {
		if (!layout || layout.width !== width) return;
		const index = layout.children.lastIndexOf(child);
		if (index < 0) return;
		row += layout.height;
		for (let i = layout.entries.length - 1; i >= index; i--) {
			const sibling = layout.entries[i];
			row -= sibling.kind === "nested" ? sibling.childLines.height : sibling.lines.length;
		}
		const entry = layout.entries[index];
		if (child === path.at(-1) && entry.kind === "lines") return { ...preview, row, width, lines: entry.lines };
		layout = entry.kind === "nested" ? entry.childLines : Reflect.get(child, "childLines");
	}
}

type PreviewWindow = NonNullable<ReturnType<typeof locatePreview>>;

function previewOffset(screen: Screen, before: PreviewWindow, after: PreviewWindow | undefined, bounds: SelectionBounds) {
	if (!after || after.source !== before.source || after.path[0] !== before.path[0] || after.width !== before.width) return;
	// Only a prefix-preserving append proves that a nonblank source ordinal
	// still names the same occurrence. Never search for matching painted text.
	if (!after.output.startsWith(before.output)) return;
	const start = bounds.start.row - before.row;
	const end = bounds.end.row - before.row;
	const rolled = after.first - before.first;
	const offset = after.row - before.row;
	// The header is fixed. A range crossing the rolling edge, or extending
	// outside the preview, cannot move as a unit when its rows diverge.
	if (rolled && end > 0 && (start <= rolled || end > before.count)) return;
	if (offset && (start < 0 || end > before.count)) return;
	const shift = end === 0 ? 0 : rolled;
	for (let i = Math.max(0, start); i <= Math.min(end, before.lines.length - 1); i++) {
		const oldLine = before.lines[i];
		const newLine = after.lines[i - shift];
		if (oldLine === newLine) continue;
		// A growing last line can retain a selected prefix. Ask Pi for the
		// same grapheme-aware columns, including exclusive word boundaries.
		const slice = (line: string) => {
			const { start, end } = screen.getSelectionColumns(line, before.row + i, bounds);
			return stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true));
		};
		if (slice(oldLine) !== slice(newLine)) return;
	}
	return offset - shift;
}

function prepare(screen: Screen, chat: Container, fold: boolean, preview?: PaintedPreview) {
	const scene = screen.currentLayout;
	const view = scene?.primaryScrollView;
	const { selectionAnchor, selectionFocus } = screen;
	if (!scene || !view || selectionAnchor?.scrollView !== view || selectionFocus?.scrollView !== view) return;
	const range = screen.getSelectionBounds();
	if (!range && !screen.selectionPressActive) return;
	const bounds = range ?? { start: selectionAnchor, end: selectionFocus };
	const window = preview && locatePreview(scene, chat, preview);
	// A separate measurement may have replaced the cached child layout since
	// the last paint. Do not reinterpret an unverified drag in the next frame.
	if (preview && !window) {
		screen.resetTextSelection();
		return;
	}
	const hit = window && bounds.end.row >= window.row && bounds.start.row < window.row + window.lines.length;
	// A fold may change other rows in a mixed selection. Only explicit fold
	// transitions need the full transcript projection, never a streaming delta.
	const mixed = hit && (bounds.start.row < window.row || bounds.end.row >= window.row + window.lines.length);
	const before = fold && (!hit || mixed) ? paintedChat(scene, chat) : undefined;
	if (!hit && !before?.spans.some(span => span.row <= bounds.end.row && span.row + span.height > bounds.start.row)) return;
	return (next: Scene, current?: PaintedPreview) => {
		if (screen.selectionAnchor !== selectionAnchor || screen.selectionFocus !== selectionFocus) return;
		if (next.primaryScrollView !== view) return screen.resetTextSelection();
		let offset: number | undefined;
		if (before) {
			const after = paintedChat(next, chat);
			if (after) offset = displacement(before, after, bounds, screen.getSelectionColumns.bind(screen));
		} else if (hit) {
			offset = previewOffset(screen, window, current && locatePreview(next, chat, current), bounds);
		}
		if (offset === undefined || (!range && offset)) return screen.resetTextSelection();
		if (screen.selectionPressActive) movedDuringDrag(screen);
		if (!offset) return;

		// Keep Pi's inclusive/exclusive ends, direction and grapheme columns.
		// Word and line drags may share the same point object with the initial range.
		const points = new Set([bounds.start, bounds.end]);
		const initial = screen.selectionInitialRange;
		if (initial) {
			points.add(initial.start);
			points.add(initial.end);
		}
		for (const point of points) point.row += offset;
	};
}

export function installFoldSelection(): () => void {
	const mode = InteractiveMode.prototype;
	const screen = TuiAltScreen.prototype;
	// Install the private Pi adapter atomically. In particular, do not claim
	// a disclosure if the renderer cannot project it before highlighting.
	const required = [
		"doRender", "applySearchHighlights", "handleMouseEvent", "updateSelectionFocus",
		"getSelectionBounds", "getSelectionColumns", "resetTextSelection", "hasOverlay",
	];
	const actions = ["setToolsExpanded", "updateThinkingBlockVisibility"];
	if (required.some(key => typeof Reflect.get(screen, key) !== "function") ||
		[...actions, "renderSessionEntries"].some(key => typeof Reflect.get(mode, key) !== "function")) return () => {};

	// Pi can remount the document on a fresh fullscreen renderer without
	// replaying history. Check the actual renderer, not a previous UI proxy.
	const hosts = new WeakMap<object, Host>();
	function remember(host: Host) {
		const key = host.documentContainer ?? host.renderer;
		if (key) hosts.set(key, host);
	}
	function chatOf(renderer: GestureHost) {
		const document = renderer.currentLayout?.primaryScrollView?.children[0];
		const host = (document && hosts.get(document)) ?? hosts.get(renderer);
		return host?.renderer === renderer ? host.chatContainer : undefined;
	}
	const gestures = watchDisclosureGestures(chatOf);
	const previews = new WeakMap<Screen, PaintedPreview>();
	const releases = [
		wrapMethod<Host, unknown[], void>(mode, "renderSessionEntries", function (next, ...args) {
			remember(this);
			bindFoldTranscript(this.chatContainer.children);
			next(...args);
		}),
		...actions.map(name =>
			wrapMethod<Host, unknown[], void>(mode, name, function (next, ...args) {
				remember(this);
				markFoldChange(this.chatContainer.children);
				next(...args);
			}),
		),
		wrapMethod(screen, "handleMouseEvent", gestures),
		wrapMethod<Screen, [], void>(screen, "doRender", function (next) {
			if (!this.contentChanged) return next();
			const chat = chatOf(this);
			const fold = !!chat && takeFoldChange(chat.children);
			const preview = previews.get(this);
			const remap = chat && (fold || preview) ? prepare(this, chat, fold, preview) : undefined;
			// A missing report means the preview disappeared. View-only paints
			// reuse Pi's layout and must keep the corresponding snapshot instead.
			previews.delete(this);
			const restore = remap && wrapMethod<Screen, [string[], Scene], string[]>(this, "applySearchHighlights", (paint, lines, scene) => {
				// Correct the coordinates after layout but before highlight and copy.
				remap(scene, previews.get(this));
				return paint(lines, scene);
			});
			try {
				capturePreview(next, current => previews.set(this, current));
			} finally {
				restore?.();
			}
		}),
	];
	return () => {
		for (const release of releases.reverse()) release();
	};
}
