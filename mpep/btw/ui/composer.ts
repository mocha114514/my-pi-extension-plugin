import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { BtwSession } from "../core/session.ts";
import { inertLine } from "./transcript.ts";

/** A plain Pi editor has the configured submit/newline behavior but none of
 * the main editor's commands, history, hooks, path openers or autocomplete. */
export class Composer {
	private editor: Editor;
	private start = 0;
	private fullHeight = 0;
	private submitted?: string;

	constructor(tui: TUI, theme: Theme, draft: string) {
		this.editor = new Editor(tui, {
			borderColor: text => theme.fg("borderMuted", text),
			selectList: getSelectListTheme(),
		});
		if (draft) this.editor.setText(draft);
		this.editor.onSubmit = value => { this.submitted = value; };
	}

	get text(): string { return this.editor.getExpandedText(); }
	get isInPaste(): boolean { return Reflect.get(this.editor, "isInPaste") === true; }
	set focused(value: boolean) { this.editor.focused = value; }
	invalidate(): void { this.editor.invalidate(); }

	input(data: string, session: BtwSession): void {
		const before = this.text;
		this.submitted = undefined;
		this.editor.disableSubmit = !!session.state.generating || !before.trim();
		this.editor.handleInput(data);
		// Pi clears its editor and trims the callback value on submit. Retain
		// the expanded original, not a paste marker or the intermediate clear.
		if (this.submitted !== undefined) {
			session.setDraft(before.trim() === this.submitted ? before : this.submitted);
			session.send();
		} else {
			session.setDraft(this.text);
		}
	}

	/** Keep the cursor visible inside a bounded viewport, including Pi's two
	 * editor border lines. Translate clicks back into the original layout. */
	render(width: number, budget: number): string[] {
		const lines = this.editor.render(width);
		this.fullHeight = lines.length;
		const body = lines.slice(1, -1);
		const cursor = body.findIndex(line => line.includes(CURSOR_MARKER));
		const available = budget - 2;
		this.start = Math.min(this.start, Math.max(0, body.length - available));
		if (cursor >= 0 && cursor < this.start) this.start = cursor;
		if (cursor >= this.start + available) this.start = cursor - available + 1;
		const visible = body.slice(this.start, this.start + available).map(line => inertLine(line, true));
		return [lines[0], ...visible, lines.at(-1)!];
	}

	click(event: TuiMouseEvent, width: number, row: number, column: number): void {
		this.editor.handleMouse({ ...event, x: column, y: row + this.start, width, height: this.fullHeight });
	}
}
