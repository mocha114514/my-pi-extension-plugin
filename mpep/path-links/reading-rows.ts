// Only the rows supplied by the reader are evidence. In particular, never
// decode a selection payload or look up a Markdown source to fill a gap.
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { parseWrapGeometry } from "../shared/selection/markers.ts";
import { copyTarget, findCollapsibleTokens, normalizeWebUrl, printedTargetLength } from "./paths.ts";

export interface Occurrence {
	row: number;
	label: string;
	/** A local spelling only for a recognized, unlinked file. Otherwise an actual URL. */
	value: string;
	kind: "link" | "url" | "file";
	params?: string;
}

interface Run extends Occurrence {
	start: number;
	end: number;
	lastRow: number;
}

// Consume whole OSCs, including non-link metadata, before looking at SGR.
// A concealed span is a boundary, not permission to join its two neighbours.
const CONTROL = /\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b\[([\d;:]*)m/g;

function concealment(hidden: boolean, sgr: string): boolean {
	const codes = sgr.split(";");
	for (let i = 0; i < codes.length; i++) {
		const code = Number(codes[i]);
		if (code === 38 || code === 48 || code === 58) {
			// RGB components and palette indices are not style changes.
			if (codes[i + 1] === "2") i += 4;
			else if (codes[i + 1] === "5") i += 2;
		} else if (code === 8) hidden = true;
		else if (code === 0 || code === 28) hidden = false;
	}
	return hidden;
}

function project(line: string, row: number, offset: number, runs: Run[]): string {
	let plain = "";
	let hidden = false;
	let active: Run | undefined;
	let cursor = 0;
	function append(raw: string) {
		if (!raw) return;
		const text = stripTerminalSequences(raw);
		if (!text) return;
		if (hidden) plain += "\0";
		else if (active) {
			active.label += text;
			// Mask even unsupported links. Their labels are never fallback URLs.
			plain += "\0";
		} else plain += text;
	}
	for (const match of line.matchAll(CONTROL)) {
		append(line.slice(cursor, match.index));
		cursor = match.index + match[0].length;
		if (match[2] !== undefined) {
			hidden = concealment(hidden, match[2]);
			continue;
		}
		const link = /^8;([^;]*);(.*)$/.exec(match[1]!);
		if (!link) continue;
		const [, params, value] = link;
		const at = offset + plain.length;
		if (!value && active && active.label.trim() && visibleWidth(active.label)) {
			active.end = at;
			runs.push(active);
		}
		active = value ? { kind: "link", row, lastRow: row, start: at, end: at, value, label: "", params } : undefined;
	}
	append(line.slice(cursor));
	return plain;
}

export function readOccurrences(lines: readonly string[]): Occurrence[] {
	const fragments: Run[] = [];
	const offsets: number[] = [];
	let text = "";
	for (const [row, line] of lines.entries()) {
		offsets.push(text.length);
		text += project(line, row, text.length, fragments) + "\n";
	}

	// A repeated destination is not a wrap. Only an explicit run ID can
	// join fragments, and only across adjacent, otherwise empty margins.
	const links: Run[] = [];
	for (const part of fragments) {
		const previous = links.at(-1);
		if (previous && part.params?.startsWith("id=mpep-") && previous.params === part.params &&
			previous.value === part.value && previous.lastRow + 1 === part.row &&
			!text.slice(previous.end, part.start).trim()) {
			previous.label += part.label;
			previous.lastRow = part.row;
			previous.end = part.end;
		} else links.push(part);
	}

	// Pi may print the address after the label (showLinkUrls). Protect the
	// exact printed copy, not another occurrence of the same URL elsewhere.
	for (const link of links) {
		const display = copyTarget(link.params ?? "", link.value)?.display;
		if (!display) continue;
		const tail = text.slice(link.end);
		link.end += printedTargetLength(tail, display) ||
			(display !== link.value ? printedTargetLength(tail, link.value) : 0);
	}
	const result: Occurrence[] = [];
	let next = 0;
	let protectedEnd = 0;
	for (const [row, offset] of offsets.entries()) {
		const line = text.slice(offset, offsets[row + 1] ?? text.length).trimEnd();
		function emitBefore(at: number) {
			while (links[next] && links[next]!.start < at) {
				const link = links[next++]!;
				result.push(link);
				protectedEnd = link.end;
			}
		}
		// A code/math frame is not prose. Keep its actual links, but never
		// promote plain examples or inspect embedded clipboard source data.
		if (/[\\/]|mailto:|www\./i.test(line) && !parseWrapGeometry(lines[row]!).frame) {
			for (const token of findCollapsibleTokens(line)) {
				emitBefore(offset + token.end);
				if (offset + token.start < protectedEnd) continue;
				result.push({
					kind: token.kind, row, label: token.text,
					value: token.kind === "url" ? normalizeWebUrl(token.text) : token.text,
				});
			}
		}
		emitBefore(offset + line.length);
	}
	return result;
}
