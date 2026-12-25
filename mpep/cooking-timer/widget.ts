import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { t } from "../shared/i18n/index.ts";
import { type Component, type TUI, truncateToWidth } from "@earendil-works/pi-tui";
import { createEditorStatus } from "./editor-status.ts";
import { collectTurns, formatElapsed, timingForTurn } from "./history.ts";
import { selectViewportTurn } from "./viewport.ts";
import { createViewportSync } from "./viewport-sync.ts";

const TIMING_LABELS = {
	completed: "timer.cooked",
	failed: "timer.failed",
	aborted: "timer.aborted",
} as const;

export function createCookedWidget(
	tui: TUI,
	ctx: ExtensionContext,
	working: () => boolean,
	onDispose?: () => void,
): Component & { dispose(): void; refresh(): void } {
	let text = "";
	let reserveRow = false;
	let pending = false;
	let disposed = false;
	let embedded = false;
	let branch: {
		leaf: SessionEntry | undefined;
		entries: readonly SessionEntry[];
		turns: ReturnType<typeof collectTurns>;
	} | undefined;
	const border = createEditorStatus(tui, () => !working() && text ? ctx.ui.theme.fg("dim", text) : "");
	const viewport = createViewportSync(tui, schedule);

	function schedule() {
		if (pending || disposed || working()) return;
		pending = true;
		// Measurement may precede transcript layout. Coalesce all measurements and
		// the fullscreen frame hook into one read of the completed layout.
		queueMicrotask(() => {
			pending = false;
			if (disposed || working()) return;
			const leaf = ctx.sessionManager.getLeafEntry();
			if (!branch || branch.leaf !== leaf) {
				const entries = ctx.sessionManager.getBranch();
				branch = { leaf, entries, turns: collectTurns(entries) };
			}
			const turn = selectViewportTurn(tui, branch.entries, branch.turns);
			const timing = timingForTurn(turn);
			let next = "";
			if (timing) {
				// A length stop ends the timed reply, but is not a successful completion.
				// Use Pi's final stop reason without changing which turns own a duration.
				const label = turn?.assistant?.message.stopReason === "length"
					? "turnNotify.truncatedWithSeconds"
					: TIMING_LABELS[timing.outcome];
				next = t(label, { elapsed: formatElapsed(timing.elapsedMs / 1000) });
			}
			// A missing duration must not resize the dock and shift the viewport center.
			const nextReserve = branch.turns.length > 0;
			if (next === text && nextReserve === reserveRow) return;
			const resized = !embedded && nextReserve !== reserveRow;
			text = next;
			reserveRow = nextReserve;
			if (resized) tui.requestRender();
			else viewport.repaint(widget, embedded);
		});
	}

	const widget = {
		render(width: number) {
			if (disposed) return [];
			viewport.sync();
			embedded = border.sync();
			if (working()) return [];
			schedule();
			return reserveRow && !embedded ? [text ? truncateToWidth(` ${ctx.ui.theme.fg("dim", text)}`, Math.max(1, width)) : ""] : [];
		},
		invalidate() {},
		refresh() {
			branch = undefined;
			text = "";
			tui.requestRender();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			onDispose?.();
			branch = undefined;
			text = "";
			viewport.dispose();
			border.dispose();
		},
	};
	return widget;
}
