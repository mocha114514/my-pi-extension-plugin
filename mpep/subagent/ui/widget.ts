/**
 * TUI presence for live subagent instances.
 *
 * Two pieces:
 *   - Indicator: the left slot of the shared row above the editor ("● N subagents"),
 *     colored by the most urgent status present. Hidden entirely when the pool is
 *     empty. The model occupies the right slot. Click toggles the overlay.
 *   - Overlay: a floating, non-focus-capturing panel anchored bottom-left
 *     (just above the editor), one row per instance with a colored status dot,
 *     id, model and thinking level. Capped height with mouse-wheel scrolling.
 *
 * Display-only transitions take precedence over committed mailbox status.
 * The indicator shows a transition label when its dot represents one.
 */

import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n/index.ts";
import { setEditorStatusSlot } from "../../shared/editor/status-row.ts";
import { panelFrame as box } from "../../shared/panel-frame.ts";
import { runningStatus, type Instance, type InstancePool, type InstanceStatus } from "../pool.ts";

/** Content rows visible before wheel scrolling kicks in. */
const MAX_VIEWPORT_ROWS = 8;

type WidgetStatus = InstanceStatus | "starting" | "deleting" | ReturnType<typeof runningStatus>;

const STATUS_COLOR: Record<WidgetStatus, ThemeColor> = {
	deleting: "warning",
	starting: "accent",
	running: "success",
	waiting_answer: "warning",
	start_unconfirmed: "warning",
	awaiting_decision: "warning",
	kept: "accent",
	recovered: "dim",
};

const STATUS_LABEL: Record<WidgetStatus, string> = {
	deleting: "deleting",
	starting: "starting",
	running: "running",
	waiting_answer: "waiting_answer",
	start_unconfirmed: "start_unconfirmed",
	awaiting_decision: "awaiting",
	kept: "kept",
	recovered: "leftover",
};

/** Prefer a transition over ordinary statuses so the indicator does not hide it. */
const STATUS_PRIORITY: readonly WidgetStatus[] = [
	"deleting", "starting", "waiting_answer", "start_unconfirmed", "running", "awaiting_decision", "kept", "recovered",
];

function widgetStatus(pool: InstancePool, instance: Instance): WidgetStatus {
	const transition = pool.listTransition(instance);
	if (transition === "starting" || transition === "deleting") return transition;
	return instance.meta.status === "running" ? runningStatus(instance) : instance.meta.status;
}

/** Strip the provider prefix for compact display: "local-x/flash" -> "flash". */
function shortModel(model: string | undefined): string {
	if (!model) return "default";
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

class SubagentOverlay implements Component {
	private scrollOffset = 0;

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly pool: InstancePool,
		private readonly viewportCap: number,
		/** A layout shift can put the indicator under the panel, so clicking
		 * anywhere on the panel must still close it. */
		private readonly onClose: () => void,
	) {}

	invalidate(): void {}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && event.button === "left") {
			this.onClose();
			return { handled: true };
		}
		if (event.type !== "wheel" || event.wheelDelta === undefined) return undefined;
		const maxOffset = Math.max(0, this.pool.list().length - this.viewportCap);
		// wheelDelta is in logical lines; negative scrolls up.
		this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset + event.wheelDelta));
		return { handled: true };
	}

	render(width: number): string[] {
		const theme = this.ctx.ui.theme;
		const items = this.pool.list();
		if (items.length === 0) return [];
		const maxOffset = Math.max(0, items.length - this.viewportCap);
		if (this.scrollOffset > maxOffset) {
			this.scrollOffset = maxOffset;
		}

		const title = ` ${t("subagent.overlayTitle")} (${items.length}) `;
		const rows = items.map((item) => {
			const state = widgetStatus(this.pool, item);
			const dot = theme.fg(STATUS_COLOR[state], "●");
			const id = item.meta.id;
			const model = shortModel(item.meta.model);
			const thinking = item.meta.thinking ?? "default";
			const status = theme.fg(STATUS_COLOR[state], STATUS_LABEL[state]);
			return { dot, id, model, thinking, status };
		});

		// Clamp content widths to the allocated overlay width so Pi does not
		// truncate the right border.
		const plain = (s: string) => visibleWidth(s);
		const idW = Math.max(...rows.map((r) => plain(r.id)));
		const modelW = Math.max(...rows.map((r) => plain(r.model)));
		const thinkW = Math.max(...rows.map((r) => plain(r.thinking)));
		const natural = idW + modelW + thinkW + 8 + 12;
		const boxWidth = Math.max(0, Math.min(natural, width));
		const slice = rows.slice(this.scrollOffset, this.scrollOffset + this.viewportCap);
		if (boxWidth < Math.max(...rows.map(row => plain(row.status))) + 2) {
			// A border is less useful than the state it would displace.
			return slice.map(row => truncateToWidth(row.status, boxWidth, ""));
		}

		const border = (text: string) => theme.fg(box.color, text);
		const side = border(box.side);
		const lines: string[] = [];

		// Reapply the frame color after the heading and footer reset the foreground.
		const heading = truncateToWidth(title, boxWidth - 2, "");
		const topInner = boxWidth - 2 - plain(heading);
		lines.push(
			border(box.topLeft) + theme.fg("accent", heading) + border(box.line(topInner) + box.topRight),
		);
		for (const row of slice) {
			const columns = ` ${row.dot} ${row.id.padEnd(idW)}  ${row.model.padEnd(modelW)}  ${row.thinking.padEnd(thinkW)}`;
			// Give the status its own width budget so a long ID or model does not
			// hide a transition. Count terminal cells, not ANSI escape sequences.
			const available = boxWidth - 2 - plain(row.status);
			const gap = Math.min(2, available);
			const clipped = truncateToWidth(columns, available - gap, "");
			const content = clipped + " ".repeat(gap) + row.status;
			const pad = Math.max(0, boxWidth - 2 - plain(content));
			lines.push(side + content + " ".repeat(pad) + side);
		}

		const scrolled = items.length > this.viewportCap;
		const hint = scrolled ? ` ${this.scrollOffset + 1}-${Math.min(items.length, this.scrollOffset + this.viewportCap)}/${items.length} ` : "";
		const footer = truncateToWidth(hint, boxWidth - 2, "");
		const bottomInner = boxWidth - 2 - plain(footer);
		lines.push(
			border(box.bottomLeft + box.line(bottomInner)) + theme.fg("dim", footer) + border(box.bottomRight),
		);
		return lines;
	}
}

