// Zero-width markers that tell selection copy which rendered columns belong to a
// table cell or to the inside of a code/math frame.
//
// Terminal selection is a stream: the middle rows of a drag are whole lines, so a
// table drag copies every column and a code-block drag copies the rounded border.
// The markers ride along in the rendered line (visibleWidth ignores OSC) and are
// stripped before the renderer compares terminal rows. Clipboard text never
// keeps them either: stripTerminalSequences drops the OSC.

import { TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { wrapMethod } from "../method-wrappers.ts";

/** Shared prefix. Unknown OSC 777 is ignored by terminals if a marker ever leaks. */
export const SELECTION_MARKER_PREFIX = "\x1b]777;mpep;";

const stripSlot = Symbol.for("mpep.selection-markers.strip");
const installs = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export interface CellBox {
	/** Visible column, inclusive, relative to the marker. */
	start: number;
	/** Visible column, exclusive, relative to the marker. Padding belongs to the cell; the gap does not. */
	end: number;
}

export interface TableMarker {
	id: number;
	/** Visible column of this table's marker, not that of its surrounding frame. */
	origin: number;
	/** -1 on a rule line. Header is 0, body rows follow. */
	logicalRow: number;
	cells: CellBox[];
}

export interface FrameMarker {
	id: number;
	origin: number;
	role: "top" | "body" | "bottom";
	left: number;
	right: number;
	frameWidth: number;
	src: number;
	part: number;
	partCount: number;
}

export interface WrapMarker {
	id: number;
	origin: number;
	part: number;
	partCount: number;
}

export interface ParsedMarkers {
	table?: TableMarker;
	/** An occurrence boundary, also available without decoding clipboard content. */
	tableStart?: boolean;
	tableRows?: string[][];
	/** The innermost frame wins on a line with nested frames. */
	frame?: FrameMarker;
	frameSource?: string[];
	wrap?: WrapMarker;
	/** ANSI-bearing text of the whole logical line, attached to part 0 of a wrap group. */
	wrapText?: string;
}

export interface FramePiece {
	role: "top" | "body" | "bottom";
	line: string;
	left: number;
	right: number;
	src: number;
	part: number;
	partCount: number;
}

// Pi loads extensions in separate module graphs. Their marked rows share one
// transcript, including cached rows that can survive an extension reload.
const blockIdSlot = Symbol.for("mpep.selection-markers.block-id");
const shared = globalThis as typeof globalThis & { [blockIdSlot]?: number };

export function allocSelectionBlockId(): number {
	const id = (shared[blockIdSlot] ?? 0) + 1;
	shared[blockIdSlot] = id;
	return id;
}

function osc(payload: string): string {
	return `${SELECTION_MARKER_PREFIX}${payload}\x07`;
}

function encodeJson(value: unknown): string {
	return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

function decodeJson(value: string): unknown {
	return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
}

function asStringMatrix(value: unknown): string[][] | undefined {
	if (!Array.isArray(value)) return undefined;
	const rows: string[][] = [];
	for (const row of value) {
		if (!Array.isArray(row) || row.some((cell) => typeof cell !== "string")) return undefined;
		rows.push(row as string[]);
	}
	return rows;
}

function asStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
	return value as string[];
}

/** Prefix a rendered table line. `rows` is the original cell text, attached once per table. */
export function markTableLine(
	line: string,
	id: number,
	logicalRow: number,
	cells: readonly CellBox[],
	rows?: readonly (readonly string[])[],
): string {
	const geometry = osc(`t|${id}|${logicalRow}|${cells.map((cell) => `${cell.start}.${cell.end}`).join("|")}`);
	const data = rows ? osc(`d|${id}|${encodeJson(rows)}`) : "";
	return geometry + data + line;
}

/**
 * Mark a rounded frame (code block or math card).
 * `sourceLines` is the unwrapped text, one entry per source line, so a multi-line
 * copy can put soft-wrapped visual lines back together when the line is fully selected.
 */
export function decorateFrame(
	pieces: readonly FramePiece[],
	frameWidth: number,
	sourceLines?: readonly string[],
	// A long-lived frame can reuse its own ID. Never share one between equal-looking messages.
	id = allocSelectionBlockId(),
): string[] {
	const source = sourceLines ? osc(`s|${id}|${encodeJson(sourceLines)}`) : "";
	return pieces.map((piece, index) => {
		const role = piece.role === "body" ? "b" : piece.role === "bottom" ? "u" : "t";
		const geometry = osc(
			`f|${id}|${role}|${piece.left}|${piece.right}|${frameWidth}|${piece.src}|${piece.part}|${piece.partCount}`,
		);
		return geometry + (index === 0 ? source : "") + piece.line;
	});
}

/**
 * Mark the soft-wrapped visual parts of one logical prose line.
 * The unwrapped text rides on part 0. Keep OSC 8 links so the copy expander can
 * recover their destinations after it rejoins the visual rows.
 */
export function markWrapLines(parts: readonly string[], text: string): string[] {
	if (parts.length === 0) return [];
	const id = allocSelectionBlockId();
	const payload = osc(`p|${id}|${encodeJson(text)}`);
	return parts.map((part, index) => osc(`w|${id}|${index}|${parts.length}`) + (index === 0 ? payload : "") + part);
}

export function stripSelectionMarkers(value: string): string {
	if (!value.includes(SELECTION_MARKER_PREFIX)) return value;
	return value.replace(/\x1b\]777;mpep;[^\x07]*\x07/g, "");
}

