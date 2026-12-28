import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TUI, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
import { installReadingHost } from "./reading-host.ts";
import { installNavigator } from "./viewport-adapter.ts";

const BRIDGE = "turn-navigator-bridge";
const SLOT = Symbol.for("mpep.turn-navigator.mount.v1");

interface Mount {
	runner: object;
	ui: ExtensionContext["ui"];
	tui: TUI;
	terminal: TUI["terminal"];
	dispose(): void;
}

// Pi can evaluate the extension again on reload. Only a real interactive
// mount can replace the CLI's layout hook, never loading another factory.
const shared = globalThis as typeof globalThis & { [SLOT]?: Mount };

export default function turnNavigator(pi: ExtensionAPI): void {
	if (!isPluginEnabled("turn-navigator")) return;
	let current: Mount | undefined;

	pi.on("session_start", (_event, ctx) => {
		// Pi creates fresh event contexts, but one registry facade per runner.
		const runner = ctx.modelRegistry ?? ctx;
		if (current?.runner === runner) current.dispose();
		if (!ctx.hasUI || ctx.mode !== "tui") return;

		// Only a synchronous mount may take ownership. A retained factory
		// cannot install hooks or retire another renderer later.
		const ui = ctx.ui;
		let reference: TUI | undefined;
		let reading: ReturnType<typeof installReadingHost> | undefined;
		let retire: (() => void) | undefined;
		ui.setWidget(BRIDGE, tui => {
			reference = tui;
			return {
				render() {
					reading?.sync();
					return [];
				},
				invalidate() {},
				dispose() { retire?.(); },
			};
		});
		const tui = reference;
		const renderer = tui?.valueOf();
		if (!tui || !(renderer instanceof TuiAltScreen || renderer instanceof TuiMainScreen)) return;

		shared[SLOT]?.dispose();
		const navigator = installNavigator({
			theme: () => ui.theme,
			error: message => ui.notify(message, "warning"),
			// The dock may have painted before the rail had a usable index.
			availabilityChanged: () => { if (reading) tui.requestRender(); },
		});
		const mount: Mount = {
			runner, ui, tui, terminal: renderer.terminal,
			dispose() {
				if (shared[SLOT] !== mount) return;
				retire?.();
				ui.setWidget(BRIDGE, undefined);
			},
		};
		retire = () => {
			if (shared[SLOT] !== mount) return;
			delete shared[SLOT];
			current = undefined;
			reading?.dispose();
			reading = undefined;
			navigator.dispose();
		};
		current = shared[SLOT] = mount;
		navigator.attach(tui);
		// Minimal renderer-only SDK hosts can still use the mouse rail.
		if (typeof ui.onTerminalInput === "function") reading = installReadingHost(tui, ui, navigator);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const mount = current;
		if (!mount || mount.runner !== (ctx.modelRegistry ?? ctx) || mount.ui !== ctx.ui) return;
		// The stable reference follows fullscreen/regular renderer switches.
		if (mount.tui.terminal === mount.terminal) mount.dispose();
	});
}
