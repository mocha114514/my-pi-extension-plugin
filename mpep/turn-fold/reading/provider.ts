import { AssistantMessageComponent, CompactionSummaryMessageComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { readingProvider, registerReadingProvider, type ReadingProvider } from "../../shared/reading/targets.ts";
import { retainedGate } from "../compaction/retained-region.ts";
import { liveState } from "../state/turn-manager.ts";
import { projectAssistant } from "./assistant.ts";
import { Frame, Output, sameLines, Visit } from "./frame.ts";
import { projectCompaction, projectRetained } from "./retained.ts";

function mount(tui: TUI): () => boolean {
	const visits = new WeakMap<object, Visit>();
	let registration: ReadingProvider | undefined;
	const provider: ReadingProvider = block => {
		const renderer = tui.valueOf();
		const mounted = () => !!registration && readingProvider(tui, "turn-fold") === registration &&
			tui.valueOf() === renderer && tui.mode === block.mode;
		if (!mounted() || !block.lines.length) return;
		let visit = visits.get(block.visit);
		if (!visit) visits.set(block.visit, visit = new Visit());
		const frame = new Frame(block, visit, mounted);
		const { component, lines } = block;
		frame.withinRegion = child => retainedGate(child)?.region.expanded !== false;
		const place = frame.place(component);
		if (!place || !sameLines(place.lines, lines)) return;
		frame.observe(() => liveState.globalExpanded);
		const gate = retainedGate(component);
		if (gate && (frame.regular || !frame.observe(() => gate.region.expanded))) return;
		const out = new Output(frame);
		if (component instanceof AssistantMessageComponent) {
			if ((gate?.render ?? component.render) !== AssistantMessageComponent.prototype.render) return;
			if (!projectAssistant(out, component, lines, false)) return;
		} else if (component instanceof CompactionSummaryMessageComponent) {
			if ((gate?.render ?? component.render) !== CompactionSummaryMessageComponent.prototype.render) return;
			projectCompaction(out, component, lines);
			if (!out.lines.length) return;
		} else return projectRetained(frame);
		if (!frame.current()) return;
		if (!frame.regular) return { targets: out.targets };
		return { targets: out.targets, lines: sameLines(out.lines, lines) ? lines : out.lines };
	};
	const release = registerReadingProvider(tui, "turn-fold", provider);
	registration = readingProvider(tui, "turn-fold");
	return () => {
		const current = !!registration && readingProvider(tui, "turn-fold") === registration;
		registration = undefined;
		release();
		return current;
	};
}

/** No listener or keyboard dispatch here. Keep the widget's stable TUI proxy,
 * which follows Pi across renderer switches; never key by tui.valueOf(). */
export function installReadingProvider(pi: ExtensionAPI): () => void {
	let dispose: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		dispose?.();
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const name = "turn-fold-reading";
		let accepting = true;
		let release: (() => boolean) | undefined;
		function unmount() {
			const current = release?.();
			release = undefined;
			return current;
		}
		// Pi invokes the widget factory synchronously. An old retained factory
		// or delayed shutdown must not replace a newer provider or its widget.
		ctx.ui.setWidget(name, tui => {
			if (!accepting || release) return { render: () => [], invalidate() {} };
			release = mount(tui);
			return { render: () => [], invalidate() {}, dispose: unmount };
		});
		accepting = false;
		dispose = () => {
			if (unmount()) ctx.ui.setWidget(name, undefined);
		};
	});
	return () => dispose?.();
}
