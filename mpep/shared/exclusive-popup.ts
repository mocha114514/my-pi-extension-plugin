import type { Component, TUI } from "@earendil-works/pi-tui";

interface Owner {
	root: Component;
	close(): void;
	surfaces: WeakSet<Component>;
}

interface Slot {
	current?: Owner;
	generation: number;
}

// Pi can evaluate this module once per extension. Its stable TUI reference is
// shared by widgets, footers and custom dialogs, even across renderer changes.
const key = Symbol.for("mpep.exclusive-popup.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<TUI, Slot> };
const slots = shared[key] ??= new WeakMap<TUI, Slot>();

function slotFor(tui: TUI): Slot {
	let slot = slots.get(tui);
	if (!slot) {
		slot = { generation: 0 };
		slots.set(tui, slot);
	}
	return slot;
}

export interface PopupVisit {
	/** A nested view shares its parent's lifetime, not a second slot. */
	include(surface: Component): void;
	/** Call on every exit, including Escape, widget teardown and failed mounting. */
	release(): void;
}

/** Claim immediately before mounting. Close the old surface first so Pi saves
 * the right return focus. There is deliberately no stack of suspended panels. */
export function claimPopup(tui: TUI, surface: Component, close: () => void): PopupVisit {
	const slot = slotFor(tui);
	const previous = slot.current;
	const owner = { root: surface, close, surfaces: new WeakSet([surface]) };
	slot.current = owner;
	slot.generation++;

	// Publish the new identity first: the previous close can release its visit
	// synchronously, or much later in an async custom dialog's finally block.
	const release = () => {
		if (slot.current !== owner) return;
		slot.current = undefined;
		slot.generation++;
	};
	try {
		previous?.close();
	} catch (error) {
		release();
		throw error;
	}
	return { include: child => owner.surfaces.add(child), release };
}

export function hasPopup(tui: TUI): boolean {
	return !!slots.get(tui)?.current;
}

/** A nested view shares mouse ownership, but not the root's keyboard shortcuts. */
export function isPopupRoot(tui: TUI, component: Component): boolean {
	return slots.get(tui)?.current?.root === component;
}

/** Only participants consult this gate. Never hook the editor or redirect
 * input to an unrelated dialog. A focused peer is a valid switch target. */
export function canUsePopup(tui: TUI): boolean {
	const host = tui as TUI & {
		isOverlayFocused?(): boolean;
		getFocusedComponent?(): Component | null;
	};
	if (!host.isOverlayFocused?.()) return true;
	const focused = host.getFocusedComponent?.();
	return !!focused && !!slots.get(tui)?.current?.surfaces.has(focused);
}

/** Pi can deliver a captured click after another dialog has opened AND closed.
 * Its focus counter catches that round trip; the generation also invalidates
 * pending async opens when a non-capturing peer has since been dismissed. */
export function popupPress(tui: TUI): () => boolean {
	const slot = slotFor(tui);
	const generation = slot.generation;
	const order = Reflect.get(tui, "focusOrderCounter");
	const allowed = canUsePopup(tui);
	return () => allowed && generation === slot.generation &&
		order === Reflect.get(tui, "focusOrderCounter") && canUsePopup(tui);
}
