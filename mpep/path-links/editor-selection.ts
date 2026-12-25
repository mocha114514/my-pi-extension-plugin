// Pi uses the ordered bounds for both selection painting and native copy.
// Leave its raw anchor/focus alone: clicks, drag reversal and word selection
// still depend on the exact cell where the user pressed the mouse.
import { TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { wrapMethod } from "../shared/method-wrappers.ts";
import type { SelectionBounds, SelectionPoint } from "../shared/selection/plan.ts";

interface SelectionHost {
	getSelectionSourceLine(point: SelectionPoint): string;
}

interface Fragment {
	run: string;
	start: number;
	end: number;
}

// Only editor chips carry this OSC 8 id. Do not snap ordinary Markdown links,
// even if they happen to use the same URL or the same visible filename.
const chipLink = /\x1b\]8;id=mpep-chip-\d+-\d+;[^\x07\x1b]+(?:\x07|\x1b\\)/g;
const closeLink = /\x1b\]8;;(?:\x07|\x1b\\)/;

function fragmentAt(line: string, hit: number | string): Fragment | undefined {
	if (!line.includes("id=mpep-chip-")) return;
	for (const match of line.matchAll(chipLink)) {
		const run = match[0];
		if (typeof hit === "string" && hit !== run) continue;
		const label = line.slice(match.index + run.length);
		const close = label.search(closeLink);
		if (close < 0) continue;
		const start = visibleWidth(line.slice(0, match.index));
		const end = start + visibleWidth(label.slice(0, close));
		if (start === end) continue;
		if (typeof hit === "string" || (hit >= start && hit < end)) return { run, start, end };
	}
}

export function installChipSelection(): () => void {
	const proto = TuiAltScreen.prototype;
	if (typeof Reflect.get(proto, "getSelectionBounds") !== "function" ||
		typeof Reflect.get(proto, "getSelectionSourceLine") !== "function") return () => {};

	// Async cuts compare the endpoint objects before and after clipboard I/O.
	// Reuse a projected point only for the same raw endpoint and same extent.
	const projected = new WeakMap<SelectionPoint, SelectionPoint>();
	function snap(host: SelectionHost, point: SelectionPoint, end: boolean): SelectionPoint {
		const column = end && point.boundary ? point.col - 1 : point.col;
		let part = fragmentAt(host.getSelectionSourceLine(point), column);
		if (!part) return point;

		// Follow adjacent soft wraps of this very chip, not other equal paths.
		const step = end ? 1 : -1;
		let row = point.row;
		while (row + step >= 0) {
			const line = host.getSelectionSourceLine({ ...point, row: row + step });
			const next = fragmentAt(line, part.run);
			if (!next) break;
			part = next;
			row += step;
		}
		const col = end ? part.end : part.start;
		if (row === point.row && col === point.col && (!end || point.boundary)) return point;
		const cached = projected.get(point);
		if (cached && cached.row === row && cached.col === col && cached.boundary === end) return cached;
		const result = { ...point, row, col, boundary: end };
		projected.set(point, result);
		return result;
	}

	return wrapMethod<SelectionHost, [], SelectionBounds | undefined>(proto, "getSelectionBounds", function (next) {
		const bounds = next();
		if (!bounds) return;
		const start = snap(this, bounds.start, false);
		const end = snap(this, bounds.end, true);
		return start === bounds.start && end === bounds.end ? bounds : { start, end };
	});
}
