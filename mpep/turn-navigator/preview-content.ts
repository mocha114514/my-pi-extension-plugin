import { SkillInvocationMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { TurnAnchor } from "./turn-index.ts";

export interface PreviewContent {
	readonly text: string;
	current(): boolean;
}

// Pi 1.11 replaces the leaf's output when its display changes, but reuses it
// when an unrelated assistant streams. Resolve the path once on hover, then
// check just that path against the live tree and the latest paint, not the
// previous screen (which is still current during overlay composition).
interface ChildLines {
	joined?: readonly string[];
	children: readonly Component[];
	entries: readonly (
		| { kind: "lines"; lines: readonly string[] }
		| { kind: "nested"; childLines: ChildLines }
	)[];
	anchorAt(row: number): { component: Component; path: number[] } | undefined;
}

function paintedRows(root: Component, path: readonly number[], owner: Component) {
	let layout = Reflect.get(root, "childLines") as ChildLines | undefined;
	let parent = root;
	for (const index of path) {
		if (!layout || !(parent instanceof Container)) return;
		const child = parent.children[index];
		const entry = layout.entries[index];
		if (!child || child !== layout.children[index] || !entry) return;
		if (entry.kind === "lines") return child === owner ? entry.lines : undefined;
		parent = child;
		layout = entry.childLines;
	}
}

// Stripping SGR 8 would *reveal* concealed text. Process conceal/reset
// before dropping the remaining styles, ignoring numbers inside RGB colors.
export function visible(line: string): string {
	let plain = "";
	let start = 0;
	let hidden = false;
	for (const match of line.matchAll(/\x1b\[([\d;:]*)m/g)) {
		if (!hidden) plain += line.slice(start, match.index);
		start = match.index + match[0].length;
		const codes = match[1].split(";");
		for (let i = 0; i < codes.length; i++) {
			const code = Number(codes[i]);
			if (code === 38 || code === 48 || code === 58) {
				if (codes[i + 1] === "2") i += 4;
				else if (codes[i + 1] === "5") i += 2;
			} else if (code === 8) hidden = true;
			else if (code === 0 || code === 28) hidden = false;
		}
	}
	// Remove OSC 8 destinations, selection metadata and graphics commands.
	return stripTerminalSequences(plain + (hidden ? "" : line.slice(start))).trimEnd();
}

function userText(rows: readonly string[], markdown: Markdown, bubble: boolean): string {
	const margin = " ".repeat(Reflect.get(markdown, "paddingX"));
	const vertical = bubble ? 1 : Reflect.get(markdown, "paddingY") as number;
	// The weak token cache can disappear. Its transformed source is NOT a
	// display string (it can contain hidden URLs). Only use it to distinguish
	// soft wraps from hard breaks in plain prose matching the painted rows.
	const hint: unknown = Reflect.get(markdown, "cachedTokens")?.deref?.()?.source;
	let offset = 0;
	let text = "";
	for (let i = vertical; i < rows.length - vertical; i++) {
		const line = visible(rows[i]);
		// Pi skips the usual Markdown margins on rows containing graphics.
		const body = bubble ? line.replace(/^ *│ /, "").replace(/ *│$/, "") :
			line.startsWith(margin) ? line.slice(margin.length) : line;
		let separator = i === vertical ? "" : "\n";
		if (typeof hint === "string" && offset >= 0 && body) {
			const start = offset;
			while (hint[offset] === " " || hint[offset] === "\r" || hint[offset] === "\n") offset++;
			if (hint.startsWith(body, offset)) {
				const gap = hint.slice(start, offset);
				if (!/[\r\n]/.test(gap)) separator = " ".repeat(gap.length);
				offset += body.length;
			} else {
				offset = -1;
			}
		}
		text += separator + body;
	}
	return text;
}

function skillHeader(rows: readonly string[], expanded: boolean): string | undefined {
	// Pi puts a blank row between the expanded header and the skill body.
	// A long skill identifier can span multiple rows even when collapsed.
	const label = visible(rows[1] ?? "").trimStart();
	if (label !== "[skill]" && !label.startsWith("[skill] ")) return;
	let name = label.slice("[skill]".length).trimStart();
	for (let i = 2; i < rows.length - 1; i++) {
		const rest = visible(rows[i]).trimStart();
		if (!rest) break;
		name += rest;
	}
	if (!expanded) name = name.replace(/ *\([^()]*to *expand\)$/, "");
	return name ? `[skill] ${name}` : label;
}

/** A reader-only expansion has no corresponding row in Pi's main chat.
 * Use only its authorized display paint, never the live Markdown cache or
 * original message. An invocation can contribute its header, not its body. */
export function projectedPrompt(component: Component, lines: readonly string[]): string | undefined {
	if (component instanceof SkillInvocationMessageComponent) return skillHeader(lines, false);
	if (!(component instanceof UserMessageComponent)) return;
	const text = lines.map(visible).join("\n").trim();
	return text || undefined;
}

/** Regular nests the chat in the main screen's ChildLines without joining it.
 * The caller validates membership in the active frame rather than measuring it. */
export function previewContent(
	document: Component,
	anchor: TurnAnchor,
	mounted: () => boolean,
): PreviewContent | undefined {
	const { component } = anchor;
	const layout = Reflect.get(document, "childLines") as ChildLines | undefined;
	if (!layout || !mounted()) return;
	const place = layout.anchorAt?.(anchor.row);
	if (!place || place.component !== component) return;
	const rows = paintedRows(document, place.path, component);
	if (!rows || rows.length !== anchor.height) return;
	const attached = () => mounted() && paintedRows(document, place.path, component) === rows;

	if (component instanceof SkillInvocationMessageComponent) {
		const current = () => attached() && Reflect.get(component, "cache")?.lines === rows;
		const text = skillHeader(rows, Reflect.get(component, "expanded"));
		return text && current() ? { text, current } : undefined;
	}
	if (!(component instanceof UserMessageComponent)) return;
	const child = component.children[0];
	if (!child) return;
	const native = child instanceof Markdown;
	const markdown = native ? child : Reflect.get(child, "children")?.[0];
	if (!(markdown instanceof Markdown)) return;
	const output = Reflect.get(markdown, "cachedLines");
	if (!Array.isArray(output) || !output.length) return;
	// The Markdown child may have been measured separately since the last
	// paint. Its cache must also be the one that the parent actually used.
	const current = () => {
		if (!attached() || component.children[0] !== child) return false;
		if (Reflect.get(component, "zoneLines")?.lines !== rows || Reflect.get(markdown, "cachedLines") !== output) return false;
		if (native) return Reflect.get(component, "childLines")?.entries[0]?.lines === output;
		return Reflect.get(child, "frame")?.parts[0] === output;
	};
	if (!current()) return;
	const text = userText(rows, markdown, !native);
	return text.trim() ? { text, current } : undefined;
}