class SubagentIndicator implements Component {
	constructor(
		private readonly ctx: ExtensionContext,
		private readonly pool: InstancePool,
		private readonly toggleOverlay: (anchorRow?: number) => void,
	) {}

	invalidate(): void {}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && event.button === "left" && event.y === 0) {
			// screenY is the indicator's absolute terminal row: the overlay opens
			// UPWARD with its bottom edge glued to this line.
			this.toggleOverlay(event.screenY);
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const items = this.pool.list();
		if (items.length === 0) return [];
		const theme = this.ctx.ui.theme;
		const statuses = new Set(items.map(item => widgetStatus(this.pool, item)));
		const top = STATUS_PRIORITY.find(status => statuses.has(status)) ?? "kept";
		const dot = theme.fg(STATUS_COLOR[top], "●");
		const label = theme.fg("dim", t("subagent.indicator", { count: items.length }));
		const transition = top === "starting" || top === "deleting" || top === "waiting_answer" || top === "start_unconfirmed"
			? theme.fg(STATUS_COLOR[top], ` · ${top}`) : "";
		return [truncateToWidth(` ${dot} ${label}${transition}`, Math.max(1, width))];
	}
}

export interface SubagentWidgetController {
	/** Repaint after changing a local transition that does not emit a pool change. */
	refresh(): void;
	dispose(): void;
}

/** Mount the indicator widget and wire the click-to-toggle overlay. */
export function installSubagentWidget(ctx: ExtensionContext, pool: InstancePool): SubagentWidgetController {
	if (!ctx.hasUI || ctx.mode !== "tui") return { refresh() {}, dispose() {} };

	let tui: TUI | undefined;
	let overlayHandle: OverlayHandle | undefined;

	const closeOverlay = () => {
		overlayHandle?.hide();
		overlayHandle = undefined;
	};
	const toggleOverlay = (anchorRow?: number) => {
		if (overlayHandle) return closeOverlay();
		if (!tui || pool.list().length === 0) return;

		// Pin the bottom edge just above the indicator. Pi recomputes the top
		// from the rendered height, so adding or removing rows needs no remount.
		// Fall back to the terminal corner if even one framed row cannot fit.
		const above = anchorRow !== undefined && anchorRow >= 3;
		const cap = above ? Math.min(MAX_VIEWPORT_ROWS, anchorRow - 2) : MAX_VIEWPORT_ROWS;
		overlayHandle = tui.showOverlay(new SubagentOverlay(ctx, pool, cap, closeOverlay), {
			anchor: "bottom-left",
			margin: above ? { left: 1, bottom: tui.terminal.rows - anchorRow } : 1,
			width: Math.max(1, Math.min(tui.terminal.columns - 2, 120)),
			maxHeight: cap + 2,
			nonCapturing: true,
		});
	};

	const indicatorSlot = setEditorStatusSlot(ctx.ui, "left", (tuiInstance) => {
		tui = tuiInstance;
		return new SubagentIndicator(ctx, pool, toggleOverlay);
	});

	// Reopening even a non-capturing panel would paint it over newer dialogs
	// without moving keyboard focus. Keep the original layer and scroll state.
	const refresh = () => {
		if (pool.list().length === 0) closeOverlay();
		tui?.requestRender();
	};
	const unsubscribe = pool.onChange(refresh);

	// Terminal resizes move the indicator row; the absolute anchor we captured
	// at click time would then be stale (panel could cover the indicator).
	// Close on resize — the next click reopens at a fresh coordinate.
	const onResize = () => closeOverlay();
	process.stdout.on("resize", onResize);

	return {
		refresh,
		dispose() {
			unsubscribe();
			process.stdout.off("resize", onResize);
			closeOverlay();
			indicatorSlot.dispose();
			tui = undefined;
		},
	};
}
