// Top-right transient interactive toast notification for intercepted stderr logs.

import {
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { popupPress } from "../shared/exclusive-popup.ts";
import { canUseStderr } from "./modal.ts";
import { type OverlayOwner, standalone, StderrOverlay } from "./overlay.ts";

export interface StderrToastOptions {
	owner?: OverlayOwner;
	tui: TUI;
	onOpenModal: () => void;
	onDispose?: () => void;
	durationSec?: number;
}

export class StderrToastComponent extends StderrOverlay {
	private readonly onOpenModal: () => void;
	private readonly onDispose?: () => void;
	private readonly initialDurationSec: number;
	private remainingSec: number;
	private newCount: number;
	private timer?: NodeJS.Timeout;
	private isHovered = false;
	private lastRenderedWidth = 0;
	private press?: () => boolean;

	constructor(options: StderrToastOptions) {
		super(options.tui, options.owner);
		this.onOpenModal = options.onOpenModal;
		this.onDispose = options.onDispose;
		this.initialDurationSec = options.durationSec ?? 10;
		this.remainingSec = this.initialDurationSec;
		this.newCount = 0;
	}

	/**
	 * Reset/extend the toast countdown and bump the counter when new logs arrive.
	 */
	bump(addedCount: number): void {
		if (!this.active) return;
		this.newCount += addedCount;
		this.remainingSec = this.initialDurationSec;
		this.startTimer();
		this.requestRender();
	}

	private startTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = setInterval(() => {
			if (!this.active) return;
			this.remainingSec--;
			if (this.remainingSec <= 0) this.dispose();
			else this.requestRender();
		}, 1000);
		this.timer.unref();
	}

	private get label(): string {
		const countLabel = this.newCount > 1 ? ` (${this.newCount} logs)` : "";
		const label = this.owner.interaction?.label("stderr") ?? "stderr";
		return ` ⚠ ${label}${countLabel} (Click to view) [${this.remainingSec}s] `;
	}

	get preferredWidth(): number {
		// Keep Pi's default overlay ceiling. Pi also clamps to the available columns.
		return Math.min(80, visibleWidth(this.label));
	}

	render(width: number): string[] {
		if (!this.active || this.remainingSec <= 0) return [];

		// Styled notification label:
		// Hover: bright amber background + underlined text
		// Normal: inverted amber/yellow warning badge
		const rawText = this.label;

		let styled: string;
		if (this.isHovered) {
			styled = `\x1b[1;30;43;4m${rawText}\x1b[0m`;
		} else {
			styled = `\x1b[1;33;40m${rawText}\x1b[0m`;
		}

		const rendered = truncateToWidth(styled, Math.max(1, width), "");
		this.lastRenderedWidth = visibleWidth(rendered);
		return [rendered];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.active) return { handled: false };

		// Check if mouse is hovering over this component row (row 0 in relative overlay coordinates)
		if (event.y === 0 && event.x >= 0 && event.x < this.lastRenderedWidth) {
			if (event.type === "press") this.press = popupPress(this.tui);
			if (event.type === "move" || event.type === "press") {
				if (!this.isHovered) {
					this.isHovered = true;
					this.requestRender();
				}
			}

			if (event.type === "click" || (event.type === "release" && event.button === "left")) {
				// A captured release can arrive after another dialog opened and closed.
				if (this.press?.() === false || !canUseStderr(this.tui, "mouse")) return { handled: true };
				this.dispose();
				try {
					this.onOpenModal();
				} catch {
					// The host may have closed while dismissing the toast.
				}
				return { handled: true };
			}
			return { handled: true };
		}

		if (this.isHovered) {
			this.isHovered = false;
			this.requestRender();
		}

		return { handled: false };
	}

	protected detach(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.onDispose?.();
	}
}

export function showStderrToast(
	tui: TUI,
	onOpenModal: () => void,
	addedCount: number,
	owner: OverlayOwner = standalone,
): void {
	if (!owner.ensureCurrent()) return;
	if (owner.toast) {
		owner.toast.bump(addedCount);
		return;
	}

	const toast = new StderrToastComponent({
		owner,
		tui,
		onOpenModal,
		onDispose: () => {
			if (owner.toast === toast) owner.toast = undefined;
		},
		durationSec: 10,
	});
	owner.toast = toast;
	toast.mount({
		anchor: "top-right",
		// Pi reads the options again for each frame. Resize in place without
		// remounting or changing the hit area before the next paint.
		get width() { return toast.preferredWidth; },
		margin: 1,
		nonCapturing: true,
	});
	toast.bump(addedCount);
}

export function dismissStderrToast(owner: OverlayOwner = standalone): void {
	owner.toast?.dispose();
}
