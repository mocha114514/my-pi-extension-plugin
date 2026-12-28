import { stripTerminalSequences, truncateToWidth, type Component, type Container } from "@earendil-works/pi-tui";
import type { ReadingBlock, ReadingTarget } from "../../shared/reading/targets.ts";

interface Layout {
	children: readonly Component[];
	entries: readonly (
		| { kind: "lines"; lines: readonly string[] }
		| { kind: "nested"; childLines: Layout }
	)[];
	height: number;
}

export function layoutOf(component: Component): Layout | undefined {
	return Reflect.get(component, "childLines");
}

interface Location {
	parent: Container;
	lines: readonly string[];
	current(): boolean;
}

// The host visits only nonempty leaves. An assistant owning a later part of a
// closed process, or a gated sibling, can be mounted with exactly zero rows.
// Index those too, but never treat the index as a component's identity.
const locations = new WeakMap<Layout, Map<Component, Location | undefined>>();

export function locate(document: Component, component: Component): Location | undefined {
	const root = layoutOf(document);
	if (!root) return;
	let index = locations.get(root);
	if (!index) {
		const found = new Map<Component, Location | undefined>();
		function visit(parent: Container, tree: Layout, attached: () => boolean): void {
			for (const [slot, child] of tree.children.entries()) {
				const entry = tree.entries[slot];
				const current = () => attached() && parent.children[slot] === child && layoutOf(parent) === tree;
				if (entry.kind === "nested") visit(child as Container, entry.childLines, current);
				else if (found.has(child)) found.set(child, undefined);
				else found.set(child, {
					parent,
					// Pi may replace an equal array inside an unchanged layout.
					get lines() {
						const live = tree.entries[slot];
						return live.kind === "lines" ? live.lines : [];
					},
					current,
				});
			}
		}
		visit(document as Container, root, () => true);
		locations.set(root, found);
		index = found;
	}
	const result = index.get(component);
	return result?.current() ? result : undefined;
}

export function sameLines(a: readonly string[], b: readonly string[]): boolean {
	return a === b || a.length === b.length && a.every((line, i) => line === b[i]);
}

// Keep only the visible prefix before concealment. Skip RGB/index payloads:
// a color with value 8 is not a request to conceal subsequent text.
export function labelOf(line: string): string {
	for (const match of line.matchAll(/\x1b\[([\d;:]*)m/g)) {
		const codes = match[1].split(";");
		for (let i = 0; i < codes.length; i++) {
			const code = Number(codes[i]);
			if (code === 8) return truncateToWidth(stripTerminalSequences(line.slice(0, match.index)).trim(), 64, "");
			if (code !== 38 && code !== 48 && code !== 58) continue;
			if (codes[i + 1] === "2") i += 4;
			else if (codes[i + 1] === "5") i += 2;
		}
	}
	return truncateToWidth(stripTerminalSequences(line).trim(), 64, "");
}

export class Visit {
	readonly choices = new WeakMap<object, boolean>();
	revision = 0;
}

/** A retained projection shares one set of guards across its header and all
 * members. Any private toggle invalidates the entire old projection at once. */
export class Frame {
	withinRegion: (component: Component) => boolean = () => true;
	private readonly checks: (() => boolean)[] = [];
	readonly current: () => boolean;

	constructor(readonly block: ReadingBlock, private readonly visit: Visit, mounted: () => boolean) {
		const revision = visit.revision;
		this.current = () => visit.revision === revision && mounted() && this.checks.every(check => check());
	}

	get regular(): boolean { return this.block.mode === "regular"; }
	get width(): number { return this.block.width; }

	guard(check: () => boolean): void {
		this.checks.push(check);
	}

	observe<T>(read: () => T): T {
		const value = read();
		this.guard(() => read() === value);
		return value;
	}

	place(component: Component): Location | undefined {
		const place = locate(this.block.document, component);
		if (!place) return;
		const render = component.render;
		if (!this.withinRegion(component)) return;
		this.guard(() => place.current() && component.render === render && this.withinRegion(component));
		return place;
	}

	open(id: object, original: boolean): boolean {
		return this.regular ? this.visit.choices.get(id) ?? original : original;
	}

	toggle(id: object, expanded: boolean, action: () => void): void {
		if (!this.current()) return;
		this.visit.revision++;
		if (this.regular) this.visit.choices.set(id, !expanded);
		else action();
	}
}

/** Compose rows and attach each disclosure to its first visible painted cell,
 * not to the preceding spacer, the tool name in the model or an OSC target. */
export class Output {
	readonly lines: string[] = [];
	readonly targets: ReadingTarget[] = [];

	constructor(readonly frame: Frame) {}

	append(lines: readonly string[]): void {
		for (const line of lines) this.lines.push(line);
	}

	disclosure(lines: readonly string[], id: object, open: boolean, action: () => void): void {
		for (const [offset, line] of lines.entries()) {
			const label = labelOf(line);
			if (!label) continue;
			this.targets.push({
				kind: "fold", id, label, row: this.lines.length + offset,
				current: this.frame.current,
				toggle: () => this.frame.toggle(id, open, action),
			});
			break;
		}
		this.append(lines);
	}
}
