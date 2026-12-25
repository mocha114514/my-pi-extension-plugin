import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { type Container, TuiAltScreen } from "@earendil-works/pi-tui";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import { bindFoldTranscript, markFoldChange, takeFoldChange } from "../state/fold-change.ts";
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

function prepare(screen: Screen, chat: Container) {
	const scene = screen.currentLayout;
	const view = scene?.primaryScrollView;
	const bounds = screen.getSelectionBounds();
	if (!scene || !view || !bounds || bounds.start.scrollView !== view || bounds.end.scrollView !== view) return;
	const before = paintedChat(scene, chat);
	// The scroll document can also hold a startup header above the chat.
	if (!before?.spans.some(span => span.row <= bounds.end.row && span.row + span.height > bounds.start.row)) return;
	const { selectionAnchor, selectionFocus } = screen;
	return (next: Scene) => {
		if (screen.selectionAnchor !== selectionAnchor || screen.selectionFocus !== selectionFocus) return;
		const after = next.primaryScrollView === view && paintedChat(next, chat);
		const offset = after ? displacement(before, after, bounds, screen.getSelectionColumns.bind(screen)) : undefined;
		if (offset === undefined) return screen.resetTextSelection();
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
			const chat = this.contentChanged && chatOf(this);
			if (!chat || !takeFoldChange(chat.children)) return next();
			const remap = prepare(this, chat);
			if (!remap) return next();

			// Layout has to finish first, but Pi's highlight and any shared code
			// selection plan must both see the corrected coordinates on THIS paint.
			const restore = wrapMethod<Screen, [string[], Scene], string[]>(this, "applySearchHighlights", (paint, lines, scene) => {
				remap(scene);
				return paint(lines, scene);
			});
			try {
				next();
			} finally {
				restore();
			}
		}),
	];
	return () => {
		for (const release of releases.reverse()) release();
	};
}
