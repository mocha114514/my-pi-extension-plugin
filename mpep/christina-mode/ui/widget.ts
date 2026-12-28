import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { createEditorBorder, type EditorBorderHandle } from "../../shared/editor/border.ts";
import { hasPopup, popupPress } from "../../shared/exclusive-popup.ts";
import { registerInteraction, type InteractionBinding } from "../../shared/interaction/shortcuts.ts";
import type { ChristinaModePanel } from "./panel.ts";
import { createChristinaRosterHover } from "./roster-hover.ts";
import type { ChristinaRosterRow } from "../roster/types.ts";

const BORDER_WIDGET_KEY = "mpep-christina-mode-border";
const LABEL_TEXT = "Christina Mode";
const BREATH_TICK_MS = 100;
const BREATH_STEPS_PER_CYCLE = 28; // ~2.8s per full dim -> bright -> dim cycle

type Rgb = readonly [number, number, number];

/** Soft dim baseline close to muted border text so color transitions at the trough feel seamless. */
const TROUGH_RGB: Rgb = [110, 118, 130];

/** Curated luminous palette cycled randomly after every full breathing cycle. */
export const BREATH_PALETTE: readonly Rgb[] = [
	[56, 189, 248], // sky cyan
	[52, 211, 153], // mint emerald
	[167, 139, 250], // soft violet
	[251, 113, 133], // coral rose
	[251, 191, 36], // warm amber
	[96, 165, 250], // azure blue
	[45, 212, 191], // teal
	[232, 121, 249], // orchid fuchsia
];

/**
 * Pure state machine driving smooth cosine breathing brightness and trough-only
 * random color rotation (exported for direct unit verification).
 */
export class BreathingColorController {
	private phase = 0;
	private colorIndex: number;
	private readonly rng: () => number;

	constructor(rng: () => number = Math.random) {
		this.rng = rng;
		this.colorIndex = this.pickInitialIndex();
	}

	private pickInitialIndex(): number {
		return Math.floor(this.rng() * BREATH_PALETTE.length) % BREATH_PALETTE.length;
	}

	private pickNextColorIndex(previous: number): number {
		if (BREATH_PALETTE.length <= 1) return 0;
		const offset = 1 + (Math.floor(this.rng() * (BREATH_PALETTE.length - 1)) % (BREATH_PALETTE.length - 1));
		return (previous + offset) % BREATH_PALETTE.length;
	}

	getColorIndex(): number {
		return this.colorIndex;
	}

	/** Advance one frame; rotate to a new random color whenever a full cycle returns to the dark trough. */
	step(): void {
		this.phase += (2 * Math.PI) / BREATH_STEPS_PER_CYCLE;
		if (this.phase >= 2 * Math.PI) {
			this.phase %= 2 * Math.PI;
			this.colorIndex = this.pickNextColorIndex(this.colorIndex);
		}
	}

	reset(): void {
		this.phase = 0;
		this.colorIndex = this.pickNextColorIndex(this.colorIndex);
	}

	currentRgb(): Rgb {
		// Smooth cosine wave: 0 at start trough -> 1 at peak -> 0 at end trough.
		const intensity = (1 - Math.cos(this.phase)) / 2;
		const peak = BREATH_PALETTE[this.colorIndex] ?? BREATH_PALETTE[0]!;
		return [
			Math.round(TROUGH_RGB[0] + (peak[0] - TROUGH_RGB[0]) * intensity),
			Math.round(TROUGH_RGB[1] + (peak[1] - TROUGH_RGB[1]) * intensity),
			Math.round(TROUGH_RGB[2] + (peak[2] - TROUGH_RGB[2]) * intensity),
		];
	}

	render(text: string): string {
		const [r, g, b] = this.currentRgb();
		return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
	}
}

export interface ChristinaBorderBadgeOptions {
	isActive(): boolean;
	isPanelOpen(): boolean;
	readRoster(): readonly ChristinaRosterRow[];
	getPanel?(): ChristinaModePanel | undefined;
	canToggle?(): boolean;
	togglePanel(): boolean;
	onUnmount?(): void;
}

export interface ChristinaBorderBadgeHandle {
	sync(): void;
	dispose(): void;
}

/**
 * Mount the `Christina Mode` indicator on the right side of the editor's bottom
 * border. Inactive sessions render static muted text (zero timer overhead);
 * active sessions run the multi-color breathing glow and stop the timer
 * immediately upon deactivation or disposal.
 */
