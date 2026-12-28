/** Terminal-safe path rendering shared by the Git browser and code preview. */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { GitCommit } from "../../shared/git/history.ts";

/** Keep unusual Git names readable without allowing embedded terminal commands. */
export function displayPath(path: string): string {
	return path.replace(/[\u0000-\u001f\u007f-\u009f]/g, char => {
		if (char === "\n") return "\\n";
		if (char === "\r") return "\\r";
		if (char === "\t") return "\\t";
		return `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
	});
}

/** Keep the regular header intact. For single-line matches, give the subject priority. */
export function commitLabel(commit: GitCommit, width = Infinity): string {
	const subject = displayPath(commit.subject);
	const hash = commit.hash.slice(0, 8);
	if (width < 18) return subject || hash;
	if (width < 36) return `${hash} · ${subject}`;
	return `${hash} · ${commit.date} · ${subject}`;
}

const pathSegments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Wrap without truncating paths or splitting a visible Unicode grapheme. */
export function wrapPath(path: string, width: number): string[] {
	width = Math.max(1, Math.floor(width));
	const rows: string[] = [];
	let line = "";
	let columns = 0;
	const append = (part: string) => {
		const size = visibleWidth(part);
		if (columns + size > width && line) {
			rows.push(line);
			line = "";
			columns = 0;
		}
		line += part;
		columns += size;
	};
	for (const { segment } of pathSegments.segment(displayPath(path))) {
		if (visibleWidth(segment) <= width) append(segment);
		else {
			// Keep a wide grapheme readable even in a one-column viewport.
			const escaped = Array.from(segment, char => `\\u{${char.codePointAt(0)!.toString(16)}}`).join("");
			for (const char of escaped) append(char);
		}
	}
	if (line || rows.length === 0) rows.push(line);
	return rows;
}

/** Keep the existing range and pan offset visible. On narrow screens drop
 * whole actions rather than displaying a partial key or a dangling separator. */
export function previewHint(width: number, hint: string, position: string, compact?: string): string {
	const room = width - 4 - visibleWidth(position);
	const actions = compact && visibleWidth(hint) > room ? compact : hint;
	let label = "";
	for (const action of actions.split(" · ")) {
		const next = label ? `${label} · ${action}` : action;
		if (visibleWidth(next) <= room) label = next;
	}
	if (!label) return ` ${position.replace(/^ (?:· )?/, "")} `;
	return ` ${label}${position} `;
}
