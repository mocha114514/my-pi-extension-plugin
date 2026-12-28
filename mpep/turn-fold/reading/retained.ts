import {
	AssistantMessageComponent, BranchSummaryMessageComponent, CompactionSummaryMessageComponent, CustomMessageComponent,
	SkillInvocationMessageComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Spacer, type Component } from "@earendil-works/pi-tui";
import type { ReadingContribution, RetainedReadingMember } from "../../shared/reading/targets.ts";
import { retainedGate, retainedInterval, retainedTitle } from "../compaction/retained-region.ts";
import {
	compactionBody, compactionHeaders, compactionTitle, type CompactionInternals,
} from "../core-components-patcher.ts";
import { projectAssistant } from "./assistant.ts";
import { assistants, lastPaint } from "./bindings.ts";
import { Frame, Output } from "./frame.ts";

export function projectCompaction(out: Output, component: Component, lines: readonly string[]): void {
	const { frame } = out;
	const owner = component as unknown as CompactionInternals;
	const header = frame.observe(() => compactionHeaders.get(owner));
	if (!header || frame.observe(() => owner.children[0]) !== header) return;
	frame.observe(() => owner.message);
	const initial = frame.observe(() => owner.expanded);
	const open = frame.open(component, initial);
	let rows = lines;
	if (frame.regular && (!lines.length || initial !== open)) {
		const title = compactionTitle(owner).render(frame.width);
		rows = open ? [...title, "", ...compactionBody(owner).render(frame.width)] : title;
	}
	out.disclosure(rows, component, open, () => owner.setExpanded(!open));
}

/** Copy the mounted Markdown presentation, including its transformer. Never
 * recover the prompt from the session or the message's unformatted text.
 * Pi's optional user bubble retains the very same Markdown as its only child. */
function prompt(frame: Frame, user: UserMessageComponent): (() => readonly string[]) | undefined {
	const child = frame.observe(() => user.children[0]);
	if (!child || frame.observe(() => user.children.length) !== 1) return;
	const md = child instanceof Markdown ? child : child.constructor.name === "UserBubbleBox"
		? frame.observe(() => Reflect.get(child, "children")?.[0]) : undefined;
	if (!(md instanceof Markdown) || frame.observe(() => md.render) !== Markdown.prototype.render) return;
	const options = frame.observe(() => Reflect.get(md, "options"));
	if (!options) return;
	frame.observe(() => options.transform);
	return () => new Markdown(
		frame.observe(() => Reflect.get(md, "text")), Reflect.get(md, "paddingX"), Reflect.get(md, "paddingY"),
		Reflect.get(md, "theme"), Reflect.get(md, "defaultTextStyle"), options,
	).render(frame.width);
}

function nativeSummary(frame: Frame, component: SkillInvocationMessageComponent | BranchSummaryMessageComponent) {
	const args = [
		Reflect.get(component, "markdownTheme"), Reflect.get(component, "paddingX"),
		Reflect.get(component, "markdownTransformers"), Reflect.get(component, "messageId"), Reflect.get(component, "timestamp"),
	] as const;
	const copy = component instanceof SkillInvocationMessageComponent
		? new SkillInvocationMessageComponent(frame.observe(() => Reflect.get(component, "skillBlock")), ...args)
		: new BranchSummaryMessageComponent(frame.observe(() => Reflect.get(component, "message")), ...args);
	if (frame.observe(() => Reflect.get(component, "expanded"))) copy.setExpanded(true);
	return copy.render(frame.width);
}

function projectMember(frame: Frame, component: Component, open: boolean, initial: boolean) {
	const place = frame.place(component);
	const gate = retainedGate(component);
	const out = new Output(frame);
	if (!place || !gate) return { out, available: false };
	const rows = place.lines;
	const hiddenByRegion = !initial;
	// A genuine zero paint while visible is suppression, not a request to
	// reconstruct the component. Process bodies have their own local gate.
	const owned = component instanceof AssistantMessageComponent && gate.render === AssistantMessageComponent.prototype.render &&
		assistants.get(component)?.current();
	if (!hiddenByRegion && !rows.length && !owned) return { out, available: false };
	if (component instanceof UserMessageComponent && gate.render === UserMessageComponent.prototype.render) {
		const copy = prompt(frame, component);
		if (open) out.append(hiddenByRegion ? copy?.() ?? [] : rows);
		return { out, available: !!copy || !!rows.length };
	}
	if (owned) {
		if (open) projectAssistant(out, component, rows, true);
		return { out, available: true };
	}
	if (component instanceof CompactionSummaryMessageComponent && gate.render === CompactionSummaryMessageComponent.prototype.render) {
		if (open) projectCompaction(out, component, rows);
		return { out, available: true };
	}
	if ((component instanceof SkillInvocationMessageComponent || component instanceof BranchSummaryMessageComponent) &&
		gate.render === component.constructor.prototype.render) {
		if (open) out.append(hiddenByRegion ? nativeSummary(frame, component) : rows);
		return { out, available: true };
	}
	if (component instanceof Spacer && gate.render === Spacer.prototype.render) {
		if (open) out.append(hiddenByRegion ? new Spacer(Reflect.get(component, "lines")).render(frame.width) : rows);
		return { out, available: false };
	}
	if (component instanceof CustomMessageComponent && frame.observe(() => Reflect.get(component, "message")?.display) !== true) {
		return { out, available: false };
	}
	const display = hiddenByRegion ? frame.observe(() => lastPaint(component, frame.width + 1)) : rows;
	if (open && display) out.append(display);
	return { out, available: !!display?.length };
}

export function projectRetained(frame: Frame): ReadingContribution | undefined {
	const { component, lines } = frame.block;
	const interval = retainedInterval(component);
	if (!interval) return;
	const { region, members } = interval;
	frame.withinRegion = child => retainedGate(child)?.region === region || child === component;
	const initial = frame.observe(() => region.expanded);
	const open = frame.open(region, initial);
	frame.guard(() => {
		const now = retainedInterval(component);
		return now?.region === region && now.members.length === members.length &&
			members.every((child, index) => now.members[index] === child);
	});
	const out = new Output(frame);
	const projected: RetainedReadingMember[] = [];
	let available = !frame.regular;
	if (frame.regular) {
		for (const child of members) {
			const member = projectMember(frame, child, open, initial);
			available ||= member.available;
			projected.push({ component: child, lines: member.out.lines, targets: member.out.targets });
		}
	}
	const title = open === initial ? lines : retainedTitle(open, frame.width);
	if (available) out.disclosure(title, region, open, () => Reflect.get(component, "setExpanded").call(component, !open));
	else out.append(title);
	return frame.regular
		? { lines: out.lines, targets: out.targets, retained: { members: projected, current: frame.current } }
		: { targets: out.targets };
}
