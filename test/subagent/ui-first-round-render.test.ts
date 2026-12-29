import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, KeybindingsManager as AppKeys, ThemeColor } from "@earendil-works/pi-coding-agent";
import { editorTheme, MemoryTerminal } from "../path-links/terminal.ts";
import {
	stripTerminalSequences, TuiAltScreen, visibleWidth,
	type Component, type OverlayOptions, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Instance, InstancePool } from "../../mpep/subagent/pool.ts";
import { toolContent, withToolErrors } from "../../mpep/subagent/tools/protocol.ts";
import {
	aggregateUsage, extractFinalText, renderControlResult, renderSubagentResult, terminalStopError, terminalStopReason,
	type SubagentRenderDetails,
} from "../../mpep/subagent/ui/render.ts";

// Leave the user's locale settings untouched.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `subagent-ui-test-${randomUUID()}`);
process.env.LC_ALL = "en_US.UTF-8";
process.env.LANGUAGE = "en";
const { CustomEditor } = await import("@earendil-works/pi-coding-agent");
const { installSubagentWidget } = await import("../../mpep/subagent/ui/widget.ts");

const theme = { fg: (_color: ThemeColor, text: string) => text, bold: (text: string) => text };
const details: SubagentRenderDetails = {
	instanceId: "child", agent: "fixture", displayItems: [], finalOutput: "", usage: aggregateUsage([]),
};
const text = (value: string) => ({ type: "text", text: value });

test("running and starting render as distinct progress states, not successes", () => {
	for (const expanded of [false, true]) {
		for (const status of ["running", "starting"] as const) {
			const view = renderSubagentResult({
				details: { ...details, status },
				content: [text("Progress, not a finished result.")],
			}, { expanded }, theme).render(100).join("\n");
			assert.match(view, new RegExp(`\\[${status}\\]`));
			assert.doesNotMatch(view, /✓/);
			if (expanded) assert.match(view, /Progress, not a finished result/);
		}
	}
});

test("foreign expanded results keep the exact notice and all original text blocks", () => {
	const output = `Original paragraph.\n\n${"x".repeat(250)}\nLast line.`;
	const foreign = { ...details, foreignOwnerPid: 0, finalOutput: output };
	const notice = `[Subagent instance "child" is read-only: the previous writer was not confirmed stopped.]`;
	const raw = `Started: fixture\n${notice}\n${output}`;
	const render = (expanded: boolean) => renderSubagentResult({
		details: foreign, content: [text(raw), text("Additional original block.")],
	}, { expanded }, theme).render(400).map(line => stripTerminalSequences(line).trimEnd()).join("\n");
	const collapsed = render(false);
	const expanded = render(true);
	assert.match(collapsed, /foreign, read-only/);
	assert.doesNotMatch(collapsed, /✓/);
	assert.match(expanded, /foreign, read-only/);
	assert.ok(expanded.includes(`${raw}\nAdditional original block.`));
	assert.equal(expanded.split(output).length, 2); // No duplicate finalOutput.
});

test("a protocol check renders the report once, without exposing its outer JSON", () => {
	const report = "Last streamed paragraph.";
	const result = {
		details: { ...details, displayItems: [text(report)], finalOutput: report },
		content: toolContent("subagent_check", {
			instance: "child", runRef: "run_1", agent: "worker", status: "awaiting_decision", preview: false,
			timing: "Started: fixture", report: { origin: "subagent", text: report },
			lastError: "Diagnostic", guidance: "Continue directly.",
		}),
	};
	for (const expanded of [false, true]) {
		const view = renderSubagentResult(result, { expanded }, theme).render(180).join("\n");
		assert.doesNotMatch(view, /subagent\/v1|tool_result|subagent-extension/);
		assert.equal(view.split(report).length, 2);
		if (expanded) {
			assert.match(view, /Started: fixture/);
			assert.match(view, /runRef=run_1/);
			assert.match(view, /Diagnostic/);
			assert.match(view, /Continue directly/);
		}
	}
});

