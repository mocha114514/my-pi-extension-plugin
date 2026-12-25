import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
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
	// A round survives a UI rebind and the quiet interval between retry attempts.
	// Only the visible animation belongs to the mounted widget.
	let round: {
		manager: ExtensionContext["sessionManager"];
		id: string;
		startTime: number;
		active: boolean;
	} | undefined;
	let mounted: { ui: ExtensionContext["ui"]; widget: CookedWidget } | undefined;

	function stopCooking() {
		if (!timer) return;
		clearInterval(timer);
		timer = null;
		mounted?.ui.setWorkingIndicator();
		mounted?.ui.setWorkingMessage();
	}

	function unmount() {
		if (!mounted) return;
		const { ui, widget } = mounted;
		widget.dispose();
		ui.setWidget(WIDGET_KEY, undefined);
	}

	function dispose() {
		round = undefined;
		unmount();
	}

	function mount(ctx: ExtensionContext) {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const { ui, sessionManager } = ctx;
		ui.setWidget(WIDGET_KEY, (tui) => {
			mounts.get(tui)?.dispose();
			const widget = createCookedWidget(tui, ctx, () => round !== undefined, () => {
				unregister();
				// Pi can remove the widget before session_shutdown. A late shutdown
				// must never clear the replacement's widget or working indicator.
				if (mounts.get(tui) !== widget) return;
				mounts.delete(tui);
				stopCooking();
				mounted = undefined;
			});
			// Direct AgentSession.dispose() skips session_shutdown. Pi 1.11 invalidates
			// the runner before broadcasting cleanup, possibly to live namesakes.
			const unregister = registerSessionResourceCleanup(id => {
				if (id !== undefined && id !== sessionManager.getSessionId()) return;
				try {
					// This getter only asserts runner liveness and returns its registry.
					void ctx.modelRegistry;
					return;
				} catch {
					// The owning runner is stale. Never access its context again.
				}
				dispose();
			});
			mounted = { ui, widget };
			mounts.set(tui, widget);
			return widget;
		});
	}

	function animate() {
		if (!mounted || !round?.active) return;
		const current = round;
		stopCooking();
		const { ui, widget } = mounted;

		widget.refresh();

		ui.setWorkingIndicator({
			frames: COOKING_FRAMES.map((frame) => ui.theme.fg("accent", frame)),
			intervalMs: FRAME_INTERVAL_MS,
		});

		const updateMessage = () => {
			const cookingLabel = t("timer.cooking");
			const elapsedMs = Math.max(0, Date.now() - current.startTime);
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
		// bindExtensions can replay the original session_start reason. Compare
		// the manager and its captured ID instead of inferring a switch from it.
		if (round && (round.manager !== ctx.sessionManager || round.id !== ctx.sessionManager.getSessionId())) {
			round = undefined;
		}
		unmount();
		mount(ctx);
		animate();
	});

	pi.on("message_start", (event) => {
		// Queued follow-ups/steering become a new user round when consumed, not when typed.
		if (round && event.message.role === "user") round.startTime = Date.now();
	});

	pi.on("agent_start", (_event, ctx) => {
		if (round) round.active = true;
		else {
			const manager = ctx.sessionManager;
			round = { manager, id: manager.getSessionId(), startTime: Date.now(), active: true };
		}
		animate();
	});
	pi.on("agent_end", () => {
		if (round) round.active = false;
		stopCooking();
	});
	pi.on("agent_settled", () => {
		round = undefined;
		stopCooking();
		mounted?.widget.refresh();
	});

	pi.on("session_tree", () => mounted?.widget.refresh());
	pi.on("session_compact", () => mounted?.widget.refresh());
	pi.on("session_shutdown", dispose);
}
