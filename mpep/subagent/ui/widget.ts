/**
 * TUI presence for live subagent instances.
 *
 * Two pieces:
 *   - Indicator: the left slot of the shared row above the editor ("● N subagents"),
 *     colored by the most urgent status present. Hidden entirely when the pool is
 *     empty. The model occupies the right slot. Click toggles the overlay.
 *   - Overlay: a passive click preview or a keyboard-focused list. F5 takes
 *     over the same preview, including its scroll position. Both paths share
 *     one popup visit and one viewport.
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
import { centeredPopup, getMainEditor } from "../../shared/editor/border.ts";
import { setEditorStatusSlot } from "../../shared/editor/status-row.ts";
import { canUsePopup, claimPopup, isPopupRoot, popupPress, type PopupVisit } from "../../shared/exclusive-popup.ts";
import { t } from "../../shared/i18n/index.ts";
import { readPanelNavigation } from "../../shared/interaction/navigation.ts";
import { registerInteraction, type InteractionBinding } from "../../shared/interaction/shortcuts.ts";
import { panelFrame as box } from "../../shared/panel-frame.ts";
import { runningStatus, type Instance, type InstancePool, type InstanceStatus } from "../pool.ts";

/** Content rows visible before scrolling kicks in. */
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

// A captured release may arrive after a different dialog has opened and closed.
// Keep each press local to its indicator or panel, never to the whole terminal.
function leftClick(tui: TUI, accept: () => boolean, click: (event: TuiMouseEvent) => void) {
	let press: (() => boolean) | undefined;
	return (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
		if (event.button !== "left") return;
		if (event.type === "press") {
			press = accept() ? popupPress(tui) : undefined;
			return { handled: true, capture: true, focus: false };
		}
		if (event.type !== "click") return;
		const valid = press;
		press = undefined;
		if (valid?.() && accept()) click(event);
		return { handled: true, focus: false };
	};
}

