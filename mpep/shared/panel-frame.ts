import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

// Keep the raw glyphs available to panels that draw their own frames.
export const panelFrame = {
	color: "accent",
	labelColor: "muted",
	topLeft: "╭",
	topRight: "╮",
	bottomLeft: "╰",
	bottomRight: "╯",
	dividerLeft: "├",
	dividerRight: "┤",
	side: "│",
	horizontal: "─",

	line(length: number): string {
		return panelFrame.horizontal.repeat(Math.max(0, length));
	},

	top(inner: string): string {
		return panelFrame.topLeft + inner + panelFrame.topRight;
	},

	bottom(inner: string): string {
		return panelFrame.bottomLeft + inner + panelFrame.bottomRight;
	},

	divider(inner: string): string {
		return panelFrame.dividerLeft + inner + panelFrame.dividerRight;
	},
} as const;

const CLOSE = " × ";

/** The first cell reserved for the close button, or the corner if it doesn't fit. */
export function popupCloseStart(width: number): number {
	return width - 1 - (width >= 8 ? CLOSE.length : 0);
}

export function hitsPopupClose(width: number, { x, y }: Pick<TuiMouseEvent, "x" | "y">): boolean {
	return y === 0 && x >= popupCloseStart(width) && x < width - 1;
}

interface PopupBorderOptions {
	/** Already styled, right-aligned controls. The caller owns their actions. */
	controls?: string;
	/** Keep the same hit columns when a short terminal cannot fit the side rails. */
	frameless?: boolean;
	color?: "muted" | "warning" | "success";
	focusClose?: (text: string) => string;
}

/** Reserve actions before fitting the label, including wide characters and ANSI input. */
export function popupBorder(
	theme: Pick<Theme, "fg">,
	width: number,
	edge: "top" | "bottom" | "divider",
	label: string,
	options: PopupBorderOptions = {},
): string {
	const box = panelFrame;
	const left = box[`${edge}Left`];
	const right = box[`${edge}Right`];
	const border = (text: string) => options.frameless ? " ".repeat(text.length) : theme.fg(box.color, text);
	if (width <= 0) return "";
	if (width === 1) return border(right);

	const end = edge === "top" ? popupCloseStart(width) : width - 1;
	const controls = options.controls ?? "";
	const room = Math.max(0, end - 1 - visibleWidth(controls));
	const text = truncateToWidth(label, room, "");
	const close = end < width - 1 ? theme.fg(box.labelColor, CLOSE) : "";
	return border(left) +
		theme.fg(options.color ?? box.labelColor, text) +
		border(box.line(room - visibleWidth(text))) + controls +
		(close && options.focusClose ? options.focusClose(close) : close) + border(right);
}