test("control receipts and Pi executor errors render without raw envelopes", async () => {
	const content = toolContent("subagent_send", { instance: "worker-live", receipt: "queued" });
	const view = renderControlResult({ content }, { expanded: false }).render(180).join("\n");
	assert.match(view, /worker-live: supplement queued/);
	assert.doesNotMatch(view, /tool_result/);
	await assert.rejects(withToolErrors("subagent", () => { throw new Error("Fixture failed."); }), (error: Error) => {
		const result = { details: {}, content: [text(error.message)] };
		const lines = renderSubagentResult(result, { expanded: true }, theme).render(180);
		assert.equal(lines.join("\n").trim(), "Fixture failed.");
		return true;
	});
});

test("final text belongs to the terminal assistant, never a pre-tool progress message", () => {
	const before = [
		{ role: "assistant", stopReason: "toolUse", content: [text("checking files"), { type: "toolCall" }] },
		{ role: "toolResult" },
	];
	for (const stopReason of ["length", "stop"]) {
		for (const content of [undefined, [], [text("  \n")], [{ type: "thinking", thinking: "not an answer" }]]) {
			const messages = [...before, { role: "assistant", stopReason, content }, { role: "toolResult" }];
			assert.equal(terminalStopReason(messages), stopReason);
			assert.equal(extractFinalText(messages), "");
		}
	}
	const partial = { role: "assistant", stopReason: "length", content: [text("first"), text("second")] };
	assert.equal(extractFinalText([...before, partial]), "first\nsecond");
});

test("stop helpers only classify the last assistant turn", () => {
	const earlier = { role: "assistant", stopReason: "error", errorMessage: "old provider error" };
	const trailing = { role: "toolResult" };
	for (const stopReason of ["stop", "aborted", "length", "toolUse"]) {
		const messages = [earlier, { role: "assistant", stopReason }, trailing];
		assert.equal(terminalStopReason(messages), stopReason);
		assert.equal(terminalStopError(messages), undefined);
	}
	assert.equal(terminalStopReason([earlier, { role: "assistant" }, trailing]), undefined);
	assert.equal(terminalStopReason([earlier, trailing]), "error");
	assert.equal(terminalStopError([earlier, trailing]), "old provider error");
	assert.match(terminalStopError([{ role: "assistant", stopReason: "error" }]) ?? "", /provider error/);
});

test("indicator and overlay display pool transitions ahead of committed status", () => {
	const makeInstance = (id: string, status: Instance["meta"]["status"]) => ({
		meta: { id, status, model: `provider/${"m".repeat(80)}` },
	}) as Instance;
	const starting = makeInstance("warming-up", "kept");
	const deleting = makeInstance("removing", "running");
	const running = makeInstance("working", "running");
	let items = [starting, deleting, running];
	const transitions = new Map<Instance, ReturnType<InstancePool["listTransition"]>>([
		[starting, "starting"], [deleting, "deleting"],
	]);
	let poolChange: (() => void) | undefined;
	const pool = {
		list: () => items,
		listTransition: (instance: Instance) => transitions.get(instance),
		onChange: (listener: () => void) => {
			poolChange = listener;
			return () => { poolChange = undefined; };
		},
	} as InstancePool;

	let indicator: Component | undefined;
	const tui = statusScreen(30);
	const ctx = {
		mode: "tui", hasUI: true, ui: {
			theme,
			onTerminalInput: tui.addInputListener.bind(tui),
			setWidget: (_key: string, create?: (tui: TUI) => Component) => { indicator = create?.(tui); },
		},
	} as unknown as ExtensionContext;

	const widget = installSubagentWidget(ctx, pool);
	try {
		assert.match(indicator?.render(80)[0] ?? "", /3 subagents.*deleting/);
		const click: TuiMouseEvent = {
			type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 15,
			width: 80, height: 1, shift: false, alt: false, ctrl: false,
		};
		indicator?.handleMouse?.({ ...click, type: "press" });
		assert.ok(indicator?.handleMouse?.(click)?.handled);
		const overlay = tui.statusPanel;
		assert.ok(overlay);
		const rows = overlay.render(42);
		assert.match(rows[1], /warming-up.*starting/);
		assert.match(rows[2], /removing.*deleting/);
		assert.match(rows[3], /working.*running/);
		for (const width of [28, 12, 10, 8, 3, 1, 0]) {
			const narrow: readonly string[] = overlay.render(width);
			assert.ok(narrow.every(line => visibleWidth(line) <= width), `overflows ${width} cells`);
			for (const status of ["deleting", "starting", "running"]) {
				assert.ok(narrow.some(line => stripTerminalSequences(line).includes(status.slice(0, width))));
			}
		}

		transitions.delete(deleting);
		const renders = tui.renders;
		widget.refresh();
		assert.ok(tui.renders > renders);
		assert.match(indicator?.render(80)[0] ?? "", /starting/);
		assert.match(overlay.render(42)[2], /removing.*running/);
		items = [];
		poolChange?.();
		assert.deepEqual(indicator?.render(80), []);
		assert.equal(tui.hasOverlay(), false);
	} finally {
		widget.dispose();
	}
});