class SubagentOverlay implements Component {
	focused = false;
	private scrollOffset = 0;
	private readonly click: ReturnType<typeof leftClick>;

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly pool: InstancePool,
		private readonly viewportCap: number,
		tui: TUI,
		private readonly active: () => boolean,
		private readonly onClose: () => void,
	) {
		// The panel itself remains a close target if layout moves over the indicator.
		this.click = leftClick(tui, active, onClose);
	}

	invalidate(): void {}

	clamp(count: number): void {
		this.setOffset(this.scrollOffset, count);
	}

	private setOffset(offset: number, count = this.pool.list().length): void {
		const last = Math.max(0, count - this.viewportCap);
		this.scrollOffset = Math.max(0, Math.min(offset, last));
	}

	handleInput(data: string): void {
		if (!this.focused || !this.active()) return;
		switch (readPanelNavigation(data)) {
			case "cancel": return this.onClose();
			case "up": return this.setOffset(this.scrollOffset - 1);
			case "down": return this.setOffset(this.scrollOffset + 1);
			case "pageUp": return this.setOffset(this.scrollOffset - this.viewportCap);
			case "pageDown": return this.setOffset(this.scrollOffset + this.viewportCap);
			case "home": return this.setOffset(0);
			case "end": return this.setOffset(Infinity);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || event.wheelDelta === undefined) return this.click(event);
		if (this.active()) this.setOffset(this.scrollOffset + event.wheelDelta);
		return { handled: true, focus: false };
	}

	render(width: number): string[] {
		const theme = this.ctx.ui.theme;
		const items = this.pool.list();
		if (items.length === 0) return [];
		this.clamp(items.length);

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

interface OpenPanel {
	panel: SubagentOverlay;
	handle: OverlayHandle;
	visit: PopupVisit;
	columns: number;
	rows: number;
}

/** The shared row outlives individual slots. Only this left slot owns F5. */
class SubagentIndicator implements Component {
	private readonly interaction: InteractionBinding;
	private open?: OpenPanel;
	private disposed = false;
	readonly handleMouse: ReturnType<typeof leftClick>;

	constructor(
		private readonly ctx: ExtensionContext,
		private readonly pool: InstancePool,
		private readonly tui: TUI,
	) {
		this.interaction = registerInteraction(tui, ctx.ui, "subagent", {
			getEditor: () => getMainEditor(tui),
			getPanel: () => this.open?.panel,
			allowSwitch: () => true,
			canHandle: source => source === "panel" ? !!this.open : this.available(),
			onKey: source => {
				if (source === "panel") return this.close();
				const preview = this.open;
				const target = preview ?? this.show();
				target.handle.focus();
				if (!target.panel.focused && !preview) this.close();
				return target.panel.focused;
			},
		});
		this.handleMouse = leftClick(tui, () => this.canInteract() && this.available(), event => {
			if (this.open) this.close();
			else this.show(event.screenY);
		});
	}

	invalidate(): void {}

	private available(): boolean {
		const { columns, rows } = this.tui.terminal;
		return !this.disposed && columns >= 10 && rows >= 6 && this.pool.list().length > 0 && !!getMainEditor(this.tui);
	}

	// Pointer events can reach an exposed part of the dock below an approval.
	// A temporary editor replacement or a peer's nested input must keep focus.
	private canInteract(): boolean {
		const host = this.tui as TUI & { getTopmostVisibleOverlay?(): { component: Component } | undefined };
		if (this.disposed || !canUsePopup(host) || host.getTopmostVisibleOverlay?.()) return false;
		if (this.open?.panel.focused) return true;
		const editor = getMainEditor(host);
		return !!editor?.focused && !editor.isShowingAutocomplete?.();
	}

	private show(anchorRow?: number): OpenPanel {
		const { tui } = this;
		const { columns, rows } = tui.terminal;
		const width = Math.min(columns - 2, 120);
		// Clicks have a precise painted row. Keyboard entry has no pointer
		// coordinate, especially on the regular screen with a short transcript.
		const above = anchorRow !== undefined && anchorRow >= 3 && anchorRow <= rows;
		const layout = above
			? { anchor: "bottom-left" as const, margin: { left: 1, bottom: rows - anchorRow }, maxHeight: anchorRow }
			: { ...centeredPopup(tui, width, 80), anchor: "left-center" as const };
		const cap = Math.min(MAX_VIEWPORT_ROWS, layout.maxHeight - 2);
		const panel: SubagentOverlay = new SubagentOverlay(
			this.ctx, this.pool, cap, tui,
			() => isPopupRoot(tui, panel) && this.canInteract(),
			() => this.close(),
		);
		const visit = claimPopup(tui, panel, () => this.close());
		try {
			const handle = tui.showOverlay(panel, { ...layout, width, maxHeight: cap + 2, nonCapturing: true });
			this.open = { panel, handle, visit, columns, rows };
			return this.open;
		} catch (error) {
			visit.release();
			throw error;
		}
	}

	private close(): boolean {
		const current = this.open;
		if (!current) return false;
		this.open = undefined;
		current.visit.release();
		// Pi may have replaced the original editor or put a dialog above us.
		// Only redirect our own focus; hide also repairs the dialog's return path.
		if (current.panel.focused) current.handle.unfocus({ target: getMainEditor(this.tui) ?? null });
		current.handle.hide();
		return true;
	}

	refresh(): void {
		if (this.disposed) return;
		// Clamp before the next key, even if the next frame has not painted yet.
		// Never remount a preview above a newer approval on a pool update.
		if (this.open) {
			const count = this.pool.list().length;
			if (count) this.open.panel.clamp(count);
			else this.close();
		}
		this.tui.requestRender();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.interaction.dispose();
		this.close();
	}

	render(width: number): string[] {
		if (this.disposed) return [];
		const items = this.pool.list();
		// A resize invalidates an absolute mouse anchor. React on the next
		// paint instead of subscribing to process-wide terminal events.
		const { columns, rows } = this.tui.terminal;
		if (this.open && (!items.length || columns !== this.open.columns || rows !== this.open.rows)) this.close();
		if (items.length === 0) return [];
		const theme = this.ctx.ui.theme;
		const statuses = new Set(items.map(item => widgetStatus(this.pool, item)));
		const top = STATUS_PRIORITY.find(status => statuses.has(status)) ?? "kept";
		const dot = theme.fg(STATUS_COLOR[top], "●");
		const label = theme.fg("dim", t("subagent.indicator", { count: items.length }));
		const transition = top === "starting" || top === "deleting" || top === "waiting_answer" || top === "start_unconfirmed"
			? theme.fg(STATUS_COLOR[top], ` · ${top}`) : "";
		const text = ` ${dot} ${label}${transition}`;
		const hinted = this.interaction.label(text);
		// Never truncate the status to squeeze in a partial shortcut.
		return [visibleWidth(hinted) <= width ? hinted : truncateToWidth(text, width)];
	}
}

export interface SubagentWidgetController {
	/** Repaint after changing a local transition that does not emit a pool change. */
	refresh(): void;
	dispose(): void;
}

/** Install one interaction binding per left-slot mount, not per pool update. */
export function installSubagentWidget(ctx: ExtensionContext, pool: InstancePool): SubagentWidgetController {
	if (!ctx.hasUI || ctx.mode !== "tui") return { refresh() {}, dispose() {} };

	let indicator: SubagentIndicator | undefined;
	const slot = setEditorStatusSlot(ctx.ui, "left", tui => {
		indicator?.dispose();
		indicator = new SubagentIndicator(ctx, pool, tui);
		return indicator;
	});
	const refresh = () => indicator?.refresh();
	const unsubscribe = pool.onChange(refresh);
	return {
		refresh,
		dispose() {
			unsubscribe();
			indicator?.dispose();
			indicator = undefined;
			slot.dispose();
		},
	};
}
