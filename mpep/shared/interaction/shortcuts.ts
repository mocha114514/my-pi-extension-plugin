import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	Key,
	parseKey,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import { canUsePopup, isPopupRoot } from "../exclusive-popup.ts";
import { showShortcutHints } from "./hints.ts";

// Positions never depend on load order or on which extensions are enabled.
// F9 is reserved, not a fallback for an occupied slot.
export const INTERACTION_KEYS = Object.freeze({
	btw: Key.f1,
	ask: Key.f2,
	list: Key.f3,
	christina: Key.f4,
	subagent: Key.f5,
	git: Key.f6,
	stderr: Key.f7,
	reading: Key.f8,
});

export type InteractionId = keyof typeof INTERACTION_KEYS;
export type InteractionSource = "editor" | "panel" | "peer";

type Editor = Component & Focusable & { isShowingAutocomplete?(): boolean };

export interface InteractionOptions {
	/** The current main editor, e.g. border.getEditor. Never capture the initial instance. */
	getEditor(): Editor | undefined;
	/** The exact root passed to claimPopup, not a child input or a wrapped panel. */
	getPanel?(): Component | undefined;
	/** Only the focused owner may opt into switching directly to another panel. */
	allowSwitch?(): boolean;
	/** Pure availability check, shared by hints and dispatch (space, internal prompts, etc.). */
	canHandle?(source: InteractionSource): boolean;
	/** Return true synchronously only if the panel actually accepted the action. */
	onKey(source: InteractionSource): boolean;
}

export interface InteractionBinding {
	/** Pi action occupying this slot, if any. Never substitute a different key. */
	conflict(): string | undefined;
	/** Display text without padding, or an empty string when unavailable or hidden. */
	hint(): string;
	/** Compose one whole border contribution; the existing layout owns width and hits. */
	label(text: string): string;
	dispose(): void;
}

interface Entry {
	options: InteractionOptions;
	source(): InteractionSource | undefined;
}

interface Router {
	entries: Map<string, Entry>;
	unsubscribe(): void;
}

// The widget factory receives a stable reference across renderer switches. Pi
// rebinds ui.onTerminalInput for us; a direct renderer listener would be lost.
const registry = Symbol.for("mpep.interaction.routers.v1");
const shared = globalThis as typeof globalThis & { [registry]?: WeakMap<TUI, Router> };
const routers = shared[registry] ??= new WeakMap<TUI, Router>();

function routerFor(tui: TUI, ui: Pick<ExtensionUIContext, "onTerminalInput">): Router {
	const existing = routers.get(tui);
	if (existing) return existing;

	const entries = new Map<string, Entry>();
	const unsubscribe = ui.onTerminalInput(data => {
		// Pi calls terminal listeners before the focused component. Leave Esc,
		// navigation, text and paste entirely to that component.
		if (!data.startsWith("\x1b") || data.includes("\x1b[200~")) return;
		if (isKeyRelease(data) || isKeyRepeat(data)) return;
		const key = parseKey(data);
		const entry = key && entries.get(key);
		if (!entry) return;
		const source = entry.source();
		if (!source || entry.options.onKey(source) !== true) return;

		// A consumed listener bypasses Pi's post-handleInput repaint. Inline
		// controllers can change focus without showing or hiding an overlay.
		tui.requestRender();
		return { consume: true };
	});
	const router = { entries, unsubscribe };
	routers.set(tui, router);
	return router;
}

function inputSource(tui: TUI, router: Router, options: InteractionOptions): InteractionSource | undefined {
	// Pi 1.12 exposes these on both renderers but not on the TUI interface.
	// A visible approval can lose focus to a click outside it. Check the top
	// capturing overlay as well, without blocking passive Ask/List previews.
	const host = tui as TUI & {
		getFocusedComponent?(): Component | null;
		getTopmostVisibleOverlay?(): { component: Component } | undefined;
	};
	const focused = host.getFocusedComponent?.();
	if (!focused || !canUsePopup(tui) || Reflect.get(focused, "isInPaste")) return;
	if (tui.hasOverlay()) {
		if (!host.getTopmostVisibleOverlay) return;
		const capturing = host.getTopmostVisibleOverlay()?.component;
		if (capturing && !isPopupRoot(tui, capturing)) return;
	}

	const editor = options.getEditor();
	if (focused === editor && editor.focused && !editor.isShowingAutocomplete?.()) return "editor";
	if (!isPopupRoot(tui, focused)) return;
	if (options.getPanel?.() === focused) return "panel";

	// A registered peer must explicitly yield. A selector replacing the editor,
	// a nested popup and an unregistered input can never authorize a switch.
	for (const owner of router.entries.values()) {
		if (owner.options.getPanel?.() !== focused) continue;
		if (owner.options.allowSwitch?.() && owner.options.canHandle?.("panel") !== false) return "peer";
		return;
	}
}

/** Register in the widget factory, and dispose with that exact widget mount. */
export function registerInteraction(
	tui: TUI,
	ui: Pick<ExtensionUIContext, "onTerminalInput">,
	id: InteractionId,
	options: InteractionOptions,
): InteractionBinding {
	const key = INTERACTION_KEYS[id];
	const router = routerFor(tui, ui);
	const { entries } = router;

	// Pi can reload bindings on the same manager after widgets have mounted.
	// A terminal listener must not bypass those choices, even inside a panel.
	function conflict(): string | undefined {
		for (const [action, keys] of Object.entries(getKeybindings().getResolvedBindings())) {
			if (Array.isArray(keys)) {
				if (keys.some(value => value.toLowerCase() === key)) return action;
			} else if (keys?.toLowerCase() === key) {
				return action;
			}
		}
	}

	function source(): InteractionSource | undefined {
		if (entries.get(key) !== entry || conflict()) return;
		const from = inputSource(tui, router, options);
		if (from && options.canHandle?.(from) !== false) return from;
	}

	function hint(): string {
		return showShortcutHints(tui) && source() ? key.toUpperCase() : "";
	}

	const entry = { options, source };
	entries.set(key, entry);
	return {
		conflict,
		hint,
		label(text) {
			const suffix = text && hint();
			return suffix ? `${text} ${suffix}` : text;
		},
		dispose() {
			// A replaced widget may finish tearing down after its replacement.
			if (entries.get(key) !== entry) return;
			entries.delete(key);
			if (entries.size) return;
			routers.delete(tui);
			router.unsubscribe();
		},
	};
}