function applyPayload(parsed: ParsedMarkers, payload: string, origin: number): void {
	const bits = payload.split("|");
	const kind = bits[0];
	if (kind === "t") {
		const id = Number.parseInt(bits[1] ?? "", 10);
		const logicalRow = Number.parseInt(bits[2] ?? "", 10);
		if (!Number.isFinite(id) || !Number.isFinite(logicalRow)) return;
		const cells: CellBox[] = [];
		for (const spec of bits.slice(3)) {
			if (!spec) continue;
			const [startText, endText] = spec.split(".");
			const start = Number.parseInt(startText ?? "", 10);
			const end = Number.parseInt(endText ?? "", 10);
			if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
			cells.push({ start, end });
		}
		parsed.table = { id, origin, logicalRow, cells };
		parsed.tableStart = undefined;
		parsed.tableRows = undefined;
		return;
	}
	if (kind === "d") {
		const id = Number.parseInt(bits[1] ?? "", 10);
		if (!Number.isFinite(id)) return;
		try {
			const rows = asStringMatrix(decodeJson(bits.slice(2).join("|")));
			if (!rows || (parsed.table && parsed.table.id !== id)) return;
			parsed.tableRows = rows;
		} catch {
			// Ignore a damaged payload and let copy fall back to the visible line.
		}
		return;
	}
	if (kind === "s") {
		if (parsed.frame?.id !== Number(bits[1])) return;
		try {
			const source = asStringList(decodeJson(bits.slice(2).join("|")));
			if (source) parsed.frameSource = source;
		} catch {
			// Same fallback as table data: visual slices still work.
		}
		return;
	}
	if (kind === "w") {
		const id = Number.parseInt(bits[1] ?? "", 10);
		const part = Number.parseInt(bits[2] ?? "", 10);
		const partCount = Number.parseInt(bits[3] ?? "", 10);
		if ([id, part, partCount].some((value) => !Number.isFinite(value))) return;
		parsed.wrap = { id, origin, part, partCount };
		parsed.wrapText = undefined;
		return;
	}
	if (kind === "p") {
		if (parsed.wrap?.id !== Number(bits[1])) return;
		try {
			const text = decodeJson(bits.slice(2).join("|"));
			if (typeof text === "string") parsed.wrapText = text;
		} catch {
			// Same fallback as table data: visual slices still work.
		}
		return;
	}
	if (kind === "f") {
		const id = Number.parseInt(bits[1] ?? "", 10);
		const left = Number.parseInt(bits[3] ?? "", 10);
		const right = Number.parseInt(bits[4] ?? "", 10);
		const frameWidth = Number.parseInt(bits[5] ?? "", 10);
		const src = Number.parseInt(bits[6] ?? "", 10);
		const part = Number.parseInt(bits[7] ?? "", 10);
		const partCount = Number.parseInt(bits[8] ?? "", 10);
		if ([id, left, right, frameWidth, src, part, partCount].some((value) => !Number.isFinite(value))) return;
		const role = bits[2] === "b" ? "body" : bits[2] === "u" ? "bottom" : "top";
		parsed.frame = { id, origin, role, left, right, frameWidth, src, part, partCount };
		parsed.frameSource = undefined;
	}
}

