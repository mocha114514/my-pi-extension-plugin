import { Text, type Component } from "@earendil-works/pi-tui";
import { t } from "../../shared/i18n/index.ts";
import type { Activity, ThinkingRecord, ToolActivity, TurnState } from "../extension-types.ts";
import {
	customClaims, customEntryClaims, liveState, toggleToolExpanded, toggleTurnExpanded,
	toolCallTurnMap, toolViews, turnStates,
} from "../state/turn-manager.ts";
import { rendererKey } from "../state/tool-instances.ts";
import { createThought, readableThought, toggleThought } from "../view/activity-components.ts";
import { getLatestTheme, renderSummaryLines } from "../view/summary-preview-renderer.ts";
import { cards, lastPaint, nativeTools, notices, paintedGroups } from "./bindings.ts";
import { Frame, labelOf, Output } from "./frame.ts";
import { projectTool, toolPresentation } from "./tools.ts";

function thought(out: Output, group: TurnState, item: ThinkingRecord, painted?: readonly string[]): void {
	const { frame } = out;
	const owner = frame.observe(() => readableThought(item));
	const allowed = owner && frame.place(owner);
	const initial = frame.regular ? liveState.globalExpanded && !!allowed : frame.observe(() => item.isExpanded);
	const open = frame.open(item, initial);
	let lines = painted;
	if (frame.regular && (!lines || initial !== open || !allowed)) {
		const theme = getLatestTheme();
		const content = open && allowed
			? createThought(item, owner, theme)
			: new Text(theme.italic(theme.fg("thinkingText", t("activity.thinkingPending"))), 0, 0);
		lines = content.render(frame.width);
	}
	if (!lines?.length) return;
	if (frame.regular) out.append([""]);
	if (allowed) out.disclosure(lines, item, open, () => toggleThought(group, item));
	else out.append(lines);
}

function tool(out: Output, group: TurnState, item: ToolActivity, painted?: readonly string[]): void {
	const { frame } = out;
	const record = frame.observe(() => group.tools.get(item.key));
	const view = frame.observe(() => toolViews.get(item.key));
	const component = view && nativeTools.get(view);
	if (!component || !record || !frame.place(component) ||
		frame.observe(() => toolCallTurnMap.get(item.key)) !== group.id ||
		frame.observe(() => rendererKey(Reflect.get(component, "rendererState"))) !== item.key ||
		frame.observe(() => Reflect.get(component, "hideComponent"))) {
		// A text-only fallback header has no interactive renderer of its own.
		if (!view && painted) out.append(painted);
		return;
	}
	const presentation = frame.observe(() => toolPresentation(component));
	const result = frame.observe(() => Reflect.get(component, "result"));
	const nativeOpen = frame.observe(() => Reflect.get(component, "expanded") === true);
	const initial = presentation ? (frame.regular ? liveState.globalExpanded : frame.observe(() => record.isExpanded)) : nativeOpen;
	const open = frame.open(component, initial);
	const snapshot = painted ?? frame.observe(() => lastPaint(view, frame.width + 1));
	let lines = snapshot;
	if (frame.regular && presentation && (!lines || initial !== open)) {
		lines = projectTool(presentation, frame.width, open);
	}
	if (!lines?.length) return;
	// Pi's generic result region only handles clicks once a result exists.
	// An opaque renderer has no detached disclosure path in a regular panel.
	const interactive = frame.regular
		? presentation && (presentation.output || presentation.name === "write" || presentation.name === "edit")
		: presentation || result;
	if (interactive) out.disclosure(lines, component, open, () => toggleToolExpanded(item.key, open));
	else out.append(lines);
}

function card(frame: Frame, item: Extract<Activity, { type: "custom" | "customEntry" }>) {
	const claim = frame.observe(() => item.type === "custom" ? customClaims.get(item.key) : customEntryClaims.get(item.id));
	const view = frame.observe(() => item.view);
	const component = view && cards.get(view);
	if (claim !== item || !component || !frame.place(component)) return;
	if (item.type === "custom" && frame.observe(() => Reflect.get(component, "message")?.display) !== true) return;
	return frame.observe(() => lastPaint(view, frame.width + 1));
}

/** Closed groups should neither run transformers nor instantiate hidden cards.
 * An opaque card only contributes when it already has a valid display paint. */
function canShow(frame: Frame, item: Activity): boolean {
	if (item.type === "custom" || item.type === "customEntry") return !!card(frame, item)?.some(labelOf);
	if (item.type === "notification") return notices.has(item.view);
	if (item.type !== "tool") return true;
	const view = frame.observe(() => toolViews.get(item.key));
	const owner = view && nativeTools.get(view);
	if (!owner || !frame.place(owner)) return false;
	return !!frame.observe(() => toolPresentation(owner)) || !!frame.observe(() => lastPaint(view, frame.width + 1))?.some(labelOf);
}

function activity(out: Output, group: TurnState, item: Activity, painted?: readonly string[]): void {
	const { frame } = out;
	if (item.type === "thinking") return thought(out, group, item, painted);
	if (item.type === "tool") return tool(out, group, item, painted);
	if (item.type === "custom" || item.type === "customEntry") {
		const rows = card(frame, item);
		if (rows) out.append(rows);
		else if (painted && !item.view) out.append(painted);
		return;
	}
	if (painted) {
		if (item.type === "error") out.append([""]);
		out.append(painted);
	} else if (frame.regular && item.type === "error") {
		out.append(["", ...new Text(getLatestTheme().fg("error", `Error: ${item.output}`), 0, 0).render(frame.width)]);
	} else if (frame.regular && item.type === "notification") {
		out.append(notices.get(item.view)?.(frame.width) ?? []);
	}
}

/** Use a real group's painted layout when available. Only the private panel
 * may supply rows for activities whose parent has never been opened. */
export function appendGroup(out: Output, group: TurnState, component?: Component): void {
	const { frame } = out;
	const paint = component && paintedGroups.get(component);
	if (paint && (paint.group !== group || paint.expanded !== group.expanded)) return;
	if (!paint && !frame.regular) return;
	frame.guard(() => turnStates.get(group.id) === group);
	const initial = frame.observe(() => group.expanded);
	const open = frame.open(group, initial);
	const items = group.activities.slice();
	frame.guard(() => items.length === group.activities.length && items.every((item, i) => group.activities[i] === item));
	const summary = paint?.summary ?? renderSummaryLines(group, getLatestTheme(), frame.width);
	if (!frame.regular && paint) {
		const start = out.lines.length;
		out.disclosure(summary, group, open, () => toggleTurnExpanded(group.id));
		out.append(paint.lines.slice(summary.length));
		if (!open) return;
		for (const [item, lines] of paint.items) {
			if (item.type !== "tool" && item.type !== "thinking") continue;
			const child = new Output(frame);
			activity(child, group, item, lines);
			const offset = start + paint.offsets.get(item)!;
			for (const target of child.targets) {
				out.targets.push({ ...target, row: offset + target.row });
			}
		}
		return;
	}
	const body = new Output(frame);
	if (open) {
		for (const item of items) activity(body, group, item, paint?.items.get(item));
	}
	if (open ? body.lines.some(labelOf) : items.some(item => canShow(frame, item))) {
		out.disclosure(summary, group, open, () => toggleTurnExpanded(group.id));
	} else out.append(summary);
	if (open) {
		for (const target of body.targets) out.targets.push({ ...target, row: out.lines.length + target.row });
		out.append(body.lines);
	} else if (paint && !initial) {
		// A live rolling preview is not a second copy of the disclosure.
		out.append(paint.lines.slice(summary.length));
	}
}
