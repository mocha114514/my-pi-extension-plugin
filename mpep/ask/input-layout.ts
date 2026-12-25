import { CURSOR_MARKER, renderFakeCursor, visibleWidth, type Input, type TuiMouseEvent } from "@earendil-works/pi-tui";

const prompt = "> ";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface DraftLine {
	text: string;
	// Absolute cell offset in Pi's single-line value, excluding the prompt.
	column: number;
	cells: number;
	caret: boolean;
}

/** The editor owns the value and undo stack. Only its presentation wraps. */
export function layoutDraft(input: Input, width: number, placeholder: string): DraftLine[] {
	const value = input.getValue();
	const total = visibleWidth(value);
	const available = width - prompt.length;
	if (total < available) {
		const text = input.focused ? input.render(width)[0]! : prompt + (value || placeholder);
		return [{ text, column: 0, cells: total, caret: input.focused }];
	}

	// Request the whole line, including room for an end cursor. This keeps
	// Pi's mouse origin at zero and exposes the UTF-16 insertion point via
	// its public IME marker without touching Input's private cursor state.
	const cursor = input.focused
		? input.render(prompt.length + total + 1)[0]!.indexOf(CURSOR_MARKER) - prompt.length
		: -1;
	const rows: DraftLine[] = [];
	let line: DraftLine = { text: prompt, column: 0, cells: 0, caret: false };

	// Prose wrapping trims spaces. Here every grapheme must keep its cells,
	// including leading/trailing spaces and both halves of a wide character.
	function append(segment: string, atCursor: boolean): void {
		const cells = visibleWidth(segment);
		if (line.cells + cells > available) {
			rows.push(line);
			line = { text: "  ", column: line.column + line.cells, cells: 0, caret: false };
		}
		if (atCursor) {
			line.caret = true;
			line.text += CURSOR_MARKER + renderFakeCursor(segment);
		} else {
			line.text += segment;
		}
		line.cells += cells;
	}

	for (const { segment, index } of graphemes.segment(value)) {
		append(segment, index <= cursor && cursor < index + segment.length);
	}
	// An exactly full last row needs a visible cursor on the next row.
	if (cursor === value.length) append(" ", true);
	rows.push(line);
	return rows;
}

/** Translate a press on a visual fragment back to Pi's single-line hit test. */
export function pressDraft(input: Input, line: DraftLine, event: TuiMouseEvent): void {
	const local = Math.max(0, Math.min(line.cells, event.x - prompt.length));
	input.handleMouse({ ...event, x: prompt.length + line.column + local, y: 0, height: 1 });
}
