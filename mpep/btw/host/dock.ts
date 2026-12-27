import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type {
	Component, Focusable, OverlayHandle, OverlayOptions, TUI, TuiMouseEvent, TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { bindBtw, canUsePanels, panelPress, sidePanelOpened } from "../../shared/editor/ask-list.ts";
import { createEditorBorder, type EditorBorderHandle } from "../../shared/editor/border.ts";
import { wrapMethod } from "../../shared/method-wrappers.ts";
import type { BtwPanel } from "../ui/panel.ts";

/** Pi keeps its TUI reference stable, but can replace the editor inside it.
 * A dock owns one widget installation, not the lifetime of the conversation. */
export class BtwDock {
	private readonly border: EditorBorderHandle;
	private readonly unbind: () => void;
	private editor?: ReturnType<EditorBorderHandle["getEditor"]>;
	private removeGuard?: () => void;
	private surface?: Component;
	private bottom = 0;
	private scheduled = false;
	private disposed = false;

	constructor(readonly tui: TUI, private readonly panel: BtwPanel, ui: Pick<ExtensionUIContext, "theme">) {
		this.border = createEditorBorder(tui, {
			position: "right",
			order: -2,
			priority: -1,
			label: () => ui.theme.fg(this.surface ? "accent" : "muted", "btw"),
			onClick: () => { void this.toggle(); },
		});
		this.unbind = bindBtw(tui, ask => {
			const owner = this.focus();
			return !!owner && !!this.editor &&
				(owner === this.editor || owner === this.surface || owner === ask);
		});
		this.sync();
	}

	private focus(): Component | null | undefined {
		// Both concrete Pi renderers expose this through the stable UI reference.
		return (this.tui as TUI & { getFocusedComponent?(): Component | null }).getFocusedComponent?.();
	}

	private sync(): void {
		this.border.sync();
		const editor = this.border.getEditor();
		if (editor === this.editor) return;
		this.removeGuard?.();
		this.editor = editor;
		if (this.surface) this.panel.collapse();
		if (!editor) return;

		// Pi dispatches uncovered mouse cells to the dock even under a capturing
		// dialog. Guard only this mounted editor's border hook. J03 still owns
		// label admission, measurement, press capture and hit testing.
		let press: (() => boolean) | undefined;
		this.removeGuard = wrapMethod<typeof editor, [TuiMouseEvent], TuiMouseEventResult | undefined>(
			editor, "handleMouse", (next, event) => {
				if (!canUsePanels(this.tui)) {
					press = undefined;
					return { handled: true };
				}
				if (this.surface && (event.y !== 0 || event.button !== "left")) return { handled: true };
				if (event.type === "press") press = panelPress(this.tui);
				if (event.type === "click" && event.y === 0 && !press?.()) return { handled: true };
				const result = next(event);
				return this.surface ? { ...result, handled: true, focus: false } : result;
			},
		);
	}

	private measure(): number {
		const anchor = this.border.getAnchor();
		return anchor ? Math.max(0, this.tui.terminal.rows - anchor.row) : 0;
	}

	/** BtwPanel reserves two rows itself. Give it the space above the real
	 * border rather than clipping the bottom toolbar of a full-height panel. */
	get rows(): number {
		return this.tui.terminal.rows - Math.max(0, this.bottom - 2);
	}

	async toggle(): Promise<void> {
		if (this.disposed || !canUsePanels(this.tui)) return;
		this.bottom = this.measure();
		await this.panel.toggle();
	}

	show(panel: Component & Focusable, options?: OverlayOptions): OverlayHandle {
		const dock = this;
		const release = sidePanelOpened(this.tui, () => this.panel.collapse());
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
			handleMouse: event => this.surface === surface && this.focus() === surface
				? panel.handleMouse?.(event) : { handled: true },
		};
		this.surface = surface;
		const handle = this.tui.showOverlay(surface, {
			...options,
			get margin() { return { bottom: dock.bottom }; },
		});
		return {
			...handle,
			hide: () => {
				if (this.surface !== surface) return;
				handle.hide();
				this.surface = undefined;
				release();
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
		this.panel.collapse();
		this.removeGuard?.();
		this.unbind();
		this.border.dispose();
		this.editor = undefined;
	}
}
