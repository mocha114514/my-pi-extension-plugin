import { type Component, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import { allocSelectionBlockId, decorateFrame, type FramePiece, stripSelectionMarkers } from "../shared/selection/markers.ts";

/**
 * Bubble box container that wraps child components in a rounded border
 * without solid background filling, creating a clean, modern prompt bubble.
 */
export class UserBubbleBox implements Component {
	// Cache only the last successful frame. Pi supplies read-only child arrays;
	// still call render so invalidation, streaming and width changes are observed.
	private frame?: {
		width: number;
		active: boolean;
		theme: unknown;
		parts: readonly (readonly string[])[];
		lines: string[];
	};
	children: Component[] = [];
	// Keep the raw document identical across paints, including Pi's resize-anchor cache.
	private readonly frameId = allocSelectionBlockId();
	private readonly markersActive: () => boolean;
	private outputPad: number;
	private borderFn: (text: string) => string;

	constructor(
		outputPad = 1,
		borderFn?: (text: string) => string,
		markersActive = () => true,
		private readonly themeKey?: () => unknown,
	) {
		this.markersActive = markersActive;
		this.outputPad = outputPad;
		this.borderFn = borderFn ?? ((text: string) => text);
	}

	addChild(component: Component): void {
		this.frame = undefined;
		this.children.push(component);
	}

	clear(): void {
		this.frame = undefined;
		this.children = [];
	}

	setBorderFn(borderFn: (text: string) => string): void {
		this.frame = undefined;
		this.borderFn = borderFn;
	}

	setOutputPad(pad: number): void {
		this.frame = undefined;
		this.outputPad = pad;
	}

	invalidate(): void {
		this.frame = undefined;
		for (const child of this.children) {
			child.invalidate?.();
		}
	}

	private layout(width: number) {
		const pad = width > 6 ? Math.max(0, this.outputPad) : 0;
		const boxWidth = width - pad * 2;
		const contentWidth = boxWidth - 4;
		if (width >= 6 && contentWidth >= 1) {
			const parts = this.children.map((child) => child.render(contentWidth));
			const cached = this.frame;
			const reused = cached?.width === width && parts.length === cached.parts.length &&
				parts.every((lines, index) => lines === cached.parts[index]);
			if (reused || parts.every((lines) => lines.every((line) => visibleWidth(line) <= contentWidth))) {
				return { pad, boxWidth, contentWidth, parts, framed: true, cached: reused ? cached : undefined };
			}
		}

		// Pi keeps wide graphemes intact even when they exceed the wrapping width.
		// Give children the whole viewport first; only clip if even that is too narrow.
		const parts = this.children.map((child) => child.render(width));
		return { pad: 0, boxWidth: width, contentWidth: width, parts, framed: false, cached: undefined };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const { pad, contentWidth, parts, framed } = this.layout(event.width);
		const contentX = event.x - (framed ? pad + 2 : 0);
		const contentY = event.y - (framed ? 1 : 0);

		if (contentX < 0 || contentX >= contentWidth || contentY < 0) {
			return undefined;
		}

		let childY = 0;
		for (const [index, child] of this.children.entries()) {
			const childHeight = parts[index]?.length ?? 0;
			if (contentY >= childY && contentY < childY + childHeight) {
				return child.handleMouse?.({
					...event,
					x: contentX,
					y: contentY - childY,
					width: contentWidth,
					height: childHeight,
				});
			}
			childY += childHeight;
		}
		return undefined;
	}

	render(width: number): string[] {
		if (this.children.length === 0 || width <= 0) return [];

		const { pad, boxWidth, contentWidth, parts, framed, cached } = this.layout(width);
		// Signal shutdown uninstalls the copy hooks before Pi dumps the mounted transcript.
		// Strip child metadata too: the original Markdown may still hold a cached marked row.
		const active = this.markersActive();
		const theme = this.themeKey?.();
		if (cached && cached.active === active && cached.theme === theme) return cached.lines;
		this.frame = undefined;
		const childLines = active ? parts.flat() : parts.flat().map(stripSelectionMarkers);
		if (!framed) {
			const lines = childLines.map((line) => visibleWidth(line) <= width ? line : truncateToWidth(line, width, ""));
			// Pi prepends both OSC 133 zones. On a single row the closing zone would hide the prompt prefix.
			if (lines.length === 1) lines.push("");
			return lines;
		}
		if (childLines.length === 0) childLines.push("");

		const innerWidth = boxWidth - 2;
		const border = this.borderFn;
		const margin = " ".repeat(pad);

		// Same frame markers as code blocks: a selection copy keeps the text inside
		// the rounded border and drops the vertical bars and corner rules.
		const pieces: FramePiece[] = [
			{
				role: "top",
				line: border(`╭${"─".repeat(innerWidth)}╮`),
				left: 0,
				right: 0,
				src: 0,
				part: 0,
				partCount: 1,
			},
		];
		for (let index = 0; index < childLines.length; index++) {
			const line = childLines[index] ?? "";
			const padNeeded = Math.max(0, contentWidth - visibleWidth(line));
			pieces.push({
				role: "body",
				// Keep the child's marker after this prefix so its origin includes the inset.
				line: border("│ ") + line + " ".repeat(padNeeded) + border(" │"),
				left: 2,
				right: 2,
				src: index,
				part: 0,
				partCount: 1,
			});
		}
		pieces.push({
			role: "bottom",
			line: border(`╰${"─".repeat(innerWidth)}╯`),
			left: 0,
			right: 0,
			src: 0,
			part: 0,
			partCount: 1,
		});

		const lines = active
			? decorateFrame(pieces, boxWidth, undefined, this.frameId)
			: pieces.map((piece) => piece.line);
		const framedLines = lines.map((line) => margin + line + margin);
		this.frame = { width, active, theme, parts, lines: framedLines };
		return framedLines;
	}
}
