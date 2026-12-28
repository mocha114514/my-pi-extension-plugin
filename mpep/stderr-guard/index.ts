// Stderr Guard: Intercepts raw stderr writes to prevent TUI tearing,
// displays top-right transient toast alerts, and provides a scrollable log modal.

import * as ai from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getMainEditor } from "../shared/editor/border.ts";
import { t } from "../shared/i18n/index.ts";
import { registerInteraction } from "../shared/interaction/shortcuts.ts";
import { StderrLogBuffer } from "./buffer.ts";
import { installStderrInterceptor } from "./interceptor.ts";
import { showStderrModal } from "./modal.ts";
import { type OverlayOwner, reclaimStaleOverlays } from "./overlay.ts";

const BRIDGE_WIDGET_KEY = "mpep.stderr-guard.tui-bridge";

interface Binding {
	ui: ExtensionContext["ui"];
	buffer: StderrLogBuffer;
	open?: () => void;
	release?: () => void;
}

// Pi 1.11 creates fresh event contexts but one model registry per runner.
// Direct AgentSession.dispose() invalidates this getter without sending shutdown.
function runnerOf(ctx: ExtensionContext): object | undefined {
	try {
		return ctx.modelRegistry ?? ctx;
	} catch {
		return undefined;
	}
}

export default function stderrGuard(pi: ExtensionAPI): void {
	if (!isPluginEnabled("stderr-guard")) return;

	const bindings = new WeakMap<object, Binding>();
	pi.on("session_start", (_event, ctx) => {
		const runner = runnerOf(ctx);
		if (!runner) return;
		const previous = bindings.get(runner);
		const ui = ctx.ui;
		const buffer = new StderrLogBuffer();
		const binding: Binding = { ui, buffer };
		bindings.set(runner, binding);
		previous?.release?.();
		if (!ctx.hasUI || ctx.mode !== "tui") return;

		let uninstall: (() => void) | undefined;
		let unregisterCleanup: (() => void) | undefined;
		const owner: OverlayOwner = {
			// A normal rebind can still hide its own handles; an invalid runner cannot.
			isRunnerActive: () => runnerOf(ctx) === runner,
			ensureCurrent() {
				if (!binding.release) return false;
				if (bindings.get(runner) === binding) {
					if (owner.isRunnerActive() && ctx.ui === ui) return true;
					bindings.delete(runner);
				}
				binding.release();
				return false;
			},
		};
		const release = () => {
			if (!binding.release) return;
			binding.release = undefined;
			binding.open = undefined;
			owner.interaction?.dispose();
			owner.interaction = undefined;
			unregisterCleanup?.();
			uninstall?.();
			owner.modal?.dispose();
		};
		binding.release = release;

		// Pi mounts widgets synchronously. A retained factory must never reclaim stderr.
		let pending = true;
		ui.setWidget(BRIDGE_WIDGET_KEY, (tui) => {
			const empty = { render: () => [], invalidate() {} };
			if (!pending || !owner.ensureCurrent()) return empty;
			pending = false;
			const getTheme = () => ui.theme;
			binding.open = () => showStderrModal(tui, buffer, getTheme, owner, "command");

			// The zero-row bridge outlives every toast, including an empty log.
			owner.interaction = registerInteraction(tui, ui, "stderr", {
				getEditor: () => getMainEditor(tui),
				getPanel: () => owner.modal,
				allowSwitch: () => true,
				// The router already verified the editor for a direct press.
				canHandle: source => source !== "peer" || !!getMainEditor(tui),
				onKey(source) {
					if (!owner.ensureCurrent()) return false;
					const modal = owner.modal;
					if (source === "panel") {
						if (!modal) return false;
						modal.dispose();
						return true;
					}
					if (modal) {
						// Clicking back into the editor need not reset the reader's position.
						tui.setFocus(modal);
						return modal.focused;
					}
					return showStderrModal(tui, buffer, getTheme, owner, "shortcut");
				},
			});

			uninstall = installStderrInterceptor(() => tui, buffer, getTheme, undefined, owner);
			// Direct SDK disposal skips session_shutdown. Pi invalidates the runner
			// before broadcasting the manager's current ID, which live runners can share.
			const manager = ctx.sessionManager;
			unregisterCleanup = ai.registerSessionResourceCleanup?.(id => {
				if (bindings.get(runner) !== binding) return;
				if (id !== undefined && id !== manager.getSessionId()) return;
				if (runnerOf(ctx) !== undefined) return;
				bindings.delete(runner);
				release();
			});
			reclaimStaleOverlays(tui, owner);
			return { ...empty, dispose: release };
		}, { placement: "belowEditor" });
		pending = false;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const runner = runnerOf(ctx);
		if (!runner) return;
		const binding = bindings.get(runner);
		if (!binding || binding.ui !== ctx.ui) return;
		bindings.delete(runner);
		binding.release?.();
	});

	pi.registerCommand("m-stderr", {
		description: t("stderr.commandDesc"),
		handler: async (_args, ctx) => {
			const runner = runnerOf(ctx);
			if (!runner) return;
			const binding = bindings.get(runner);
			if (binding && binding.ui !== ctx.ui) return;
			if (ctx.hasUI && binding?.open) binding.open();
			else ctx.ui.notify(binding?.buffer.toPlainText() || t("stderr.empty"), "info");
		},
	});
}
