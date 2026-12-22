import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type TUI } from "@earendil-works/pi-tui";
import { isPluginEnabled } from "../manager/preferences.ts";
import { patchSelectionCopy } from "./copy.ts";
import { installEditorPathChips } from "./editor.ts";
import { installPathLinkInteraction } from "./interaction.ts";
import { installMarkdownLinkColor } from "./link-color.ts";
import { transformPathMarkdown } from "./paths.ts";

const PLUGIN_ID = "path-links";
const BRIDGE = "path-links-bridge";
const SLOT = Symbol.for("mpep.path-links.dispose");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export default function pathLinks(pi: ExtensionAPI): void {
	if (!isPluginEnabled(PLUGIN_ID)) return;

	installations[SLOT]?.();
	let theme: () => Pick<Theme, "fg"> = () => ({ fg: (_key, text) => text });
	const disposeCopy = patchSelectionCopy();
	const disposeEditor = installEditorPathChips(() => theme());
	let interaction: ReturnType<typeof installPathLinkInteraction> | undefined;
	let renderer: TUI | undefined;
	const fullscreen = () => !!renderer && !!interaction?.attach(renderer);
	const disposeLinkColor = installMarkdownLinkColor({ fullscreen });
	let active = true;

	pi.registerMarkdownTransformer((markdown, context) => {
		if (!active || context.messageType === "assistant-thinking") return markdown;
		if (!getCapabilities().hyperlinks) return markdown;
		// The widget supplies Pi's stable reference, which follows renderer switches.
		// Emit a private href only once an opener is attached to the current renderer.
		const mode = fullscreen() ? "fullscreen" : "regular";
		return transformPathMarkdown(markdown, mode);
	});

	const dispose = () => {
		if (!active) return;
		active = false;
		interaction?.dispose();
		interaction = undefined;
		renderer = undefined;
		disposeEditor();
		disposeCopy();
		disposeLinkColor();
		if (installations[SLOT] === dispose) delete installations[SLOT];
	};
	installations[SLOT] = dispose;

	pi.on("session_start", (_event, ctx) => {
		if (!active) return;
		interaction?.dispose();
		interaction = undefined;
		renderer = undefined;
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		theme = () => ctx.ui.theme;
		interaction = installPathLinkInteraction({
			theme: () => ctx.ui.theme,
			cwd: () => ctx.sessionManager.getCwd(),
		});
		ctx.ui.setWidget(BRIDGE, (tui) => {
			renderer = tui;
			interaction?.attach(tui);
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget(BRIDGE, undefined);
	});
	pi.on("session_shutdown", dispose);
}
