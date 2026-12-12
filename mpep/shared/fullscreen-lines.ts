import type { TuiAltScreen } from "@earendil-works/pi-tui";

type ScreenSource = Partial<Pick<TuiAltScreen, "getScreenLines">> & {
	readonly previousScreen?: readonly string[];
};

/**
 * Read the last painted frame, never the next layout or the scrollback document.
 * Pi 1.9.1 and 1.10 copy the entire row array in getScreenLines(). Prefer that
 * API for one-off reads, but borrow the same rows for hover and drag rendering.
 * Never mutate or retain the result: Pi replaces the array when it commits a frame.
 */
export function readFullscreenLines(tui: object, access: "snapshot" | "borrow"): readonly string[] | undefined {
	const host = tui as ScreenSource;
	if (access === "borrow" || typeof host.getScreenLines !== "function") {
		const lines = host.previousScreen;
		if (Array.isArray(lines)) return lines;
	}
	return typeof host.getScreenLines === "function" ? host.getScreenLines() : undefined;
}
