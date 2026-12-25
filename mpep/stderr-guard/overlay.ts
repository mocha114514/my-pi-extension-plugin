import type { Component, OverlayHandle, OverlayOptions, TUI } from "@earendil-works/pi-tui";
import type { StderrModalComponent } from "./modal.ts";
import type { StderrToastComponent } from "./toast.ts";

// The writer is process-wide, but overlays belong to a single widget binding.
export interface OverlayOwner {
	// Probe before any UI access and release a stale binding on first use.
	ensureCurrent(): boolean;
	isRunnerActive(): boolean;
	modal?: StderrModalComponent;
	toast?: StderrToastComponent;
}

// Direct users of the overlay helpers have no Pi runner to invalidate.
export const standalone: OverlayOwner = { ensureCurrent: () => true, isRunnerActive: () => true };

export abstract class StderrOverlay implements Component {
	protected readonly tui: TUI;
	private readonly owner: OverlayOwner;
	private handle?: OverlayHandle;
	private disposed = false;

	constructor(tui: TUI, owner: OverlayOwner = standalone) {
		this.tui = tui;
		this.owner = owner;
	}

	protected get active(): boolean {
		return !this.disposed && this.owner.ensureCurrent();
	}

	abstract render(width: number): string[];
	protected abstract detach(): void;
	invalidate(): void {}

	mount(options: OverlayOptions): void {
		try {
			this.setHandle(this.tui.showOverlay(this, options));
		} catch {
			// A failed mount must not leave a subscription or an occupied slot.
			this.dispose();
		}
	}

	setHandle(handle: OverlayHandle): void {
		// showOverlay can synchronously render or close the component.
		if (this.active) this.handle = handle;
		else this.hide(handle);
	}

	protected requestRender(): void {
		if (!this.active) return;
		try {
			this.tui.requestRender();
		} catch {
			this.dispose();
		}
	}

	private hide(handle: OverlayHandle): void {
		// Pi's hide already requests a render. Never call it on an invalid runner.
		if (!this.owner.isRunnerActive()) return;
		try {
			handle.hide();
		} catch {
			// The host may already be tearing down the overlay stack.
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const handle = this.handle;
		this.handle = undefined;
		// Release local ownership before any potentially reentrant host call.
		try {
			this.detach();
		} catch {
			// A close callback must not prevent the remaining teardown.
		}
		if (handle) this.hide(handle);
	}
}
