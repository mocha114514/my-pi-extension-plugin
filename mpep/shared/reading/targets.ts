import type { Component, TUI } from "@earendil-works/pi-tui";

/** One nonempty chat leaf, never the dock, the terminal buffer or session history.
 * Lines are read-only component output (including styles and link metadata).
 * Do not call render() on the live component or recover suppressed content. */
export interface ReadingBlock {
	readonly mode: "fullscreen" | "regular";
	/** Fresh for each F8 visit. Use as a WeakMap key for reader-only state. */
	readonly visit: object;
	readonly document: Component;
	readonly component: Component;
	/** Available body columns. In regular mode the source lines can be one
	 * column wider; the host wraps them after both providers return. */
	readonly width: number;
	readonly lines: readonly string[];
}

interface Target {
	/** Stable within this component and provider. Never use a row or list index. */
	readonly id: object | string | symbol | number;
	/** Zero-based line in the returned block, before the reader wraps it. */
	readonly row: number;
	/** Short, already visible description, not a hidden link destination. */
	readonly label: string;
	/** Recheck the exact owner, displayed occurrence and disclosure policy at dispatch. */
	current(): boolean;
}

export type ReadingTarget = Target & (
	| { kind: "fold"; toggle(): void }
	| { kind: "link"; detail: string; open(): void }
);

/** A real retained sibling, not a synthetic node. Only supply display rows
 * authorized for this visit. Opaque views require a still-valid prior paint;
 * never render an unknown card, consult history or invent a fallback label.
 * Empty rows suppress the entire member, including its turn and targets. */
export interface RetainedReadingMember {
	readonly component: Component;
	readonly lines: readonly string[];
	/** Member-local, zero-based rows before wrapping. Path discovery runs separately. */
	readonly targets?: readonly ReadingTarget[];
}

/** Only on a visible regular-mode retained header. Its own lines/targets cover
 * the header alone. List the complete consecutive gated siblings immediately
 * following it, in chat order, including zero-height and suppressed members.
 * The host replaces that interval once, derives user previews from these same
 * display rows and never re-enters the fold provider for these members. */
export interface RetainedReadingProjection {
	readonly members: readonly RetainedReadingMember[];
	/** False after a visit-local toggle, ownership or display-policy change. */
	current(): boolean;
}

export interface ReadingContribution {
	readonly retained?: RetainedReadingProjection;
	/** Only turn-fold in regular mode may substitute display rows. Never mutate
	 * the main tree. Path discovery runs on these rows, not the replaced rows. */
	readonly lines?: readonly string[];
	readonly targets?: readonly ReadingTarget[];
}

export type ReadingProvider = (block: ReadingBlock) => ReadingContribution | undefined;
export type ReadingSource = "turn-fold" | "path-links";

// Pi evaluates extension modules separately. Scope providers to the same stable
// widget TUI reference as the interaction router, not to a replaceable renderer.
const key = Symbol.for("mpep.reading.providers.v1");
type Registry = WeakMap<TUI, Map<ReadingSource, ReadingProvider>>;
const shared = globalThis as typeof globalThis & { [key]?: Registry };
const providers = shared[key] ??= new WeakMap();

export function registerReadingProvider(tui: TUI, source: ReadingSource, provider: ReadingProvider): () => void {
	let entries = providers.get(tui);
	if (!entries) {
		entries = new Map();
		providers.set(tui, entries);
	}
	// A late release must not unregister a replacement, even for the same callback.
	const mounted: ReadingProvider = block => provider(block);
	entries.set(source, mounted);
	return () => {
		if (entries.get(source) === mounted) entries.delete(source);
	};
}

export function readingProvider(tui: TUI, source: ReadingSource): ReadingProvider | undefined {
	return providers.get(tui)?.get(source);
}
