import { type Component, Container } from "@earendil-works/pi-tui";

// Pi 1.11 does not export getRenderedChildLines from pi-tui's entry point.
// Keep the private cache boundary here; never call render() or joinLines().
interface ChildLines {
	readonly width: number;
	readonly height: number;
	readonly children: readonly Component[];
	readonly entries: readonly (
		| { kind: "lines"; lines: readonly string[] }
		| { kind: "nested"; childLines: ChildLines }
	)[];
}

export interface RenderedLeaf {
	readonly component: Component;
	readonly row: number;
	readonly height: number;
}

function isPlainContainer(component: Component): component is Container {
	return component instanceof Container && component.render === Container.prototype.render;
}

/** Flatten only vertical containers. A custom renderer owns all offsets inside its output. */
export function readRenderedChildLayout(
	root: Component,
	width: number,
	height: number,
): readonly RenderedLeaf[] | undefined {
	if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height < 0) return undefined;
	if (!isPlainContainer(root)) return height ? [{ component: root, row: 0, height }] : [];

	const leaves: RenderedLeaf[] = [];
	function visit(container: Container, layout: ChildLines, start: number): boolean {
		if (
			!layout || layout.width !== width || !Number.isSafeInteger(layout.height) || layout.height < 0 ||
			!Array.isArray(layout.children) || !Array.isArray(layout.entries) ||
			layout.children.length !== container.children.length || layout.entries.length !== layout.children.length
		) return false;

		let row = start;
		for (let index = 0; index < layout.children.length; index++) {
			const child = layout.children[index];
			const entry = layout.entries[index];
			if (!child || child !== container.children[index] || !entry) return false;
			if (entry.kind === "nested") {
				// The parent's snapshot and the child's last paint must still agree.
				if (!isPlainContainer(child) || entry.childLines !== Reflect.get(child, "childLines")) return false;
				if (!visit(child, entry.childLines, row)) return false;
				row += entry.childLines.height;
			} else if (entry.kind === "lines" && Array.isArray(entry.lines)) {
				const size = entry.lines.length;
				if (size > 0) leaves.push({ component: child, row, height: size });
				row += size;
			} else {
				return false;
			}
		}
		return row - start === layout.height;
	}

	const layout = Reflect.get(root, "childLines") as ChildLines | undefined;
	// Discard the entire index on a mismatch, including any already visited siblings.
	return layout?.height === height && visit(root, layout, 0) ? leaves : undefined;
}

// Pi loads extensions with separate module caches. Share one validated traversal
// per painted transcript, without keeping old frames alive or caching dock hits.
const TRANSCRIPTS = Symbol.for("mpep.rendered-transcripts.v1");
interface TranscriptLayout {
	document: Component;
	width: number;
	childLines: unknown;
	leaves: readonly RenderedLeaf[];
}
const shared = globalThis as typeof globalThis & {
	[TRANSCRIPTS]?: WeakMap<readonly string[], TranscriptLayout>;
};
const transcripts = shared[TRANSCRIPTS] ??= new WeakMap<readonly string[], TranscriptLayout>();

export function readTranscriptLayout(
	document: Component,
	width: number,
	lines: readonly string[],
): readonly RenderedLeaf[] | undefined {
	const childLines = Reflect.get(document, "childLines");
	const cached = transcripts.get(lines);
	if (cached?.document === document && cached.width === width && cached.childLines === childLines) return cached.leaves;
	const leaves = readRenderedChildLayout(document, width, lines.length);
	if (leaves) transcripts.set(lines, { document, width, childLines, leaves });
	return leaves;
}
