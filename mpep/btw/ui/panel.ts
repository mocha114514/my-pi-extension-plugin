import {
	getKeybindings, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type Focusable, type OverlayHandle, type TUI, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { BtwCapture } from "../core/contracts.ts";
import { BtwSession, type BtwRefresh, type BtwState } from "../core/session.ts";
import { panelFrame as box } from "../../shared/panel-frame.ts";
import { Composer } from "./composer.ts";
import { plainText, Transcript, type BtwDisplay, type BtwLabel as DisplayLabel } from "./transcript.ts";
import { BtwViewport } from "./viewport.ts";

type CopyResult = "copied" | "copyFailed";
type Feedback = "refreshFailed" | CopyResult;
export type BtwLabel = DisplayLabel | Feedback;

interface CopyOperation {
	result?: CopyResult;
	timer?: ReturnType<typeof setTimeout>;
}

export interface BtwPanelOptions extends BtwDisplay {
	readonly tui: TUI;
	readonly label: (key: BtwLabel) => string;
	readonly capture: BtwCapture;
	readonly copy: (text: string) => boolean | Promise<boolean>;
	readonly copyOnSelect?: boolean;
	readonly notify: (message: string) => void;
	/** Invalidate a host-owned toggle/status indicator, not the main editor. */
	readonly changed?: () => void;
}

type Action = "refresh" | "close" | "send" | "copy" | "confirm" | "cancel";
interface Hit { action: Action; row: number; left: number; right: number }
interface Decision { accept: boolean; finish: (approve: boolean) => void }

/** Owns only this overlay and its conversation. Call toggle from the host
 * button, reset on a committed branch/session change and dispose on retirement. */
export class BtwPanel implements Component, Focusable {
	readonly capturesViewportInput = true;
	private readonly chat = new BtwSession(() => this.changed());
	private readonly transcript: Transcript;
	private viewport = new BtwViewport();
	private composer?: Composer;
	private overlay?: OverlayHandle;
	private active = false;
	private retired = false;
	private decision?: Decision;
	private paintedDecision?: Decision;
	private refreshing?: { visible: boolean };
	private refreshFailed = false;
	private copying?: CopyOperation;
	private hits: Hit[] = [];
	private pressed?: Hit;
	private dragging = false;
	private tab?: Action;
	private width = 0;
	private bodyHeight = 0;
	private editorHeight = 0;

	constructor(private readonly options: BtwPanelOptions) {
		this.transcript = new Transcript(options);
	}

	get state(): BtwState { return this.chat.state; }
	get focused(): boolean { return this.active; }
	set focused(value: boolean) {
		this.active = value;
		if (!value) this.clearGesture();
		if (this.composer) this.composer.focused = value && !this.tab && !this.decision;
	}

	private fits(): boolean {
		const { columns, rows } = this.options.tui.terminal;
		return columns >= 32 && rows >= 13;
	}

	private tooSmall(): void {
		this.collapse();
		this.options.notify(this.options.label("tooSmall"));
	}

	async toggle(): Promise<void> {
		if (this.retired) return;
		if (this.state.open) return this.collapse();
		if (!this.fits()) return this.tooSmall();
		await this.chat.toggle(this.options.capture);
	}

	collapse(): void { this.chat.collapse(); }

	private changed(): void {
		const { tui, changed } = this.options;
		if (this.state.open && !this.overlay) {
			// Do not use visible(): auto-hidden overlays silently redirect input
			// and can steal focus again when the terminal grows.
			this.overlay = tui.showOverlay(this, { anchor: "center", width: "92%", minWidth: 30 });
		} else if (!this.state.open && this.overlay) {
			this.hide();
		}
		if (this.overlay) tui.requestRender();
		changed?.();
	}

	private clearCopy(): void {
		clearTimeout(this.copying?.timer);
		this.copying = undefined;
	}

	private hide(): void {
		this.clearGesture();
		this.tab = undefined;
		this.clearCopy();
		this.refreshFailed = false;
		// Hiding ends this visit's feedback, not the controller's capture or consent flow.
		if (this.refreshing) this.refreshing.visible = false;
		this.paintedDecision = undefined;
		this.viewport.clear();
		this.overlay?.hide();
		this.overlay = undefined;
	}

	private clearView(): void {
		this.clearGesture();
		this.tab = undefined;
		this.clearCopy();
		this.refreshFailed = false;
		this.refreshing = undefined;
		this.composer = undefined;
		this.viewport = new BtwViewport();
		this.transcript.invalidate();
	}

	reset(): void {
		this.clearView();
		this.chat.reset();
	}

	dispose(): void {
		if (this.retired) return;
		this.retired = true;
		this.chat.dispose();
		this.hide();
		this.clearView();
	}

	invalidate(): void {
		this.transcript.invalidate();
		this.composer?.invalidate();
	}

	/** A non-nested dialog keeps the stream visible. The core owns validity;
	 * never reuse a resolved dialog's approval for another candidate. */
	private ask = (signal: AbortSignal): Promise<boolean> => new Promise(resolve => {
		const cancel = () => dialog.finish(false);
		const dialog: Decision = {
			accept: false,
			finish: approve => {
				if (this.decision !== dialog) return;
				signal.removeEventListener("abort", cancel);
				this.decision = undefined;
				this.clearGesture();
				resolve(approve);
				this.options.tui.requestRender();
			},
		};
		this.tab = undefined;
		this.clearGesture();
		this.decision = dialog;
		signal.addEventListener("abort", cancel, { once: true });
		this.options.tui.requestRender();
	});

	async refresh(): Promise<BtwRefresh> {
		if (!this.state.open) return "stale";
		this.clearCopy();
		this.refreshFailed = false;
		const operation = this.refreshing = { visible: true };
		this.options.tui.requestRender();
		const outcome = await this.chat.refresh(this.options.capture, this.ask);
		if (this.refreshing !== operation) return "stale";
		this.refreshing = undefined;
		if (outcome === "updated") this.clearView();
		// Without an old snapshot the body already shows the unavailable hint.
		if (outcome === "unavailable" && operation.visible && this.state.background === "ready") {
			this.refreshFailed = true;
		}
		this.options.tui.requestRender();
		return outcome;
	}

	private async copy(selectionOnly = false): Promise<void> {
		const selected = this.viewport.selection();
		const answer = this.state.generating ?? this.state.turns.at(-1);
		const text = selected || (!selectionOnly && answer ? plainText(answer.answer) : "");
		if (!text) return;
		this.clearCopy();
		const operation: CopyOperation = {};
		this.copying = operation;
		let copied = false;
		try { copied = await this.options.copy(text); }
		catch { /* Do not expose clipboard errors or content in a notification. */ }
		if (this.copying !== operation) return;
		operation.result = copied ? "copied" : "copyFailed";
		operation.timer = setTimeout(() => {
			if (this.copying !== operation) return;
			this.copying = undefined;
			this.options.tui.requestRender();
		}, 2000);
		operation.timer.unref?.();
		this.options.tui.requestRender();
	}

	private activate(action: Action): void {
		this.tab = undefined;
		if (action === "close") return this.collapse();
		if (this.decision) {
			if (action === "confirm" || action === "cancel") this.decision.finish(action === "confirm");
			return;
		}
		if (action === "refresh") void this.refresh();
		if (action === "copy") void this.copy();
		if (action === "send" && this.chat.send()) {
			this.composer = undefined;
			this.viewport.bottom();
		}
	}

	private editor(): Composer {
		const { draft } = this.state;
		// Restoring an oversized question or changing generations must not leave
		// an undo route into a discarded conversation.
		if (!this.composer || this.composer.text !== draft) {
			this.composer = new Composer(this.options.tui, this.options.theme, draft);
		}
		this.composer.focused = this.focused && !this.tab && !this.decision;
		return this.composer;
	}

	handleInput(data: string): void {
		if (!this.focused || !this.state.open) return;
		if (!this.fits()) return this.tooSmall();
		// A finished answer can invalidate a confirmation between paint and
		// Enter. Never deliver the old dialog's key to a newly exposed draft.
		if (this.paintedDecision !== this.decision) return;
		const keys = getKeybindings();
		const tab = keys.matches(data, "tui.input.tab");
		const reverse = matchesKey(data, Key.shift("tab"));
		const escape = matchesKey(data, Key.escape);
		if (this.decision) {
			if (escape) this.decision.finish(false);
			else if (tab || reverse || matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
				this.decision.accept = !this.decision.accept;
			} else if (keys.matches(data, "tui.select.confirm")) this.decision.finish(this.decision.accept);
			else this.viewport.navigate(data);
			return;
		}
		if (escape) return this.chat.escape();
		if (keys.matches(data, "tui.input.copy")) return void this.copy();
		if (this.viewport.navigate(data)) return;
		if (tab || reverse) {
			const controls: (Action | undefined)[] = [undefined, "refresh", "close", "copy", "send"];
			const index = controls.indexOf(this.tab);
			this.tab = controls[(index + (reverse ? -1 : 1) + controls.length) % controls.length];
			return;
		}
		if (this.tab && (keys.matches(data, "tui.select.confirm") || matchesKey(data, Key.space))) {
			return this.activate(this.tab);
		}
		this.tab = undefined;
		if (this.state.background !== "ready") return;
		this.viewport.clear();
		const previous = this.state.generating;
		this.editor().input(data, this.chat);
		if (!previous && this.state.generating) this.viewport.bottom();
	}

	private clearGesture(): void {
		this.dragging = false;
		this.pressed = undefined;
		this.hits = [];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		// Consume all events over the panel, including right clicks and drags
		// across links. Never ask Pi to refocus a component after it closes.
		const handled = { handled: true };
		if (!this.state.open || !this.focused) return handled;
		if (!this.fits()) { this.tooSmall(); return handled; }
		const { x, y, type } = event;
		if (type === "wheel") {
			this.viewport.scroll(event.wheelDelta ?? 0);
			return handled;
		}
		if (event.button !== "left") return handled;
		const hit = this.hits.find(item => y === item.row && x >= item.left && x < item.right);
		const column = x - 2;
		const row = y - 2;
		const inBody = row >= 0 && row < this.bodyHeight && column >= 0 && column < this.width;
		if (type === "press") {
			this.pressed = hit;
			this.dragging = inBody;
			if (inBody) this.viewport.start(column, row);
			return { handled: true, capture: true };
		}
		if (this.dragging && type === "drag") this.viewport.drag(column, row);
		if (type === "release" && this.dragging) {
			this.dragging = false;
			if (this.options.copyOnSelect) void this.copy(true);
			return { handled: true, render: true };
		}
		if (type === "click") {
			const pressed = this.pressed;
			this.pressed = undefined;
			if (hit && hit.action === pressed?.action) this.activate(hit.action);
			else if (!this.decision && !hit) {
				this.tab = undefined;
				this.viewport.clear();
				const editorRow = row - this.bodyHeight;
				if (editorRow > 0 && editorRow < this.editorHeight - 1) {
					this.editor().click(event, this.width, editorRow, column);
				}
			}
		}
		return handled;
	}

	private toolbar(row: number, title: string, actions: Action[]): string {
		const { theme, label } = this.options;
		const active = this.decision ? (this.decision.accept ? "confirm" : "cancel") : this.tab;
		const limit = Math.floor((this.width - 3) / actions.length);
		const buttons = actions.map(action => `[ ${truncateToWidth(label(action), limit - 4)} ]`);
		const left = this.width - visibleWidth(buttons.join(" "));
		const caption = truncateToWidth(title, left - 1);
		let line = caption + " ".repeat(left - visibleWidth(caption));
		for (const [i, action] of actions.entries()) {
			const x = 2 + visibleWidth(line);
			this.hits.push({ action, row, left: x, right: x + visibleWidth(buttons[i]) });
			line += action === active ? theme.bold(theme.fg("accent", buttons[i])) : theme.fg("text", buttons[i]);
			if (i < actions.length - 1) line += " ";
		}
		return line;
	}

	/** Reuse the frame rows to keep the viewport and button hit boxes fixed.
	 * A transient clipboard result must never cover a retained-context warning. */
	private edge(width: number, feedback?: Feedback): string {
		if (!feedback) return box.line(width);
		const text = this.options.label(feedback);
		const caption = visibleWidth(text) + 2 <= width ? ` ${text} ` : truncateToWidth(text, width);
		const spare = width - visibleWidth(caption);
		const left = Math.floor(spare / 2);
		const color = feedback === "copied" ? "success" : "warning";
		return box.line(left) + this.options.theme.fg(color, caption) + box.line(spare - left);
	}

	render(width: number): string[] {
		if (!this.state.open) return [];
		if (!this.fits() || width < 30) { this.tooSmall(); return []; }
		const { tui, theme, label } = this.options;
		const height = Math.min(tui.terminal.rows - 2, Math.ceil(tui.terminal.rows * 0.88));
		this.width = width - 4;
		this.paintedDecision = this.decision;
		this.hits = [];
		const frame = (text: string) => theme.fg(box.color, text);
		const side = frame(box.side);
		const line = (value: string) => {
			const body = truncateToWidth(value, this.width, "");
			return `${side} ${body}\x1b[0m${" ".repeat(this.width - visibleWidth(body))} ${side}`;
		};
		const ready = this.state.background === "ready";
		const editor = this.decision
			? wrapTextWithAnsi(theme.fg("warning", label("confirmRefresh")), this.width).slice(0, height - 5)
			: ready ? this.editor().render(this.width, Math.max(3, Math.floor(height / 3))) : [];
		this.editorHeight = editor.length;
		this.bodyHeight = height - 4 - editor.length;
		const rows = this.transcript.render(this.state, this.width);
		const hint = ready ? "empty" : this.state.background === "loading" ? "loading" : "unavailable";
		const body = this.viewport.render(rows.length ? rows : wrapTextWithAnsi(theme.fg("muted", label(hint)), this.width),
			this.width, this.bodyHeight);
		const progress = this.refreshing?.visible && !this.decision
			? label("loading")
			: this.state.generating ? label("generating") : "";
		const status = [this.viewport.position, progress].filter(Boolean).join(" · ");
		return [
			frame(box.top(this.edge(width - 2, this.refreshFailed ? "refreshFailed" : undefined))),
			line(this.toolbar(1, theme.bold(label("title")), this.decision ? ["close"] : ["refresh", "close"])),
			...body.map(line),
			...editor.map(line),
			line(this.toolbar(height - 2, theme.fg("muted", status), this.decision ? ["cancel", "confirm"] : ["copy", "send"])),
			frame(box.bottom(this.edge(width - 2, this.copying?.result))),
		];
	}
}
