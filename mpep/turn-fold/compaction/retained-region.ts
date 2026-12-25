import { markFoldChange } from "../state/fold-change.ts";
import { disclosureHit } from "../selection/gestures.ts";
import { CompactionSummaryMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, type Container, MouseRegion, type TuiMouseEvent, truncateToWidth } from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n/index.ts";
import { getLatestTheme } from "../view/summary-preview-renderer.ts";

/**
 * Retained region: after a compaction, Pi re-renders only the kept tail, the
 * compaction banner, and whatever follows. The first session render captures
 * where the kept entries start, after any pre-existing warnings or notice.
 *
 * Membership is positional, not identity-based: user messages carry no stable
 * id (two consecutive "继续" are indistinguishable by text), so instead of
 * tagging entries we gate the render() of every container child that sits in
 * the kept interval. pi-tui derives mouse hit-testing heights from the same
 * child.render() calls, so a gated child reporting zero lines stays consistent
 * for both painting and clicks.
 */

interface RegionState {
	expanded: boolean;
}

const gated = new WeakMap<Component, { region: RegionState; render: Component["render"] }>();
const regions = new WeakMap<Component, RegionState>();
/** Marks our header so re-installs can remove a stale copy before re-adding. */
const headerMarker = Symbol("mpep.turn-fold.retained-region-header");

function isRegionHeader(component: Component): boolean {
	return (component as unknown as Record<symbol, unknown>)[headerMarker] === true;
}

/** Collapse a region child to zero lines while the region is folded. */
function gateChild(child: Component, region: RegionState): void {
	const existing = gated.get(child);
	if (existing) {
		existing.region = region;
		return;
	}
	const original = { region, render: child.render };
	gated.set(child, original);
	child.render = (width) => (original.region.expanded ? original.render.call(child, width) : []);
}

/** A notice inserted by a live settings change belongs to the same retained interval as its source. */
export function inheritRetainedRegion(source: Component, children: readonly Component[]): void {
	const region = gated.get(source)?.region;
	if (!region) return;
	for (const child of children) gateChild(child, region);
}

function createRegionHeader(region: RegionState, refresh: () => void): Component & { setExpanded: (expanded: boolean) => void } {
	// Same double-click cadence as process fold headers (see ../view/process-fold-components.ts).
	let lastClick = 0;
	const body = new MouseRegion(
		{
			render(width) {
				const theme = getLatestTheme();
				const label = `${region.expanded ? "▼" : "▶"} ${t("activity.retainedContent")}`;
				const hint = theme.fg("muted", t("activity.expandHint"));
				return [truncateToWidth(theme.fg("toolTitle", theme.bold(label)) + hint, Math.max(1, width), "")];
			},
			invalidate() {},
		},
		(event: TuiMouseEvent) => {
			if (event.button !== "left") return;
			if (event.type === "press") return disclosureHit();
			if (event.type === "click") {
				const now = Date.now();
				const twice = (event.clickCount ?? 0) >= 2 || now - lastClick < 450;
				lastClick = twice ? 0 : now;
				if (twice) {
					markFoldChange();
					region.expanded = !region.expanded;
					refresh();
				}
				return disclosureHit();
			}
			return;
		},
	);
	const header = {
		render: (width: number) => body.render(width),
		invalidate: () => body.invalidate(),
		handleMouse: (event: TuiMouseEvent) => body.handleMouse(event),
		// Pi broadcasts ctrl+o by calling setExpanded on every chat child that has one.
		setExpanded(expanded: boolean) {
			if (region.expanded === expanded) return;
			markFoldChange();
			region.expanded = expanded;
			refresh();
		},
	};
	(header as unknown as Record<symbol, unknown>)[headerMarker] = true;
	return header;
}

interface RenderHost {
	chatContainer?: Container;
	ui?: { requestRender?: () => void };
}

/**
 * Fold only the freshly rendered entries before the current compaction banner.
 * Safe to re-run after renderSessionEntries because rebuilt sessions create
 * new component instances and any stale header is spliced out first.
 */
export function installRetainedRegion(
	host: RenderHost,
	currentCutId: string | undefined,
	expanded: boolean,
	retainedStart: number,
): void {
	const container = host.chatContainer;
	if (!container) return;
	const children = container.children;
	const staleHeader = children.findIndex(isRegionHeader);
	if (staleHeader >= 0) children.splice(staleHeader, 1);

	// Replayed banners carry their entry ID. Pi appends the current live banner
	// without an ID, so search from the cut's end rather than taking the first one.
	const bannerIndex = currentCutId === undefined ? -1 : children.findLastIndex((child) => {
		if (!(child instanceof CompactionSummaryMessageComponent)) return false;
		const { messageId } = child as unknown as { messageId?: string };
		return messageId === undefined || messageId === currentCutId;
	});
	// Pi paints a Spacer directly in front of the banner; it belongs to the
	// banner visually, so keep it outside the fold to preserve the gap.
	// Match by constructor name: Pi and this extension can resolve different
	// copies of pi-tui, which makes instanceof fail across the two.
	let regionEnd = Math.max(0, bannerIndex);
	if (children[regionEnd - 1]?.constructor?.name === "Spacer") regionEnd--;
	for (const [index, child] of children.entries()) {
		if (index >= retainedStart && index < regionEnd) continue;
		const previous = gated.get(child);
		if (!previous) continue;
		child.render = previous.render;
		gated.delete(child);
	}
	// Nothing but the banner's own spacer in front: no region to fold.
	if (regionEnd <= retainedStart) return;
	const banner = children[bannerIndex];
	const state = regions.get(banner) ?? { expanded };
	regions.set(banner, state);
	for (const child of children.slice(retainedStart, regionEnd)) gateChild(child, state);

	const refresh = () => {
		container.invalidate();
		host.ui?.requestRender?.();
	};
	children.splice(retainedStart, 0, createRegionHeader(state, refresh));
}
