import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TUI, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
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

		// Pi mounts widgets synchronously. A retained factory can only write
		// this local, never attach to or take down a later session.
		const ui = ctx.ui;
		let reference: TUI | undefined;
		ui.setWidget(BRIDGE, tui => {
			reference = tui;
			return { render: () => [], invalidate() {} };
		});
		ui.setWidget(BRIDGE, undefined);
		const tui = reference;
		const renderer = tui?.valueOf();
		if (!tui || !(renderer instanceof TuiAltScreen || renderer instanceof TuiMainScreen)) return;

		shared[SLOT]?.dispose();
		const navigator = installNavigator({
			theme: () => ui.theme,
			error: message => ui.notify(message, "warning"),
		});
		const mount: Mount = {
			runner, ui, tui, terminal: renderer.terminal,
			dispose() {
				if (shared[SLOT] !== mount) return;
				delete shared[SLOT];
				current = undefined;
				navigator.dispose();
			},
		};
		current = shared[SLOT] = mount;
		navigator.attach(tui);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const mount = current;
		if (!mount || mount.runner !== (ctx.modelRegistry ?? ctx) || mount.ui !== ctx.ui) return;
		// The stable reference follows fullscreen/regular renderer switches.
		if (mount.tui.terminal === mount.terminal) mount.dispose();
	});
}
