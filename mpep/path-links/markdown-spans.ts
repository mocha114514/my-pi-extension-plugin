// Resolve multiline Markdown against Pi's own grammar before the line-local path
// scanner runs. The editor projection never needs this document pass.
import { Marked, type Token } from "@earendil-works/pi-tui";

interface Span {
	start: number;
	end: number;
}

// Marked consumes duplicate definitions without emitting a token. Keep those
// source spans in this private pass only; the first definition still resolves
// every reference. A definition cannot interrupt a paragraph or list text.
const parser = new Marked({
	extensions: [{
		name: "duplicateDefinition",
		level: "block",
		tokenizer(source, tokens) {
			if (!/^ {0,3}\[/.test(source)) return;
			const previous = tokens.at(-1)?.type;
			if (previous === "paragraph" || previous === "text") return;
			const def = this.lexer.options.tokenizer?.def(source);
			if (def && Object.hasOwn(this.lexer.tokens.links, def.tag)) return def;
		},
	}],
});

// Only a prefilter: never infer an end from the next delimiter. In particular,
// a stream of incomplete link openers needs no inline parse at all.
function maySpanLines(text: string): boolean {
	const bracket = text.indexOf("[");
	if (bracket >= 0 && text.includes("](")) {
		const newline = text.indexOf("\n", bracket);
		if (newline >= 0 && newline < text.lastIndexOf(")")) return true;
	}
	const tick = text.indexOf("`");
	if (tick < 0) return false;
	const newline = text.indexOf("\n", tick);
	return newline >= 0 && newline < text.lastIndexOf("`");
}

function inlineSpans(tokens: Token[], offset: number, spans: Span[]): void {
	for (const token of tokens) {
		const { type, raw } = token;
		const end = offset + raw.length;
		if (type === "link" || type === "image") {
			// A resolved shortcut such as [src/a.ts] can depend on a later
			// definition. Leave bare URLs and single-line www repairs alone.
			if (raw.includes("\n") || (raw.endsWith("]") && /^!?\[/.test(raw))) {
				spans.push({ start: offset, end });
			}
		} else if (type === "codespan" && raw.includes("\n")) {
			// A single-line code-delimited path is still eligible for shortening.
			spans.push({ start: offset, end });
		} else if ((type === "strong" || type === "em" || type === "del") && token.tokens) {
			inlineSpans(token.tokens, offset + raw.indexOf(token.text), spans);
		}
		offset = end;
	}
}

/** Return only confirmed source intervals, in original UTF-16 columns. */
export function markdownSpans(lines: readonly string[]): Map<number, Span[]> {
	const result = new Map<number, Span[]>();
	if (lines.length < 2) return result;
	const source = lines.join("\n");
	if (!source.includes("]:") && !maySpanLines(source)) return result;

	// Mirror Pi's tab expansion. One block pass establishes paragraph boundaries
	// and resolves definitions anywhere in the message, including forward uses.
	const normalized = source.includes("\t") ? lines.map(line => line.replace(/\t/g, "   ")) : lines;
	// Marked stores the active lexer on its tokenizer. Keep that state local.
	const lexer = new parser.Lexer({ ...parser.defaults });
	lexer.blockTokens(normalized === lines ? source : normalized.join("\n"), lexer.tokens);
	const references = Object.keys(lexer.tokens.links).length > 0;
	let row = 0;

	// Blockquote and list children omit their container prefixes. Match each
	// leaf's nonblank lines in order, not individual snippets in the document:
	// identical prose elsewhere must never acquire the protected range.
	function project(raw: string, spans: Span[]): void {
		let offset = 0;
		let next = 0;
		for (const part of raw.split("\n")) {
			const base = offset;
			offset += part.length + 1;
			if (!part.trim()) continue;
			while (row < normalized.length && !normalized[row]!.includes(part)) row++;
			if (row === normalized.length) return;
			const index = row++;
			while (next < spans.length && spans[next]!.end <= base) next++;
			if (next === spans.length || spans[next]!.start >= offset - 1) continue;

			const prefix = normalized[index]!.lastIndexOf(part);
			const original = lines[index]!;
			let column = 0;
			let expanded = 0;
			function originalColumn(target: number): number {
				if (original === normalized[index]) return target;
				while (expanded < target) expanded += original[column++] === "\t" ? 3 : 1;
				return column;
			}

			const ranges: Span[] = [];
			for (let i = next; i < spans.length && spans[i]!.start < offset - 1; i++) {
				const { start, end } = spans[i]!;
				ranges.push({
					start: originalColumn(prefix + Math.max(0, start - base)),
					end: originalColumn(prefix + Math.min(part.length, end - base)),
				});
			}
			result.set(index, ranges);
		}
	}

	function visit(blocks: Token[]): void {
		for (const block of blocks) {
			if (block.type === "list") {
				for (const item of block.items) visit(item.tokens);
				continue;
			}
			if (block.type === "blockquote") {
				visit(block.tokens ?? []);
				continue;
			}
			const spans: Span[] = [];
			if (block.type === "def") {
				spans.push({ start: 0, end: block.raw.length });
			} else if (block.type === "paragraph" || block.type === "text" || block.type === "heading") {
				const text = block.text;
				if (maySpanLines(text) || (references && text.includes("["))) {
					inlineSpans(lexer.inlineTokens(text), block.raw.indexOf(text), spans);
				}
			}
			project(block.raw, spans);
		}
	}
	visit(lexer.tokens);
	return result;
}