export function createChristinaBorderBadge(
	ctx: ExtensionContext,
	options: ChristinaBorderBadgeOptions,
): ChristinaBorderBadgeHandle | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;

	let tui: TUI | undefined;
	let border: EditorBorderHandle | undefined;
	let binding: InteractionBinding | undefined;
	let paintedLabel = LABEL_TEXT;
	let hover: ReturnType<typeof createChristinaRosterHover>;
	let hoverRenderer: TUI | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let disposed = false;
	const breather = new BreathingColorController();

	const stopTimer = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	};

	const syncTimer = () => {
		if (disposed || !options.isActive()) {
			stopTimer();
			return;
		}
		if (timer) return;
		breather.reset();
		timer = setInterval(() => {
			if (disposed || !options.isActive()) {
				stopTimer();
				return;
			}
			breather.step();
			tui?.requestRender();
		}, BREATH_TICK_MS);
		timer.unref?.();
	};

	const renderLabel = (): string => {
		// Hover must hit the same cells as the last painted border, including
		// the optional suffix. Focus or hint settings can change between frames.
		paintedLabel = binding?.label(LABEL_TEXT) ?? LABEL_TEXT;
		return options.isActive()
			? breather.render(paintedLabel)
			: ctx.ui.theme.fg(options.isPanelOpen() ? "accent" : "muted", paintedLabel);
	};

	const syncHover = (host: TUI) => {
		if (disposed || tui !== host) return;
		// /settings can swap renderers behind the same widget TUI facade.
		// The mouse tap and any preview belong to the concrete renderer.
		const renderer = host.valueOf() as TUI;
		if (renderer !== hoverRenderer) {
			hover?.dispose(false);
			hoverRenderer = renderer;
			hover = createChristinaRosterHover(renderer, {
				label: () => paintedLabel,
				isActive: () => options.isActive(),
				isPanelOpen: () => options.isPanelOpen() || hasPopup(host),
				isCurrentRenderer: () => tui === host && host.valueOf() === renderer,
				readRoster: () => options.readRoster(),
				theme: () => ctx.ui.theme,
			});
		}
		hover?.sync();
	};

	const cleanup = () => {
		if (disposed) return;
		disposed = true;
		stopTimer();
		binding?.dispose();
		border?.dispose();
		// A painted preview belongs to its concrete renderer, not the current facade.
		hover?.dispose();
		tui = undefined;
		options.onUnmount?.();
	};

	const mount = (host: TUI) => {
		if (disposed) return { render: () => [], invalidate() {} };
		binding?.dispose();
		hover?.dispose(false);
		hover = undefined;
		hoverRenderer = undefined;
		border?.dispose();
		tui = host;
		const mountedBorder = createEditorBorder(host, {
			position: "bottom-right",
			label: renderLabel,
			captureClick: () => popupPress(host),
			onClick: () => {
				if (!disposed && border === mountedBorder) options.togglePanel();
			},
		});
		border = mountedBorder;
		binding = registerInteraction(host, ctx.ui, "christina", {
			getEditor: mountedBorder.getEditor,
			getPanel: options.getPanel,
			allowSwitch: () => options.getPanel?.()?.acceptsShortcut === true,
			canHandle: source => !disposed && border === mountedBorder &&
				(source === "panel" || !!mountedBorder.getEditor()) &&
				options.getPanel?.()?.acceptsShortcut !== false && options.canToggle?.() !== false,
			onKey: () => options.togglePanel(),
		});
		mountedBorder.sync();
		syncHover(host);
		syncTimer();
		return {
			render: () => {
				if (disposed || border !== mountedBorder) return [];
				mountedBorder.sync();
				syncHover(host);
				return [];
			},
			invalidate() {},
			dispose() {
				if (border === mountedBorder) cleanup();
			},
		};
	};

	try {
		ctx.ui.setWidget(BORDER_WIDGET_KEY, mount);
	} catch (error) {
		// A host can fail after running the factory but before retaining its
		// disposable. Do not strand a listener or remove a replacement widget.
		cleanup();
		throw error;
	}

	return {
		sync() {
			if (disposed) return;
			border?.sync();
			if (tui) syncHover(tui);
			syncTimer();
			tui?.requestRender();
		},
		dispose() {
			if (disposed) return;
			cleanup();
			ctx.ui.setWidget(BORDER_WIDGET_KEY, undefined);
		},
	};
}
