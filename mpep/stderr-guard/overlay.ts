import type { Component, OverlayHandle, OverlayOptions, TUI } from "@earendil-works/pi-tui";
import type { InteractionBinding } from "../shared/interaction/shortcuts.ts";
import type { StderrModalComponent } from "./modal.ts";
import type { StderrToastComponent } from "./toast.ts";

// The writer is process-wide, but overlays belong to a single widget binding.
export interface OverlayOwner {
	// Probe before any UI access and release a stale binding on first use.
	ensureCurrent(): boolean;
	isRunnerActive(): boolean;
	interaction?: InteractionBinding;
	modal?: StderrModalComponent;
	toast?: StderrToastComponent;
}

// Direct users of the overlay helpers have no Pi runner to invalidate.
export const standalone: OverlayOwner = { ensureCurrent: () => true, isRunnerActive: () => true };

// Pi reloads extensions without a module cache. Share only the handles we mounted,
// keyed weakly by the actual renderer, not its switchable InteractiveMode proxy.
type MountedHandles = Map<OverlayHandle, OverlayOwner>;
const slot = Symbol.for("mpep.stderr-guard.overlay-handles");
const registry = globalThis as typeof globalThis & { [slot]?: WeakMap<object, MountedHandles> };
const byRenderer = registry[slot] ??= new WeakMap<object, MountedHandles>();

function hideHandle(handle: OverlayHandle): void {
	try {
		// Pi retargets the focus chain and restores focus only if this entry held it.
		handle.hide();
	} catch {
		// The host may already be tearing down the overlay stack.
	}
}

/** Only a new, live bridge can retire abandoned handles on its own renderer. */
export function reclaimStaleOverlays(tui: TUI, current: OverlayOwner): void {
	if (!current.ensureCurrent()) return;
	const renderer = tui.valueOf();
	const handles = byRenderer.get(renderer);
	if (!handles) return;
	for (const [handle, previous] of [...handles]) {
		if (previous.isRunnerActive()) continue;
		// Separate widget hosts may never have disposed the old bridge. Finish its
		// local teardown before hiding, without consulting the invalid UI.
		previous.ensureCurrent();
		if (!current.ensureCurrent() || tui.valueOf() !== renderer) return;
		if (handles.delete(handle)) hideHandle(handle);
	}
}

export abstract class StderrOverlay implements Component {
	protected readonly tui: TUI;
	protected readonly owner: OverlayOwner;
	private handle?: OverlayHandle;
	private mounts?: MountedHandles;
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
			if (this.owner !== standalone) {
				const renderer = this.tui.valueOf();
				this.mounts = byRenderer.get(renderer) ?? new Map();
				byRenderer.set(renderer, this.mounts);
			}
			this.setHandle(this.tui.showOverlay(this, options));
		} catch {
			// A failed mount must not leave a subscription or an occupied slot.
			this.dispose();
		}
	}

	setHandle(handle: OverlayHandle): void {
		this.mounts?.set(handle, this.owner);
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
		// Leave an invalid runner's handle for a live bridge on this renderer.
		if (!this.owner.isRunnerActive()) return;
		this.mounts?.delete(handle);
		hideHandle(handle);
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