// Drive Pi's real layout and compositing without starting a terminal or an input loop.
class OverlayScreen extends TuiAltScreen {
	statusPanel?: Component;

	renders = 0;

	override requestRender(): void { this.renders++; }

	override showOverlay(component: Component, options?: OverlayOptions) {
		if (options?.nonCapturing) {
			assert.ok(Number(options.width) <= this.terminal.columns, "do not ask for a panel wider than the terminal");
			this.statusPanel = component;
		}
		return super.showOverlay(component, options);
	}

	frame(): string[] {
		const { columns, rows } = this.terminal;
		return this.compositeOverlays([], columns, rows).map(line => stripTerminalSequences(line));
	}
}

function statusScreen(columns: number) {
	const tui = new OverlayScreen(new MemoryTerminal(columns, 24));
	const editor = new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	tui.addChild(editor);
	tui.setFocus(editor);
	return tui;
}

test("pool refresh preserves dialog visibility, panel anchoring and scroll position", () => {
	const tui = statusScreen(80);
	const originalFocus = tui.getFocusedComponent();
	let indicator!: Component;
	const ctx = {
		mode: "tui", hasUI: true, ui: {
			theme,
			onTerminalInput: tui.addInputListener.bind(tui),
			setWidget(_key: string, create?: (host: TUI) => Component) {
				if (create) indicator = create(tui);
			},
		},
	} as unknown as ExtensionContext;
	const items = Array.from({ length: 10 }, (_, index) => ({
		meta: { id: `worker-${index}`, status: "running" },
	}) as Instance);
	let count = 1;
	let changed!: () => void;
	const pool = {
		list: () => items.slice(0, count),
		listTransition: () => undefined,
		onChange(listener: () => void) {
			changed = listener;
			return () => {};
		},
	} as unknown as InstancePool;
	const click: TuiMouseEvent = {
		type: "click", button: "left", x: 2, y: 0, screenX: 2, screenY: 18,
		width: 80, height: 1, shift: false, alt: false, ctrl: false,
	};
	const widget = installSubagentWidget(ctx, pool);
	try {
		indicator.render(80);
		indicator.handleMouse?.({ ...click, type: "press" });
		assert.ok(indicator.handleMouse?.(click)?.handled);
		assert.match(tui.frame()[16], /worker-0.*running/);
		assert.equal(tui.getFocusedComponent(), originalFocus);

		// A non-capturing overlay can mask both choices without taking keyboard focus.
		const dialog = tui.showOverlay({
			render: () => ["CHOICE-A", "CHOICE-B"],
			invalidate() {},
		}, { row: 15, col: 1, width: 78 });
		const checkDialog = () => {
			const frame = tui.frame();
			assert.ok(dialog.isFocused());
			assert.match(frame[15], /CHOICE-A/);
			assert.match(frame[16], /CHOICE-B/);
		};
		checkDialog();
		items[0].meta.status = "kept";
		changed();
		checkDialog();
		count = items.length;
		changed();
		checkDialog();
		dialog.hide();
		assert.equal(tui.getFocusedComponent(), originalFocus);

		assert.match(tui.frame()[9], /worker-0.*kept/);
		tui.statusPanel?.handleMouse?.({ ...click, type: "wheel", wheelDelta: 2 });
		widget.refresh();
		assert.match(tui.frame()[16], /worker-9/);
		count = 2;
		changed();
		const smaller = tui.frame();
		assert.match(smaller[15], /worker-0.*kept/);
		assert.match(smaller[16], /worker-1/);
		assert.equal(smaller[18].trim(), "");
		indicator.handleMouse?.({ ...click, type: "press" });
		indicator.handleMouse?.(click);
		assert.equal(tui.hasOverlay(), false);
	} finally {
		widget.dispose();
	}
});
