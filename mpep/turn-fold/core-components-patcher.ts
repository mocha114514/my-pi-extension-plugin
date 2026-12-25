import { t } from "../shared/i18n/index.ts";
import {
	CompactionSummaryMessageComponent,
	type MarkdownTransformContext,
	type MarkdownTransformer,
} from "@earendil-works/pi-coding-agent";
import {
	type Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { transformMarkdown } from "./view/markdown-transform.ts";
import { installFoldSelection } from "./selection/adapter.ts";
import { disclosureHit } from "./selection/gestures.ts";
import { markFoldChange } from "./state/fold-change.ts";
import { installActivityComponents } from "./view/activity-components.ts";
import { installLiveSettings } from "./view/live-settings.ts";
import { installCompactionPlacement } from "./compaction/placement.ts";
import { isCompactionDoubleClick, isPaddedLineBlank } from "./view/mouse-interaction-handler.ts";
import { safeThemeBold, safeThemeFg } from "./view/summary-preview-renderer.ts";

// Pi does not expose its summary renderer or createMarkdownTransform helper.
interface CompactionInternals extends Container {
	paddingX: number;
	paddingY: number;
	bgFn: ((text: string) => string) | undefined;
	message: ConstructorParameters<typeof CompactionSummaryMessageComponent>[0];
	expanded: boolean;
	markdownTheme: MarkdownTheme;
	markdownTransformers: readonly MarkdownTransformer[];
	messageId?: string;
	timestamp?: string;
	setExpanded(expanded: boolean): void;
	updateDisplay(): void;
}

function transformSummary(component: CompactionInternals, markdown: string, availableWidth: number): string {
	const context: MarkdownTransformContext = {
		messageType: "summary",
		isStreaming: false,
		availableWidth,
		messageId: component.messageId,
		timestamp: component.timestamp,
	};
	return transformMarkdown(component.markdownTransformers, markdown, context);
}

const patchSlot = Symbol.for("mpep.turn-fold.patches");
const patches = globalThis as unknown as Record<symbol, (() => void) | undefined>;
export function applyPatches(): () => void {
	patches[patchSlot]?.();
	const disposeActivity = installActivityComponents();
	const disposePlacement = installCompactionPlacement();
	const disposeSettings = installLiveSettings();
	const disposeSelection = installFoldSelection();
	const compactionPrototype = CompactionSummaryMessageComponent.prototype as unknown as CompactionInternals;
	const originalCompaction = compactionPrototype.updateDisplay;
	const originalMouse = compactionPrototype.handleMouse;
	const previousExpansion = new WeakMap<CompactionInternals, boolean>();
	// ── Hook into CompactionSummaryMessageComponent: colorless single-line collapse/expand for compaction events ──
	compactionPrototype.updateDisplay = function () {
		this.paddingX = 0;
		this.paddingY = 0;
		this.bgFn = undefined;
		this.clear();

		const message = this.message;
		const tokenStr = message?.tokensBefore != null ? message.tokensBefore.toLocaleString() : "...";

		const title = safeThemeFg("toolTitle", safeThemeBold(t("activity.compaction")));
		const count = safeThemeFg("accent", t("activity.tokens", { count: tokenStr }));
		const hint = safeThemeFg("muted", t("activity.expandHint"));
		const summaryLine = `${title} • ${count}${hint}`;

		const isExpanded = this.expanded;
		if (previousExpansion.has(this) && previousExpansion.get(this) !== isExpanded) markFoldChange();
		previousExpansion.set(this, isExpanded);

		const headerRegion = new MouseRegion(new Text(summaryLine, 0, 0), (event) => {
			if (event?.button === "left") {
				if (event.type === "press") return disclosureHit();
				if (event.type === "click") {
					if (isCompactionDoubleClick(this, event)) this.setExpanded(!isExpanded);
					return disclosureHit();
				}
			}
			return undefined;
		});
		this.addChild(headerRegion);
		if (isExpanded) {
			this.addChild(new Spacer(1));

			const summary = message?.summary || "";
			const header = t("activity.compacted", { count: tokenStr });
			const mdComp = new Markdown(
				summary,
				0,
				0,
				this.markdownTheme,
				{ color: (text: string) => safeThemeFg("customMessageText", text) },
				// Transformers see the summary only; the localized heading is presentation.
				{ transform: (markdown, width) => header + transformSummary(this, markdown, width) },
			);
			const mdRegion = new MouseRegion(mdComp, (event) => {
				if (event?.button !== "left") return undefined;
				const line = mdComp.render(event.width || 80)[event.y] ?? "";
				if (!isPaddedLineBlank(line, event.x)) return undefined;
				if (event.type === "press") return disclosureHit();
				if (event.type === "click") {
					if (isCompactionDoubleClick(this, event)) this.setExpanded(false);
					return disclosureHit();
				}
				return undefined;
			});
			this.addChild(mdRegion);
		}
	};
	compactionPrototype.handleMouse = function (this: CompactionInternals, event: TuiMouseEvent) {
		const result = originalMouse?.call(this, event);
		if (result) return result;
		if (!this.expanded || event.button !== "left") return undefined;
		const line = this.render(event.width)[event.y] ?? "";
		if (!isPaddedLineBlank(line, event.x)) return undefined;
		const target = {
			component: this,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		};
		if (event.type === "press") return { ...disclosureHit(), target };
		if (event.type === "click") {
			if (isCompactionDoubleClick(this, event)) this.setExpanded(false);
			return { handled: true, target };
		}
		return undefined;
	};
	const installedCompaction = compactionPrototype.updateDisplay;
	const installedMouse = compactionPrototype.handleMouse;
	const dispose = () => {
		disposeSelection();
		disposeSettings();
		disposeActivity();
		disposePlacement();
		if (compactionPrototype.updateDisplay === installedCompaction)
			compactionPrototype.updateDisplay = originalCompaction;
		if (compactionPrototype.handleMouse === installedMouse) compactionPrototype.handleMouse = originalMouse;
		if (patches[patchSlot] === dispose) delete patches[patchSlot];
	};
	patches[patchSlot] = dispose;
	return dispose;
}
