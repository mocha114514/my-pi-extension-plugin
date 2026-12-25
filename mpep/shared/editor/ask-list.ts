import type { TUI } from "@earendil-works/pi-tui";

type CloseList = () => void;
type ListListener = (close: CloseList | undefined) => void;

interface Slot {
	close?: CloseList;
	listener?: ListListener;
}

// Pi may evaluate shared imports separately for each extension. Key the pair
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

/** Ask may be installed or rebound while List is already open. */
export function watchList(tui: TUI, listener: ListListener): () => void {
	const slot = slotFor(tui);
	slot.listener = listener;
	listener(slot.close);
	return () => {
		if (slot.listener === listener) slot.listener = undefined;
	};
}

/** Publish only a mounted List. Its close callback lets an explicit Ask action switch back. */
export function listOpened(tui: TUI, close: CloseList): () => void {
	const slot = slotFor(tui);
	slot.close = close;
	slot.listener?.(close);
	return () => {
		if (slot.close !== close) return;
		slot.close = undefined;
		slot.listener?.(undefined);
	};
}
