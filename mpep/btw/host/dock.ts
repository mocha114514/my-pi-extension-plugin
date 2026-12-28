import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type {
	Component, Focusable, OverlayHandle, OverlayOptions, TUI,
} from "@earendil-works/pi-tui";
import { canUsePopup, claimPopup, hasPopup, popupPress } from "../../shared/exclusive-popup.ts";
import { createEditorBorder, type EditorBorderHandle } from "../../shared/editor/border.ts";
import {
	registerInteraction, type InteractionBinding, type InteractionSource,
} from "../../shared/interaction/shortcuts.ts";
import type { BtwPanel } from "../ui/panel.ts";

/** Pi keeps its TUI reference stable, but can replace the editor inside it.
 * A dock owns one widget installation, not the lifetime of the conversation. */
export class BtwDock {
	private readonly border: EditorBorderHandle;
	private readonly binding: InteractionBinding;
	private editor?: ReturnType<EditorBorderHandle["getEditor"]>;
	private branch = 0;
	private surface?: Component;
	private bottom = 0;
	private scheduled = false;
	private disposed = false;

	constructor(
		readonly tui: TUI,
		private readonly panel: BtwPanel,
		ui: Pick<ExtensionUIContext, "theme" | "onTerminalInput">,
	) {
		this.border = createEditorBorder(tui, {
			position: "right",
			order: -2,
			priority: -1,
			label: () => ui.theme.fg(this.surface ? "accent" : "muted", this.binding.label("btw")),
			captureClick: () => {
				const branch = this.branch;
				const valid = popupPress(tui);
				return () => this.branch === branch && valid();
			},
			onClick: () => { void this.toggle(); },
		});
		this.binding = registerInteraction(tui, ui, "btw", {
			getEditor: this.border.getEditor,
			getPanel: () => this.surface,
			allowSwitch: () => true,
			canHandle: source => {
				if (!this.border.getEditor()) return false;
				if (this.surface) return source === "editor" || this.panel.acceptsShortcut;
				return this.panel.fits(this.availableRows(this.measure()));
			},
			onKey: source => this.onKey(source),
		});
		this.sync();
	}

	private onKey(source: InteractionSource): boolean {
		// A click in the main editor can leave the same visit visible. Return
		// to it without dismissing a pending confirmation or losing its draft.
		if (source === "editor" && this.surface) {
			this.tui.setFocus(this.surface);
			return this.focus() === this.surface;
		}

		// Opening publishes the loading view before awaiting capture. Only a
		// synchronous transition consumes the key, never the promise itself.
		const previous = this.surface;
		void this.toggle();
		return this.surface !== previous;
	}

	private focus(): Component | null | undefined {
		// Both concrete Pi renderers expose this through the stable UI reference.
		return (this.tui as TUI & { getFocusedComponent?(): Component | null }).getFocusedComponent?.();
	}

	private sync(): void {
		this.border.sync();
		const editor = this.border.getEditor();
		if (editor === this.editor) return;
		this.editor = editor;
		if (this.surface) this.panel.collapse();
	}

	/** A tree change can reuse the same editor and focus. */
	cancelPress(): void { this.branch++; }

	private measure(): number {
		const anchor = this.border.getAnchor();
		return anchor ? Math.max(0, this.tui.terminal.rows - anchor.row) : 0;
	}

	/** The panel's height budget leaves one row for Pi's top-right flash
	 * and two below for the editor. Account for any deeper dock here. */
	private availableRows(bottom: number): number {
		return this.tui.terminal.rows - Math.max(0, bottom - 2);
	}

	get rows(): number { return this.availableRows(this.bottom); }

	/** An automatic rebind is not an explicit request to switch popups. */
	resume(): void {
		if (this.editor?.focused && !hasPopup(this.tui) && !this.tui.hasOverlay()) void this.toggle();
	}

	async toggle(): Promise<void> {
		if (this.disposed || !this.editor || !canUsePopup(this.tui)) return;
		this.bottom = this.measure();
		await this.panel.toggle();
	}

	show(panel: Component & Focusable, options?: OverlayOptions): OverlayHandle {
		const dock = this;
		// One target per visit. A captured mouse release can arrive after a
		// rebind, even when the same conversation has already reopened.
		const surface: Component & Focusable = {
			capturesViewportInput: true,
			get focused() { return dock.surface === surface && panel.focused; },
			set focused(value) { if (dock.surface === surface) panel.focused = value; },
			invalidate: () => panel.invalidate(),
			render: width => this.surface === surface ? panel.render(width) : [],
			handleInput: data => {
				if (this.surface === surface && this.focus() === surface) panel.handleInput?.(data);
			},
			handleMouse: event => {
				if (this.surface !== surface || !canUsePopup(this.tui)) return { handled: true };
				if (this.focus() !== surface) return { handled: true, focus: event.type === "press" };
				return panel.handleMouse?.(event);
			},
		};
		const visit = claimPopup(this.tui, surface, () => this.panel.collapse());
		this.surface = surface;
		const handle = this.tui.showOverlay(surface, {
			...options,
			get margin() { return { top: 1, bottom: dock.bottom }; },
		});
		return {
			...handle,
			hide: () => {
				if (this.surface !== surface) return;
				handle.hide();
				this.surface = undefined;
				visit.release();
			},
		};
	}

	render(): string[] {
		if (this.disposed) return [];
		this.sync();
		if (this.surface && !this.scheduled) {
			// The widget is measured before Pi commits the new dock bounds.
			const visit = this.surface;
			this.scheduled = true;
			queueMicrotask(() => {
				this.scheduled = false;
				if (this.disposed || this.surface !== visit) return;
				const bottom = this.measure();
				if (this.bottom === bottom) return;
				this.bottom = bottom;
				this.tui.requestRender();
			});
		}
		return [];
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.binding.dispose();
		this.panel.collapse();
		this.border.dispose();
		this.editor = undefined;
	}
}
