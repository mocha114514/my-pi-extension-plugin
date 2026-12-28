import type { TUI } from "@earendil-works/pi-tui";

export type ShortcutHintMode = "auto" | "always" | "never";

// Pi evaluates shared modules separately for each extension. Keep only the
// preference here; the manager owns persistence and requests the next paint.
const key = Symbol.for("mpep.interaction.shortcut-hints.v1");
const shared = globalThis as typeof globalThis & { [key]?: ShortcutHintMode };

export function getShortcutHintMode(): ShortcutHintMode {
	return shared[key] ?? "auto";
}

export function setShortcutHintMode(mode: ShortcutHintMode): void {
	shared[key] = mode;
}

/** Read on every paint. Neither the preference nor the renderer is fixed at mount. */
export function showShortcutHints(tui: Pick<TUI, "mode">): boolean {
	const mode = getShortcutHintMode();
	return mode === "always" || (mode === "auto" && tui.mode === "regular");
}
