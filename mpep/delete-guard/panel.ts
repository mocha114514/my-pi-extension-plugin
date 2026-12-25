import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type OverlayHandle,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { panelFrame as box } from "../shared/panel-frame.ts";

export interface DeleteApprovalPrompt {
	title: string;
	body: string;
	/** Source lines containing operations or arguments, excluding chrome and metadata. */
	operationLines?: ReadonlySet<number>;
	labels: { deny: string; approve: string };
}

type PanelKey =
	| "tui.select.up"
	| "tui.select.down"
	| "tui.select.pageUp"
	| "tui.select.pageDown"
	| "tui.select.confirm"
	| "tui.select.cancel";

interface PanelOptions {
	prompt: DeleteApprovalPrompt;
	theme: Pick<Theme, "fg" | "bold">;
	rows(): number;
	columns?(): number;
	overlay?(): OverlayHandle | undefined;
	remainingSeconds(): number;
	matches(data: string, action: PanelKey): boolean;
	choose(choice: string | undefined): void;
}

/** A bounded command viewport with approval actions that never scroll away. */
export class DeleteApprovalPanel implements Component {
	private readonly options: PanelOptions;
	private selectedIndex = 0;
	private optionCount = 1;
	private scrollOffset = 0;
	private bodyLines: { text: string; operation: boolean }[] = [];
	private hasFocus = true;
	private frame?: { rows: number; columns?: number; width: number; height: number };
	private press?: { x: number; y: number; index: number };
	private bodyHeight = 0;
	private bodyTop = 0;
	private contentLeft = 0;
	private contentRight = 0;
	private wrappedWidth = 0;
	private readonly actionRows = new Map<number, number>();
	private closed = false;

	constructor(options: PanelOptions) {
		this.options = options;
	}

