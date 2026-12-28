import { Container, replaceControlCharacters, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import {
	readingProvider,
	type ReadingBlock,
	type ReadingProvider,
	type ReadingTarget,
	type RetainedReadingProjection,
} from "../shared/reading/targets.ts";
import { readRenderedChildLayout, type RenderedLeaf } from "../shared/rendered-child-layout.ts";
import { projectedPrompt, visible } from "./preview-content.ts";
import { isUserTurn } from "./turn-index.ts";

interface ChildLines {
	width: number;
	height: number;
	children: readonly Component[];
	entries: readonly (
		| { kind: "nested"; childLines: ChildLines }
		| { kind: "lines"; lines: readonly string[] }
	)[];
}

function cache(component: Component): ChildLines | undefined {
	return Reflect.get(component, "childLines");
}

function nested(parent: Container, index: number): Container | undefined {
	const child = parent.children[index];
	const layout = cache(parent);
	const entry = layout?.entries[index];
	if (child instanceof Container && layout?.children[index] === child && entry?.kind === "nested" &&
		entry.childLines === cache(child)) return child;
}

/** Pi 1.12 mounts [header, resources, chat] as its first document. Neither
 * the resources nor the editor, widgets and pending queue belong to F8. */
export function regularDocument(tui: TUI): Container | undefined {
	const renderer = tui.valueOf();
	if (tui.mode !== "regular" || !(renderer instanceof Container)) return;
	const document = nested(renderer, 0);
	if (document && cache(document)?.width === tui.terminal.columns) return document;
}

function chatOf(document: Container): Container | undefined {
	// A compact host may omit resources or mount its chat directly. Accept a
	// flat document only with an actual user component, never a text heuristic.
	if (document.children.some(isUserTurn)) return document;
	const slot = document.children.length - 1;
	if (slot === 1 || slot === 2) return nested(document, slot);
}

/** On the first paint the widget runs after the document, but before the
 * outer TUI commits its child cache. Hints only need evidence of one turn. */
export function hasRegularTurn(tui: TUI): boolean {
	const document = tui.children[0];
	const chat = document instanceof Container && chatOf(document);
	const layout = chat && cache(chat);
	function containsTurn(tree: ChildLines): boolean {
		return tree.entries.some((entry, index) => entry.kind === "nested" ? containsTurn(entry.childLines) :
			entry.lines.length > 0 && isUserTurn(tree.children[index]));
	}
	return !!layout && layout.width === tui.terminal.columns && containsTurn(layout);
}

interface RetainedScope {
	readonly header: Component;
	current(): boolean;
}

/** Coordinates here always refer to the displayed reader, not the native chat.
 * Only ordinary prompts can use the original paint path for their preview. */
export interface ReadingLeaf extends RenderedLeaf {
	readonly source?: RenderedLeaf;
	readonly retained?: RetainedScope;
	readonly prompt?: string;
}

export interface LocatedTarget {
	readonly retained?: RetainedScope;
	/** A private link depends on both its path occurrence and its source disclosure. */
	readonly foldGuard?: Pick<ReadingTarget, "current">;
	readonly component: Component;
	readonly provider: ReadingProvider;
	readonly target: ReadingTarget;
	readonly row: number;
}

export interface ReadingContent {
	readonly chat: Container;
	readonly leaves: readonly ReadingLeaf[];
	readonly rows: readonly string[];
	readonly byComponent: ReadonlyMap<Component, ReadingLeaf>;
	readonly hasRetainedToggle: boolean;
	readonly targets: readonly LocatedTarget[];
	current(): boolean;
}

function collectLines(layout: ChildLines, output: (readonly string[])[]): void {
	for (const entry of layout.entries) {
		if (entry.kind === "nested") collectLines(entry.childLines, output);
		else if (entry.lines.length) output.push(entry.lines);
	}
}

/** The provider owns disclosure, not the position of the interval. Verify that
 * the header and every supplied member are still those exact chat siblings.
 * Gated children have their own render method, even at zero height. */
function retainedScope(
	chat: Container,
	layout: ChildLines,
	header: Component,
	projection: RetainedReadingProjection,
): RetainedScope {
	const start = layout.children.indexOf(header);
	return {
		header,
		current() {
			if (start < 0 || chat.children[start] !== header || !projection.current()) return false;
			return projection.members.every(({ component }, index) => {
				const slot = start + 1 + index;
				return layout.entries[slot]?.kind === "lines" && layout.children[slot] === component &&
					chat.children[slot] === component;
			});
		},
	};
}

/** One cache per visit. Native output is never re-rendered to obtain offsets.
 * Fullscreen keeps Pi's document coordinates. Regular uses its own wrapped
 * rows and can accept a private fold projection without touching the chat. */
export class ReadingContentSource {
	private readonly visit = {};
	private previous?: ReadingContent;
	private readonly wrapped = new WeakMap<readonly string[], {
		width: number;
		rows: string[];
		offsets: number[];
	}>();

	constructor(private readonly tui: TUI) {}

	invalidate(): void {
		this.previous = undefined;
	}

	// Pi reuses unchanged block arrays across streaming frames. New text in
	// the last reply must not rewrap every preceding message on each delta.
	private wrap(lines: readonly string[], width: number) {
		const cached = this.wrapped.get(lines);
		if (cached?.width === width) return cached;
		const rows: string[] = [];
		const offsets: number[] = [];
		for (const line of lines) {
			offsets.push(rows.length);
			// Remove concealment before stripping controls. No OSC links,
			// graphics, shell zones or selection payloads in the new panel.
			const text = replaceControlCharacters(visible(line));
			if (text) rows.push(...wrapTextWithAnsi(text, width));
			else rows.push("");
		}
		const result = { rows, offsets, width };
		this.wrapped.set(lines, result);
		return result;
	}

	read(document: Component, width: number): ReadingContent | undefined {
		if (!(document instanceof Container) || width < 1) return;
		const root = cache(document);
		const mode = this.tui.mode;
		const regular = mode === "regular";
		if (!root || root.width !== (regular ? this.tui.terminal.columns : width)) return;
		const chat = chatOf(document);
		const layout = chat && cache(chat);
		if (!chat || !layout) return;
		const fold = readingProvider(this.tui, "turn-fold");
		const links = readingProvider(this.tui, "path-links");
		const scopes: RetainedScope[] = [];
		const foldFrames: Pick<ReadingTarget, "current">[] = [];
		const current = (): boolean => this.previous?.current === current && this.tui.mode === mode && cache(document) === root &&
			scopes.every(scope => scope.current()) && foldFrames.every(frame => frame.current()) &&
			chatOf(document) === chat && cache(chat) === layout &&
			readingProvider(this.tui, "turn-fold") === fold && readingProvider(this.tui, "path-links") === links &&
			(!regular || regularDocument(this.tui) === document && width === this.tui.terminal.columns - 1);
		if (this.previous?.chat === chat && this.previous.current()) return this.previous;
		const native = readRenderedChildLayout(chat, root.width, layout.height);
		if (!native) return;
		const blocks: (readonly string[])[] = [];
		collectLines(layout, blocks);
		const leaves: ReadingLeaf[] = [];
		const byComponent = new Map<Component, ReadingLeaf>();
		const targets: LocatedTarget[] = [];
		const rows: string[] = [];
		const controlled = new Set<Component>();
		const base = { mode, document, visit: this.visit, width };

		// One append path for both native and retained rows. The rail, paths and
		// body must all see the same post-fold visibility and wrapping offsets.
		const append = (
			block: ReadingBlock,
			items: readonly ReadingTarget[] | undefined,
			source: RenderedLeaf | undefined,
			retained?: RetainedScope,
			foldGuard?: Pick<ReadingTarget, "current">,
		) => {
			const { component, lines } = block;
			if (!lines.length) return;
			const wrapped = regular ? this.wrap(lines, width) : undefined;
			const start = source && !regular ? root.height - layout.height + source.row : rows.length;
			if (wrapped) for (const row of wrapped.rows) rows.push(row);
			const leaf: ReadingLeaf = {
				component, row: start, height: wrapped?.rows.length ?? lines.length, source, retained,
				prompt: retained && isUserTurn(component) ? projectedPrompt(component, lines) : undefined,
			};
			leaves.push(leaf);
			byComponent.set(component, leaf);

			function add(provider: ReadingProvider | undefined, actions?: readonly ReadingTarget[]) {
				if (!provider || !actions) return;
				for (const target of actions) {
					if (!Number.isInteger(target.row) || target.row < 0 || target.row >= lines.length) continue;
					const row = start + (wrapped ? wrapped.offsets[target.row] : target.row);
					targets.push({ component, provider, target, row, retained, foldGuard });
				}
			}
			add(fold, items);
			add(links, links?.(block)?.targets);
		};

		for (const [index, leaf] of native.entries()) {
			const { component } = leaf;
			if (controlled.has(component)) continue;
			const block = { ...base, component, lines: blocks[index] };
			const projection = fold?.(block);
			const lines = regular ? projection?.lines ?? block.lines : block.lines;
			const region = regular && projection?.retained;
			if (!region) {
				// All disclosures in one turn-fold output share Frame.current.
				// A collapsed native process can keep the exact same ChildLines
				// while a private thought or tool result is replaced. Check once
				// per block, not once per nested disclosure or link.
				const guard = regular ? projection?.targets?.find(item => item.kind === "fold") : undefined;
				if (guard) foldFrames.push(guard);
				append(lines === block.lines ? block : { ...block, lines }, projection?.targets, leaf, undefined, guard);
				continue;
			}
			const scope = retainedScope(chat, layout, component, region);
			if (!lines.length || !scope.current()) return;
			scopes.push(scope);
			append({ ...block, lines }, projection?.targets, leaf);
			// The native traversal omitted zero-height siblings. Insert the
			// entire validated interval here and skip any nonempty originals.
			for (const member of region.members) {
				if (controlled.has(member.component) || byComponent.has(member.component)) return;
				controlled.add(member.component);
				append({ ...base, component: member.component, lines: member.lines }, member.targets, undefined, scope);
			}
		}
		if (!scopes.every(scope => scope.current())) return;
		targets.sort((a, b) => a.row - b.row);
		const hasRetainedToggle = scopes.some(scope => targets.some(item =>
			item.component === scope.header && item.target.kind === "fold" && item.target.current(),
		));
		return this.previous = { chat, leaves, byComponent, hasRetainedToggle, targets, rows, current };
	}
}
