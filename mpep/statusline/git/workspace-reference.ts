/** Build a reference from the loaded logical lines, never highlighted terminal cells. */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { GitTextDiff } from "../../shared/git/file-diff.ts";

const MAX_ROWS = 21;
const MAX_LINE = 320;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Pi expands any matching paste ID, even inside code or a quoted filename.
// JSON escapes keep the original recoverable without synthesizing editor tokens.
function quoted(value: string): string {
	return JSON.stringify(value)
		.replace(/\[paste #/g, "\\u005bpaste #")
		.replace(/[\x7f-\x9f\u2028\u2029]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Only a clipped, clicked line needs a cell-to-source conversion. Match displayCodeLine's tab stops. */
function offsetAt(line: string, column: number): number {
	let cells = 0;
	for (const { index, segment } of graphemes.segment(line)) {
		if (segment === "\t") cells += 4 - cells % 4;
		else if (segment === "\r") cells += 2;
		else if (/^[\x00-\x1f\x7f-\x9f]$/.test(segment)) cells += 4;
		else cells += visibleWidth(segment);
		if (cells > column) return index;
	}
	return line.length;
}

function excerpt(line: string, column: number): string {
	let size = MAX_LINE;
	let center: number | undefined;
	// Bound the source slice before encoding, then bound the escaped representation too.
	for (;;) {
		if (line.length > size && column) center ??= offsetAt(line, column);
		let start = Math.max(0, Math.min((center ?? 0) - Math.floor(size / 2), line.length - size));
		let end = Math.min(line.length, start + size);
		if (start && /[\udc00-\udfff]/.test(line[start])) start++;
		if (end < line.length && /[\udc00-\udfff]/.test(line[end])) end--;
		const part = line.slice(start, end);
		// A leading quote always denotes a JSON string, including in the original code.
		const text = /^"|[\x00-\x1f\x7f-\x9f\u2028\u2029]|\[paste #/.test(part) ? quoted(part) : part;
		if (text.length <= MAX_LINE) return (start ? "… " : "") + text + (end < line.length ? " …" : "");
		size = Math.floor(size / 2);
	}
}

/** Unified diff ranges use the preceding line as the anchor for an empty side. */
function range(before: number, after: number): string {
	const count = after - before - 1;
	return `${count ? before + 1 : before},${count}`;
}

export function workspaceReference(path: string, diff: GitTextDiff, index: number, column: number): string | undefined {
	const { rows, oldLines, newLines } = diff;
	if (!rows[index] || rows[index].kind === "context") return;
	let start = index;
	let end = index + 1;
	while (start > 0 && rows[start - 1].kind !== "context") start--;
	while (end < rows.length && rows[end].kind !== "context") end++;

	// The header describes the entire block. Per-row numbers still locate the
	// visible excerpt when one side of a large replacement is omitted entirely.
	const oldRange = range(rows[start - 1]?.oldLine ?? 0, rows[end]?.oldLine ?? oldLines.length + 1);
	const newRange = range(rows[start - 1]?.newLine ?? 0, rows[end]?.newLine ?? newLines.length + 1);
	const first = Math.max(start, Math.min(index - Math.floor(MAX_ROWS / 2), end - MAX_ROWS));
	const last = Math.min(end, first + MAX_ROWS);
	const result = [`diff ${quoted(path)}`, `@@ -${oldRange} +${newRange} @@`];
	if (first > start) result.push(`… × ${first - start} …`);
	for (let i = first; i < last; i++) {
		const row = rows[i];
		const removed = row.kind === "removed";
		const number = removed ? row.oldLine : row.newLine;
		if (!number) return;
		const line = (removed ? oldLines : newLines)[number - 1];
		if (line === undefined) return;
		result.push(`${removed ? "-" : "+"}${number} | ${excerpt(line, i === index ? column : 0)}`);
	}
	if (last < end) result.push(`… × ${end - last} …`);
	return result.join("\n");
}
