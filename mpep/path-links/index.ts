import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type TUI, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
import { patchSelectionCopy } from "./copy.ts";
import { installEditorPathChips } from "./editor.ts";
import { installPathLinkInteraction } from "./interaction.ts";
import { installMarkdownLinkColor } from "./link-color.ts";
import { transformPathMarkdown } from "./paths.ts";
import { installPathReading } from "./reading.ts";

const PLUGIN_ID = "path-links";
const BRIDGE = "path-links-bridge";
const SLOT = Symbol.for("mpep.path-links.mount.v1");

interface Mount {
	runner: object;
	ui: ExtensionContext["ui"];
	tui: TUI;
	terminal: TUI["terminal"];
	fullscreen(): boolean;
	dispose(): void;
}

const shared = globalThis as typeof globalThis & { [SLOT]?: Mount };

export default function pathLinks(pi: ExtensionAPI): void {
	if (!isPluginEnabled(PLUGIN_ID)) return;
	let current: Mount | undefined;
	let active = true;

	pi.registerMarkdownTransformer((markdown, context) => {
		if (!active || context.messageType === "assistant-thinking") return markdown;
		if (!getCapabilities().hyperlinks) return markdown;
		// Only a live main screen needs full addresses. Headless and unattached
		// renderers keep compact labels without enabling private file links.
		if (current?.tui.mode === "regular" && current.tui.terminal === current.terminal) {
			return transformPathMarkdown(markdown, "regular");
		}
		return transformPathMarkdown(markdown, current?.fullscreen() ? "fullscreen" : "fallback");
	});

	pi.on("session_start", (_event, ctx) => {
		// The registry facade belongs to the runner, not the factory or event.
		const runner = ctx.modelRegistry ?? ctx;
		if (current?.runner === runner) current.dispose();
		active = true;
		if (!ctx.hasUI || ctx.mode !== "tui") return;

		// Capture Pi's stable reference synchronously. Never let a delayed
		// widget callback mutate the installation or redirect the opener.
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

		// The editor, copy expander and Markdown hooks are process-wide. Retire
		// the previous CLI installation once, before installing any of them.
		shared[SLOT]?.dispose();
		const terminal = renderer.terminal;
		const session = ctx.sessionManager;
		const theme = () => ui.theme;
		const cwd = () => session.getCwd();
		const interaction = installPathLinkInteraction({ theme, cwd });
		const fullscreen = () => tui.terminal === terminal && interaction.attach(tui);
		const disposeCopy = patchSelectionCopy();
		const disposeEditor = installEditorPathChips(theme);
		const disposeLinkColor = installMarkdownLinkColor({ fullscreen });
		const disposeReading = installPathReading(tui, { cwd });
		const mount: Mount = {
			runner, ui, tui, terminal, fullscreen,
			dispose() {
				if (shared[SLOT] !== mount) return;
				delete shared[SLOT];
				current = undefined;
				active = false;
				disposeReading();
				interaction.dispose();
				disposeEditor();
				disposeCopy();
				disposeLinkColor();
			},
		};
		current = shared[SLOT] = mount;
		active = true;
		interaction.attach(tui);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const mount = current;
		if (!mount) {
			active = false;
			return;
		}
		if (mount.runner !== (ctx.modelRegistry ?? ctx) || mount.ui !== ctx.ui) return;
		if (mount.tui.terminal === mount.terminal) mount.dispose();
	});
}