	// Pi toggles Focusable components when overlays take or return focus.
	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		if (value !== this.hasFocus) this.disarm();
		this.hasFocus = value;
	}

	private disarm(): void {
		this.frame = undefined;
		this.clearActions();
	}

	private clearActions(): void {
		this.press = undefined;
		this.selectedIndex = 0;
		this.optionCount = 1;
		this.actionRows.clear();
	}

	invalidate(): void {
		this.wrappedWidth = 0;
		this.disarm();
	}

	dispose(): void {
		this.closed = true;
		this.disarm();
	}

	/** Input can beat the next render after a resize or overlay transition. */
	private currentFrame(event?: TuiMouseEvent): boolean {
		const frame = this.frame;
		const handle = this.options.overlay?.();
		if (!frame || !this.focused || this.options.rows() !== frame.rows ||
			this.options.columns?.() !== frame.columns || (this.options.overlay && !handle) ||
			handle?.isHidden?.() || handle?.isFocused?.() === false) return false;
		if (handle?.getBounds) {
			const bounds = handle.getBounds();
			if (!bounds || bounds.width !== frame.width || bounds.height !== frame.height) return false;
			if (event && (event.screenX !== bounds.col + event.x || event.screenY !== bounds.row + event.y)) return false;
		}
		return !event || ((event.width === undefined || event.width === frame.width) &&
			(event.height === undefined || event.height === frame.height));
	}

	handleInput(data: string): void {
		if (this.closed || !this.focused) return;
		this.press = undefined;
		if (!this.currentFrame()) {
			this.disarm();
			if (this.options.matches(data, "tui.select.cancel")) this.finish(undefined);
			return;
		}
		const matches = (action: PanelKey) => this.options.matches(data, action);
		if (matches("tui.select.cancel")) {
			this.finish(undefined);
		} else if (matches("tui.select.pageUp")) {
			this.scrollBy(-this.bodyHeight);
		} else if (matches("tui.select.pageDown")) {
			this.scrollBy(this.bodyHeight);
		} else if (matchesKey(data, Key.home)) {
			this.scrollBy(-this.bodyLines.length);
		} else if (matchesKey(data, Key.end)) {
			this.scrollBy(this.bodyLines.length);
		} else if (matches("tui.select.up") || data === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (matches("tui.select.down") || data === "j") {
			this.selectedIndex = Math.min(this.optionCount - 1, this.selectedIndex + 1);
		} else if (matches("tui.select.confirm") || data === "\n") {
			this.finish(this.labels()[this.selectedIndex]);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed) return { handled: true, render: false };
		if (!this.currentFrame(event)) {
			this.disarm();
			return { handled: true, focus: !this.focused && event.type === "press", render: true };
		}
		const press = this.press;
		if (event.type !== "release" || press?.x !== event.x || press.y !== event.y ||
			event.button !== "left" || event.shift || event.alt || event.ctrl) this.press = undefined;
		const inside = event.x >= this.contentLeft && event.x < this.contentRight;
		if (event.type === "wheel") {
			const previous = this.scrollOffset;
			if (inside && event.y >= this.bodyTop && event.y < this.bodyTop + this.bodyHeight) {
				this.scrollBy(Math.trunc(event.wheelDelta ?? 0));
			}
			// Consume wheel input over the entire dialog, including its fixed
			// actions. It must neither change the decision nor scroll the chat.
			return { handled: true, focus: false, render: this.scrollOffset !== previous };
		}
		if (!inside || event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
		const index = this.actionRows.get(event.y);
		if (index === undefined) return undefined;
		if (event.type === "press") {
			this.press = { x: event.x, y: event.y, index };
			// Already focused. Re-focusing here would make Pi send a blur/focus pair.
			return { handled: true, focus: false, render: false };
		}
		if (event.type === "click") {
			// Pi can retarget a gesture using the bounds captured at press time.
			if (press?.index === index && press.x === event.x && press.y === event.y) {
				this.finish(this.labels()[index]);
			}
			return { handled: true, render: false };
		}
		// Leave command text press/drag/release events available for selection.
		return undefined;
	}

	render(width: number): string[] {
		const rows = this.options.rows();
		const columns = this.options.columns?.();
		if (this.frame?.width !== width || this.frame.rows !== rows || this.frame.columns !== columns) this.disarm();
		this.actionRows.clear();
		if (this.closed || width <= 0 || rows <= 0) return [];
		const budget = Math.max(1, Math.trunc(rows));
		const framed = width >= 8 && budget >= 7;
		const showTitle = budget >= 5;
		const showPosition = budget >= 6;
		const inner = Math.max(1, width - (framed ? 4 : 0));
		this.contentLeft = framed ? 2 : 0;
		this.contentRight = this.contentLeft + inner;
		// Reserve the same space while paging so the buttons cannot move under a pointer.
		const actionSpace = Math.min(2, budget);
		const { theme, prompt } = this.options;
		if (inner !== this.wrappedWidth) {
			// Wrap each escaped source line separately to retain its role at any width.
			this.bodyLines = prompt.body.split("\n").flatMap((line, index) => {
				const operation = prompt.operationLines?.has(index) ?? true;
				return wrapTextWithAnsi(line.replace(/\t/g, "   "), inner).map(text => ({ text, operation }));
			});
			this.wrappedWidth = inner;
		}
		const chrome = (framed ? 2 : 0) + Number(showTitle) + Number(showPosition) + actionSpace;
		this.bodyHeight = Math.max(0, Math.min(this.bodyLines.length, budget - chrome));
		this.scrollBy(0);
		const page = this.bodyLines.slice(this.scrollOffset, this.scrollOffset + this.bodyHeight);
		// A header, a blank line, or JSON punctuation alone is not an operation.
		const readable = page.some(({ text, operation }) => operation &&
			visibleWidth(truncateToWidth(text, inner, "").replace(/[\s\p{Cf}{}\[\]",:]/gu, "")) > 0);
		const labelFits = inner > 2 && visibleWidth(truncateToWidth(prompt.labels.approve, inner - 2, "")) > 0;
		this.optionCount = actionSpace === 2 && readable && labelFits ? 2 : 1;
		this.selectedIndex = Math.min(this.selectedIndex, this.optionCount - 1);
		const border = (text: string) => theme.fg(box.color, text);
		const frame = (text: string) => {
			const clipped = truncateToWidth(text, inner, "");
			return framed
				? `${border(box.side)} ${clipped}${" ".repeat(inner - visibleWidth(clipped))} ${border(box.side)}`
				: clipped;
		};
		const lines: string[] = [];
		if (framed) lines.push(border(box.top(box.line(width - 2))));
		if (showTitle) {
			const countdown = `${this.options.remainingSeconds()}s`;
			const title = truncateToWidth(prompt.title, Math.max(0, inner - visibleWidth(countdown) - 1), "…");
			lines.push(frame(theme.fg("accent", theme.bold(`${title} ${countdown}`))));
		}
		this.bodyTop = lines.length;
		for (const line of page) lines.push(frame(theme.fg("text", line.text)));
		if (showPosition) {
			const start = this.scrollOffset + 1;
			const end = this.scrollOffset + this.bodyHeight;
			const up = this.scrollOffset > 0 ? "↑" : " ";
			const down = end < this.bodyLines.length ? "↓" : " ";
			lines.push(frame(theme.fg("dim", `${up} ${start}–${end}/${this.bodyLines.length} ${down}`)));
		}
		for (const [index, label] of this.labels().slice(0, this.optionCount).entries()) {
			this.actionRows.set(lines.length, index);
			const selected = index === this.selectedIndex;
			lines.push(frame(theme.fg(selected ? "accent" : "text", `${selected ? "→" : " "} ${label}`)));
		}
		if (this.optionCount < actionSpace) lines.push(frame(""));
		if (framed) lines.push(border(box.bottom(box.line(width - 2))));
		this.frame = { rows, columns, width, height: lines.length };
		return lines;
	}

	private labels(): string[] {
		const { deny, approve } = this.options.prompt.labels;
		return [deny, approve];
	}

	private scrollBy(delta: number): void {
		const next = Math.max(0, Math.min(
			this.scrollOffset + delta,
			Math.max(0, this.bodyLines.length - this.bodyHeight),
		));
		if (next !== this.scrollOffset) {
			// Multiple wheel/key events can arrive before the next paint. Keep
			// the viewport geometry for scrolling, but retire its old actions.
			this.clearActions();
			this.scrollOffset = next;
		}
	}

	private finish(choice: string | undefined): void {
		if (this.closed) return;
		this.closed = true;
		this.options.choose(choice);
	}
}
