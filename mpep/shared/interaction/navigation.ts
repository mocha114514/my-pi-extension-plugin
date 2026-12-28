import { getKeybindings, isKeyRelease, isKeyRepeat, Key, matchesKey } from "@earendil-works/pi-tui";

export type PanelNavigation =
	| "up" | "down" | "left" | "right"
	| "pageUp" | "pageDown" | "home" | "end"
	| "confirm" | "cancel";

/**
 * Decode only inside a focused panel's navigation view, after its nested
 * dialogs and text inputs have had their turn. The caller owns the action,
 * including what cancel means. Nothing here subscribes to terminal input.
 */
export function readPanelNavigation(data: string): PanelNavigation | undefined {
	if (isKeyRelease(data) || data.includes("\x1b[200~")) return;
	const keys = getKeybindings();
	if (keys.matches(data, "tui.select.cancel")) return isKeyRepeat(data) ? undefined : "cancel";
	if (keys.matches(data, "tui.select.confirm")) return isKeyRepeat(data) ? undefined : "confirm";
	if (keys.matches(data, "tui.select.up")) return "up";
	if (keys.matches(data, "tui.select.down")) return "down";
	if (keys.matches(data, "tui.select.pageUp")) return "pageUp";
	if (keys.matches(data, "tui.select.pageDown")) return "pageDown";
	if (matchesKey(data, Key.left)) return "left";
	if (matchesKey(data, Key.right)) return "right";
	if (matchesKey(data, Key.home)) return "home";
	if (matchesKey(data, Key.end)) return "end";
}
