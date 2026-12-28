import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Component, Container } from "@earendil-works/pi-tui";
import type { MessagePart } from "../extension-types.ts";
import { processParts, toggleProcessFold } from "../state/process-fold.ts";
import { turnStates } from "../state/turn-manager.ts";
import { createProcessFoldHeader, createProcessFoldSeparator } from "../view/process-fold-components.ts";
import { appendGroup } from "./activity.ts";
import { assistants, sources, type AssistantBinding } from "./bindings.ts";
import { layoutOf, Output, type Frame } from "./frame.ts";

interface Span { start: number; end: number }

/** Only two transparent containers are involved: the assistant's content and
 * turn-fold's own process body. Native text slices remain opaque, including
 * any extension formatting, OSC links and source-to-screen annotations. */
function ranges(frame: Frame, binding: AssistantBinding, lines: readonly string[]): Map<Component, Span> | undefined {
	const spans = new Map<Component, Span>();
	function collect(container: Container, start: number, height: number): boolean {
		const layout = layoutOf(container);
		if (!layout || layout.height !== height || layout.children.length !== container.children.length) return false;
		frame.guard(() => layout.children.length === container.children.length &&
			layout.children.every((child, slot) => child === container.children[slot]));
		let row = start;
		for (const [slot, child] of layout.children.entries()) {
			if (child !== container.children[slot]) return false;
			const entry = layout.entries[slot];
			const size = entry.kind === "lines" ? entry.lines.length : entry.childLines.height;
			spans.set(child, { start: row, end: row + size });
			if (child === binding.wrapper && binding.body && !collect(binding.body, row, size)) return false;
			row += size;
		}
		return row === start + height;
	}
	if (collect(binding.content, 0, lines.length)) return spans;
}

function appendPart(out: Output, source: AssistantBinding, part: MessagePart, original?: readonly string[]): void {
	if (part.type === "text") {
		if (original) out.append(original);
		else if (out.frame.regular) out.append(source.text(part.index, out.frame.width));
		return;
	}
	const group = turnStates.get(part.groupId);
	if (!group) return;
	out.append([""]);
	appendGroup(out, group, original ? source.parts.get(part) : undefined);
}

/** Outside a retained interval, zero-height intermediate messages receive no
 * provider call. Project those mounted parts at the disclosure that owns them.
 * Retained members instead always get their own block, even when empty. */
function appendMissing(out: Output, anchor: AssistantBinding): void {
	const process = anchor.state.process!;
	const parent = out.frame.place(anchor.component)?.parent;
	for (const state of process.messages) {
		if (state === anchor.state) continue;
		const source = sources.get(state);
		if (!source?.current() || source.component.render !== AssistantMessageComponent.prototype.render) continue;
		const place = out.frame.place(source.component);
		if (!place || place.parent !== parent || place.lines.length) continue;
		out.frame.guard(source.current);
		for (const [index, part] of processParts(state, true).entries()) {
			if (state.id === process.fold?.finalMessageId && index >= process.fold.finalPartIndex) break;
			appendPart(out, source, part);
		}
	}
}

export function projectAssistant(out: Output, component: Component, lines: readonly string[], retained: boolean): boolean {
	const { frame } = out;
	const binding = assistants.get(component);
	if (!binding?.current()) return false;
	const spans = lines.length ? ranges(frame, binding, lines) : new Map<Component, Span>();
	if (!spans) return false;
	frame.guard(binding.current);
	const { state } = binding;
	const process = frame.observe(() => state.process);
	frame.observe(() => state.parts);
	if (!retained && !process?.fold && state.parts.every(part => part.type === "text")) return false;
	const fold = frame.observe(() => process?.fold);
	const initial = frame.observe(() => process?.expanded ?? false);
	const open = process && fold ? frame.open(process, initial) : false;
	const anchor = process && fold?.anchorMessageId === state.id;
	if (anchor && (!binding.header || lines.length && !spans.has(binding.header))) return false;
	if (anchor && binding.header) {
		const span = spans.get(binding.header);
		const header = span && initial === open ? lines.slice(span.start, span.end) :
			createProcessFoldHeader(process, open).render(frame.width);
		out.append([""]);
		out.disclosure(header, process, open, () => toggleProcessFold(process));
	}
	const parts = processParts(state, open);
	for (const [index, part] of parts.entries()) {
		const final = fold?.finalMessageId === state.id && index >= fold.finalPartIndex;
		if (fold && !final && !open) continue;
		if (final && index === fold.finalPartIndex) {
			const separator = binding.separator && spans.get(binding.separator);
			out.append([""]);
			out.append(separator ? lines.slice(separator.start, separator.end) : createProcessFoldSeparator().render(frame.width));
		}
		const child = binding.parts.get(part);
		const span = child && spans.get(child);
		if (span ? span.start === span.end : !frame.regular) continue;
		appendPart(out, binding, part, span ? lines.slice(span.start, span.end) : undefined);
	}
	if (!retained && anchor && !initial && open) appendMissing(out, binding);
	for (const child of binding.diagnostics) {
		const span = spans.get(child);
		if (span) out.append(lines.slice(span.start, span.end));
	}
	return true;
}
