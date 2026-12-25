import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { formatElapsed } from "./history.ts";
import { createCookedWidget } from "./widget.ts";
import { t } from "../shared/i18n/index.ts";
import { isPluginEnabled } from "../manager/preferences.ts";

const COOKING_FRAMES = [".", ".", "·", "·", "∘", "∘", "°", "o", "o", "O", "O"];
const FRAME_INTERVAL_MS = 120;
const SHIMMER_INTERVAL_MS = 80;
const WIDGET_KEY = "cooked-duration";
// Pi can load independent runtimes in one process. Only a new mount on the
// same stable TUI reference may retire a previous installation across reloads.
type CookedWidget = ReturnType<typeof createCookedWidget>;
const SLOT = Symbol.for("mpep.cooking-timer.mounts.v1");
const shared = globalThis as typeof globalThis & { [SLOT]?: WeakMap<TUI, CookedWidget> };
const mounts = shared[SLOT] ??= new WeakMap<TUI, CookedWidget>();

export default function (pi: ExtensionAPI) {
	if (!isPluginEnabled("cooking-timer")) return;
	let timer: ReturnType<typeof setInterval> | null = null;
	let startTime = 0;
	let working = false;
	let mounted: { ui: ExtensionContext["ui"]; widget: CookedWidget } | undefined;

	function stopCooking() {
		if (!timer) return;
		clearInterval(timer);
		timer = null;
		mounted?.ui.setWorkingIndicator();
		mounted?.ui.setWorkingMessage();
	}

	function dispose() {
		if (!mounted) return;
		const { ui, widget } = mounted;
		widget.dispose();
		ui.setWidget(WIDGET_KEY, undefined);
	}

	function mount(ctx: ExtensionContext) {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const ui = ctx.ui;
		ui.setWidget(WIDGET_KEY, (tui) => {
			mounts.get(tui)?.dispose();
			const widget = createCookedWidget(tui, ctx, () => working, () => {
				// Pi can remove the widget before session_shutdown. A late shutdown
				// must never clear the replacement's widget or working indicator.
				if (mounts.get(tui) !== widget) return;
				mounts.delete(tui);
				stopCooking();
				working = false;
				mounted = undefined;
			});
			mounted = { ui, widget };
			mounts.set(tui, widget);
			return widget;
		});
	}

	function startCooking() {
		if (!mounted) return;
		stopCooking();
		const { ui, widget } = mounted;

		// Retries can emit another agent_start before agent_settled. Keep that round's clock.
		if (!working) startTime = Date.now();
		working = true;
		widget.refresh();

		ui.setWorkingIndicator({
			frames: COOKING_FRAMES.map((frame) => ui.theme.fg("accent", frame)),
			intervalMs: FRAME_INTERVAL_MS,
		});

		const updateMessage = () => {
			const cookingLabel = t("timer.cooking");
			const elapsedMs = Math.max(0, Date.now() - startTime);
			// Let the highlight enter and leave the word before starting the next sweep.
			const highlight = Math.floor(elapsedMs / SHIMMER_INTERVAL_MS) % (cookingLabel.length + 5) - 2;
			const theme = ui.theme;
			const label = [...cookingLabel]
				.map((letter, index) => {
					const distance = Math.abs(index - highlight);
					// Keep the sweep neutral regardless of the theme's accent and text colors.
					const brightness = distance === 0 ? 255 : distance === 1 ? 208 : 128;
					return `\x1b[38;2;${brightness};${brightness};${brightness}m${letter}\x1b[39m`;
				})
				.join("");
			ui.setWorkingMessage(`${label} ${theme.fg("muted", formatElapsed(Math.floor(elapsedMs / 1000)))}`);
		};
		updateMessage();
		timer = setInterval(updateMessage, SHIMMER_INTERVAL_MS);
		timer.unref();
	}

	pi.on("session_start", (_event, ctx) => {
		dispose();
		mount(ctx);
	});

	pi.on("message_start", (event) => {
		// Queued follow-ups/steering become a new user round when consumed, not when typed.
		if (working && event.message.role === "user") startTime = Date.now();
	});

	pi.on("agent_start", startCooking);
	pi.on("agent_end", stopCooking);
	pi.on("agent_settled", () => {
		working = false;
		stopCooking();
		mounted?.widget.refresh();
	});

	pi.on("session_tree", () => mounted?.widget.refresh());
	pi.on("session_compact", () => mounted?.widget.refresh());
	pi.on("session_shutdown", dispose);
}
