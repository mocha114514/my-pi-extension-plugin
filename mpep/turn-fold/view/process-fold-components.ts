import { disclosureHit } from "../selection/gestures.ts";
import { t } from "../../shared/i18n/index.ts";
import { type Component, MouseRegion, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isPaddedLineBlank } from "./mouse-interaction-handler.ts";
import { toggleProcessFold } from "../state/process-fold.ts";
import type { ProcessFoldState } from "../extension-types.ts";
import { getLatestTheme } from "./summary-preview-renderer.ts";

// Process identity survives component rebuilds; header and blank-area clicks stay independent.
const clicks = new WeakMap<ProcessFoldState, { header?: number; blank?: number }>();

function doubleClick(process: ProcessFoldState, event: TuiMouseEvent, area: "header" | "blank"): boolean {
	const timing = clicks.get(process) ?? {};
	const now = Date.now();
	const previous = timing[area];
	const twice = (event.clickCount ?? 0) >= 2 || (previous !== undefined && now - previous < 450);
	timing[area] = twice ? undefined : now;
	clicks.set(process, timing);
	return twice;
}

export function createProcessFoldHeader(process: ProcessFoldState, expanded?: boolean): Component {
	return new MouseRegion(
		{
			render(width) {
				const theme = getLatestTheme();
				const label = `${(expanded ?? process.expanded) ? "\u25bc" : "\u25b6"} ${t("activity.cookingProcess")}`;
				const title = theme.fg("toolTitle", theme.bold(label));
				if (!process.fold?.failed) return [truncateToWidth(title, Math.max(1, width), "")];

				// Reserve the failure marker even when the title has to be shortened.
				const marker = theme.fg("error", " ❗");
				const room = width - visibleWidth(marker);
				if (room < 1) return [theme.fg("error", "!")];
				return [truncateToWidth(title, room, "") + marker];
			},
			invalidate() {},
		},
		(event) => {
			if (event.button !== "left") return;
			if (event.type === "press") return disclosureHit();
			if (event.type === "click") {
				if (doubleClick(process, event, "header")) toggleProcessFold(process);
				return disclosureHit();
			}
		},
	);
}

export function createProcessFoldBody(component: Component, process: ProcessFoldState): Component {
	return new MouseRegion(component, (event) => {
		if (!process.expanded || event.button !== "left") return;
		const line = component.render(event.width)[event.y] ?? "";
		if (!isPaddedLineBlank(line, event.x)) return;
		if (event.type === "press") return disclosureHit();
		if (event.type === "click") {
			if (doubleClick(process, event, "blank")) toggleProcessFold(process);
			return disclosureHit();
		}
	});
}

export function createProcessFoldSeparator(): Component {
	return {
		render(width) {
			return [getLatestTheme().fg("muted", "\u2500".repeat(Math.max(0, width)))];
		},
		invalidate() {},
	};
}