/** Geometry-only readers never decode table, code or prose payloads. */
export function parseSelectionMarkers(line: string, includePayloads = true): ParsedMarkers {
	const parsed: ParsedMarkers = {};
	if (!line.includes(SELECTION_MARKER_PREFIX)) return parsed;
	for (const match of line.matchAll(/\x1b\]777;mpep;([^\x07]*)\x07/g)) {
		const payload = match[1] ?? "";
		const kind = payload[0];
		if (kind === "d" && parsed.table && payload.startsWith(`d|${parsed.table.id}|`)) {
			parsed.tableStart = true;
		}
		if (kind === "d" || kind === "s" || kind === "p") {
			if (includePayloads) applyPayload(parsed, payload, 0);
			continue;
		}
		// A bubble's marker is followed by its border and padding before any child marker.
		const markerAt = match.index ?? 0;
		const origin = markerAt === 0 ? 0 : visibleWidth(line.slice(0, markerAt));
		applyPayload(parsed, payload, origin);
	}
	return parsed;
}

/** Native wrapping only needs group membership, not column origins or decoded clipboard payloads. */
export function parseWrapGeometry(line: string): ParsedMarkers {
	const parsed: ParsedMarkers = {};
	for (const match of line.matchAll(/\x1b\]777;mpep;([wf]\|[^\x07]*)\x07/g)) {
		applyPayload(parsed, match[1]!, 0);
	}
	return parsed;
}

/** The subset of Pi 1.10's prepared main-screen frame used by the copy bridge. */
export interface MainScreenFrame {
	rawLines: readonly string[];
	lines: string[];
	pureRows: number;
}

interface ResetHost {
	applyLineResets: (lines: string[]) => string[];
}

function ownerOf(proto: object, method: string): ResetHost | undefined {
	let current: object | null = proto;
	while (current) {
		if (Object.prototype.hasOwnProperty.call(current, method)) return current as ResetHost;
		current = Object.getPrototypeOf(current);
	}
	return undefined;
}

/**
 * Remove markers after selection highlighting and before the frame hits the terminal.
 * applySelection runs first, so the highlighter still sees the markers.
 */
export function installSelectionMarkerStrip(
	mainLines: (host: object, frame: MainScreenFrame) => string[],
): () => void {
	installs[stripSlot]?.();
	const host = ownerOf(TuiAltScreen.prototype, "applyLineResets");
	const restoreReset = host && typeof host.applyLineResets === "function"
		? wrapMethod<object, [string[]], string[]>(host, "applyLineResets", (next, lines) => {
			for (let index = 0; index < lines.length; index++) {
				lines[index] = stripSelectionMarkers(lines[index]!);
			}
			return next(lines);
		})
		: undefined;

	// Pi 1.10 still inherits applyLineResets but no longer calls it on the main
	// screen. Project the *completed* frame once, including reused and overlay rows.
	// The native bridge can read the markers and strip them in the same pass.
	const proto = TuiMainScreen.prototype;
	const restoreFrame = typeof Reflect.get(proto, "prepareFrame") === "function"
		? wrapMethod<object, [number, number], MainScreenFrame>(proto, "prepareFrame", function (next, width, height) {
			const frame = next(width, height);
			return { ...frame, lines: mainLines(this, frame) };
		})
		: undefined;

	const dispose = () => {
		restoreFrame?.();
		restoreReset?.();
		if (installs[stripSlot] === dispose) delete installs[stripSlot];
	};
	installs[stripSlot] = dispose;
	return dispose;
}
