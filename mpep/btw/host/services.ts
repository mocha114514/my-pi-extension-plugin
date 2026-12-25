import {
	AssistantMessageComponent,
	CompactionSummaryMessageComponent,
	getMarkdownTheme,
	UserMessageComponent,
	type ExtensionContext,
	type MarkdownTransformer,
} from "@earendil-works/pi-coding-agent";
import { Container, TuiAltScreen, type MarkdownTheme, type TUI } from "@earendil-works/pi-tui";
import type { BtwServices } from "./host.ts";

const BRIDGE = "mpep-btw-display";

/** Pi supplies the stable renderer reference synchronously to widget factories.
 * As in path-links, remove this probe immediately. Only the panel stays mounted. */
function rendererReference(ui: ExtensionContext["ui"]): TUI | undefined {
	let reference: TUI | undefined;
	ui.setWidget(BRIDGE, tui => {
		reference = tui;
		return { render: () => [], invalidate() {} };
	});
	ui.setWidget(BRIDGE, undefined);
	return reference;
}

/** Pi 1.11 gives each transcript message the live Markdown theme and the
 * runner's ordered, surface-filtered transformers (including Mermaid). The
 * extension API can register but not enumerate these. Look up presentation
 * only, never message contents, and never retain a row across a UI rebuild. */
function presentation(tui: TUI | undefined) {
	const document = tui?.children[0];
	const chat = document instanceof Container ? document.children.at(-1) : undefined;
	if (!(chat instanceof Container)) return;
	return chat.children.findLast(row =>
		row instanceof AssistantMessageComponent || row instanceof UserMessageComponent ||
		row instanceof CompactionSummaryMessageComponent,
	);
}

export function services(ctx: ExtensionContext): Omit<BtwServices, "capture"> {
	const tui = rendererReference(ctx.ui);
	return {
		get copyOnSelect() {
			const renderer = tui?.valueOf();
			return renderer instanceof TuiAltScreen && renderer.getCopyOnSelect();
		},
		async copy(text) {
			const renderer = tui?.valueOf();
			if (!(renderer instanceof TuiAltScreen)) return false;
			// This is the host's text sink, NOT copyActiveSelectionToClipboard:
			// that would copy the main viewport's selection instead of ours.
			const sink = Reflect.get(renderer, "copySelection");
			return typeof sink === "function" && await sink.call(renderer, text) === true;
		},
		markdownTheme() {
			const row = presentation(tui);
			const theme: MarkdownTheme | undefined = row && Reflect.get(row, "markdownTheme");
			return theme ?? getMarkdownTheme();
		},
		get transformers(): readonly MarkdownTransformer[] | undefined {
			const row = presentation(tui);
			const transforms = row && Reflect.get(row, "markdownTransformers");
			return Array.isArray(transforms) ? transforms : undefined;
		},
	};
}
