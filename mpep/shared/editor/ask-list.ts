import type { Component, TUI } from "@earendil-works/pi-tui";

type Close = () => void;
type Listener = (close: Close | undefined) => void;

interface Slot {
	close?: Close;
	listener?: Listener;
	ask?: Component;
	press?: object;
	allows?: (ask?: Component) => boolean;
}

// Pi may evaluate shared imports separately for each extension. Key the panels
// by Pi's stable TUI reference, not by the process or the current editor.
const key = Symbol.for("mpep.editor.ask-list.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<TUI, Slot> };
const slots = shared[key] ??= new WeakMap<TUI, Slot>();

function slotFor(tui: TUI): Slot {
	let slot = slots.get(tui);
	if (!slot) {
		slot = {};
		slots.set(tui, slot);
	}
	return slot;
}

/** Only the optional BTW host adds a focus boundary. Without it Ask/List
 * keep their original keyboard, navigation and popup behavior. */
export function bindBtw(tui: TUI, allows: NonNullable<Slot["allows"]>): () => void {
	const slot = slotFor(tui);
	slot.allows = allows;
	return () => {
		if (slot.allows !== allows) return;
		slot.allows = undefined;
		slot.press = undefined;
	};
}

export function hasBtw(tui: TUI): boolean {
	return !!slots.get(tui)?.allows;
}

export function canUsePanels(tui: TUI): boolean {
	const slot = slots.get(tui);
	return slot?.allows?.(slot.ask) ?? true;
}

/** Pi may deliver a captured click to its original target even after a
 * dialog opened AND closed. Focus equality alone misses that round trip.
 * Pi 1.11 advances this counter synchronously on overlay mount/raise, even
 * before a first paint. Read only its generation, never the overlay stack. */
export function panelPress(tui: TUI): () => boolean {
	const slot = slots.get(tui);
	if (!slot?.allows) return () => true;
	const press = slot.press = {};
	const order = Reflect.get(tui, "focusOrderCounter");
	return () => slot.press === press && order === Reflect.get(tui, "focusOrderCounter");
}

/** Tree changes can reuse the same TUI, focus owner and overlay order. */
export function cancelPanelPress(tui: TUI): void {
	const slot = slots.get(tui);
	if (slot) slot.press = undefined;
}

/** Ask may be installed or rebound while either of its peers is open. */
export function watchSidePanel(tui: TUI, ask: Component, listener: Listener): () => void {
	const slot = slotFor(tui);
	slot.ask = ask;
	slot.listener = listener;
	listener(slot.close);
	return () => {
		if (slot.listener !== listener) return;
		slot.listener = undefined;
		slot.ask = undefined;
	};
}

/** Claim before showing the overlay: Pi must remember the editor, not a
 * temporary peer, as the return target. The previous owner's release must
 * not reopen Ask in the middle of a switch or at a later unmount. */
export function sidePanelOpened(tui: TUI, close: Close): () => void {
	const slot = slotFor(tui);
	const previous = slot.close;
	slot.close = close;
	previous?.();
	if (slot.close === close) slot.listener?.(close);
	return () => {
		if (slot.close !== close) return;
		slot.close = undefined;
		slot.listener?.(undefined);
	};
}
