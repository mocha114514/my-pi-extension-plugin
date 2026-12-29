import { getMarkdownTheme, type MarkdownTransformer, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, type MarkdownTheme, stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { panelFrame } from "../../shared/panel-frame.ts";
import type { BtwState, BtwTurn } from "../core/session.ts";

/** The integration supplies localized strings. There is no panel-local dictionary. */
export type BtwLabel =
	| "title" | "question" | "answer" | "send" | "refresh" | "copy"
	| "loading" | "unavailable" | "generating" | "empty" | "too-long" | "failed" | "cancelled"
	| "confirmRefresh" | "confirm" | "cancel" | "tooSmall" | "copied" | "copyFailed";

export interface BtwDisplay {
	readonly theme: Theme;
	readonly label: (key: BtwLabel) => string;
	/** Use the main chat's ordered display transformers, including Mermaid when available. */
	readonly transformers?: readonly MarkdownTransformer[];
	readonly markdownTheme?: () => MarkdownTheme;
}

/** Untrusted text is never terminal markup. Keep Markdown whitespace intact. */
export function plainText(text: string): string {
	return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Strip active links and private selection metadata even when a host-wide
 * renderer adds them. Only the editor may retain Pi's own cursor markers. */
export function inertLine(line: string, editor = false): string {
	const escapes = /\x1b(?:[\]_P^X][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~])|[\x00-\x1f\x7f-\x9f]/g;
	return line.replace(escapes, sequence => {
		if (/^\x1b\[[\d;:]*m$/.test(sequence)) return sequence;
		if (editor && /^\x1b_pi:(?:c|\/?fc)\x07$/.test(sequence)) return sequence;
		return "";
	});
}

function message(display: BtwDisplay, messageType: "user" | "assistant", streaming: boolean): Markdown {
	const theme = (display.markdownTheme ?? getMarkdownTheme)();
	return new Markdown("", 0, 0, {
		...theme,
		// A shortened path must not expose its private transport URL, even
		// when Pi has disabled hyperlinks for this terminal.
		linkUrl: target => /^ \((?:mpep-path|file):/i.test(target) ? "" : theme.linkUrl(target),
		highlightCode: theme.highlightCode && ((source, language) => {
			try { return theme.highlightCode!(source, language); }
			catch { return source.split("\n"); }
		}),
	}, undefined, {
		transform(source, availableWidth) {
			let current = source;
			for (const transform of display.transformers ?? []) {
				try {
					const next = transform(current, { messageType, availableWidth, isStreaming: streaming });
					if (typeof next === "string" && next.trim()) current = next;
				} catch {
					// Keep the last readable input and still run the remaining transforms.
				}
			}
			return current;
		},
	});
}

/** Preserve Pi's Markdown block cache across streaming updates. Final text gets
 * a separate pass: a completed diagram can render even when live art is off. */
class Block {
	private markdown?: Markdown;
	private text?: string;
	private lines: string[] = [];

	constructor(private display: BtwDisplay, private role: "user" | "assistant", private streaming = false) {}

	render(value: string, width: number): string[] {
		if (value === this.text) return this.lines;
		this.text = value;
		const source = plainText(value);
		if (!source.trim()) return this.lines = [];
		try {
			this.markdown ??= message(this.display, this.role, this.streaming);
			this.markdown.setText(source);
			const lines = this.markdown.render(width).map(line => inertLine(line));
			if (lines.some(line => stripTerminalSequences(line).trim())) return this.lines = lines;
		} catch {
			this.markdown = undefined;
		}
		return this.lines = wrapTextWithAnsi(source.replace(/\t/g, "   "), width);
	}
}

/** Cache settled rows between appends. Rebuild after a rewind or reflow,
 * without reconstructing or inspecting the main conversation. */
export class Transcript {
	private width = 0;
	private settled: string[] = [];
	private count = 0;
	private question?: Block;
	private answer?: Block;
	private previous?: BtwState["generating"];
	private rows: string[] = [];

	constructor(private display: BtwDisplay) {}

	invalidate(): void {
		this.width = 0;
		this.count = 0;
		this.settled = [];
		this.rows = [];
		this.question = this.answer = this.previous = undefined;
	}

	private heading(key: "question" | "answer"): string {
		const { theme, label } = this.display;
		return theme.bold(theme.fg(key === "question" ? "accent" : "muted", label(key)));
	}

	private append(turn: BtwTurn): void {
		const { theme, label } = this.display;
		this.settled.push(this.heading("question"));
		for (const line of new Block(this.display, "user").render(turn.question, this.width)) this.settled.push(line);
		this.settled.push(this.heading("answer"));
		for (const line of new Block(this.display, "assistant").render(turn.answer, this.width)) this.settled.push(line);
		if (turn.outcome !== "done") this.settled.push(theme.fg("warning", label(turn.outcome)));
		this.settled.push(theme.fg("muted", panelFrame.line(this.width)));
	}

	render(state: BtwState, width: number): readonly string[] {
		if (width !== this.width || state.turns.length < this.count) this.invalidate();
		this.width = width;
		while (this.count < state.turns.length) {
			this.append(state.turns[this.count++]);
			this.question = this.answer = this.previous = undefined;
			this.rows = this.settled;
		}
		const live = state.generating;
		if (!live) return this.settled;
		if (this.previous === live) return this.rows;
		this.previous = live;
		this.question ??= new Block(this.display, "user");
		this.answer ??= new Block(this.display, "assistant", true);
		this.rows = this.settled.concat(
			this.heading("question"), this.question.render(live.question, width),
			this.heading("answer"), this.answer.render(live.answer, width),
		);
		return this.rows;
	}
}
