import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { type Component, Container, ScrollView, type TUI, TuiAltScreen } from "@earendil-works/pi-tui";
import { wrapMethod } from "../shared/method-wrappers.ts";

interface LayoutBox {
	component: Component;
	children: readonly LayoutBox[];
}

interface FullscreenHost {
	currentLayout?: { root: LayoutBox; renderCache: Map<Component, unknown> };
	requestViewRender(): void;
}

/** Find the layout leaf that paints the label, never descending into the transcript. */
function findLabelLeaf(box: LayoutBox, widget: Component, embedded: boolean): Component | undefined {
	if (box.component instanceof ScrollView) return undefined;
	if (box.children.length === 0) {
		const paintsLabel = (component: Component): boolean => {
			if (embedded ? component instanceof CustomEditor : component === widget) return true;
			return component instanceof Container && !(component instanceof ScrollView) && component.children.some(paintsLabel);
		};
		return paintsLabel(box.component) ? box.component : undefined;
	}
	for (const child of box.children) {
		const found = findLabelLeaf(child, widget, embedded);
		if (found) return found;
	}
	return undefined;
}

/** Follow the actual renderer behind InteractiveMode's stable TUI proxy. */
export function createViewportSync(tui: TUI, schedule: () => void) {
	let renderer: TuiAltScreen | undefined;
	let detach: (() => void) | undefined;
	return {
		sync() {
			const host = tui.valueOf();
			const nextRenderer = host instanceof TuiAltScreen ? host : undefined;
			if (renderer === nextRenderer) return;
			detach?.();
			detach = undefined;
			renderer = nextRenderer;
			if (!renderer || typeof Reflect.get(renderer, "doRender") !== "function") return;
			// A view-only frame reuses the widget and editor output. Observe the
			// committed frame even when neither component's render method ran.
			detach = wrapMethod<TuiAltScreen, [], void>(renderer, "doRender", (next) => {
				next();
				if (tui.valueOf() === host) schedule();
			});
		},
		repaint(widget: Component, embedded: boolean) {
			const host = renderer as unknown as FullscreenHost | undefined;
			const layout = host?.currentLayout;
			if (layout?.renderCache instanceof Map && typeof host?.requestViewRender === "function") {
				// The reserved row has not changed size. Evict just the leaf's output,
				// not the dock measurement or the scrollable document.
				const leaf = findLabelLeaf(layout.root, widget, embedded);
				if (leaf && layout.renderCache.delete(leaf)) {
					host.requestViewRender();
					return;
				}
			}
			tui.requestRender();
		},
		dispose() {
			detach?.();
			detach = undefined;
			renderer = undefined;
		},
	};
}
