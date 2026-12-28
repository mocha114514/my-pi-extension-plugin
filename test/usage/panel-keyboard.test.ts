import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type {
	Component,
	OverlayOptions,
	TuiMouseEvent,
} from "@earendil-works/pi-tui" with { "resolution-mode": "import" };
import type { ModelTarget, Prices } from "../../mpep/usage/pricing/prices.ts" with { "resolution-mode": "import" };
import type { Ledger, Progress } from "../../mpep/usage/types.ts" with { "resolution-mode": "import" };

// Set an unused profile path before loading even the translation helpers.
const previous = process.env.PI_CODING_AGENT_DIR;
before(() => {
	process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `usage-panel-${randomUUID()}`);
});
after(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
});

const left = "\x1b[D", right = "\x1b[C", up = "\x1b[A", down = "\x1b[B";
const home = "\x1b[H", end = "\x1b[F", pageUp = "\x1b[5~", pageDown = "\x1b[6~";
const enter = "\r", tab = "\t", shiftTab = "\x1b[Z", esc = "\x1b", save = "\x13";
const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;

async function reportData(count: number): Promise<Progress & { ledger: Ledger }> {
	const { newLedger } = await import("../../mpep/usage/data.ts");
	const ledger = newLedger("UTC");
	ledger.daily = Array.from({ length: count }, (_, index) => ({
		date: "2025-01-01",
		kind: "assistant:chat:openai-completions",
		provider: "fixture",
		model: `chat-${index + 1}`,
		calls: index + 1,
		input: 10,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		cost: index + 1,
	}));
	return { phase: "done", ledger, warnings: [], scanned: 1, removed: 0, swept: false };
}

for (const mode of ["regular", "fullscreen"]) {
	test(`usage in ${mode}: sort, navigate, cancel and save through nested overlays`, async t => {
		const { TuiMainScreen, TuiAltScreen, getKeybindings, stripTerminalSequences } =
			await import("@earendil-works/pi-tui");
		const { MemoryTerminal } = await import("../path-links/terminal.ts");
		const { UsageUI, UsageJob } = await import("../../mpep/usage/ui/controller.ts");
		const { columns } = await import("../../mpep/usage/ui/table.ts");
		const terminal = new MemoryTerminal(132, 24);
		const tui = mode === "regular"
			? new TuiMainScreen(terminal, false)
			: new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
		const prompt = { render: () => ["prompt"], invalidate() {}, handleInput: t.mock.fn() };
		tui.addChild(prompt);
		tui.setFocus(prompt);
		tui.start();
		const loaded: ModelTarget[] = [];
		const writes: Prices[] = [];
		const revision = { config: "synthetic", model: "original" };
		const ui = new UsageUI(() => ({
			async load(target) {
				loaded.push(target);
				return { prices: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, revision, tiered: false };
			},
			async save(target, prices, original) {
				assert.deepEqual(target, loaded.at(-1));
				assert.equal(original, revision);
				writes.push(prices);
			},
		}));
		t.after(() => {
			ui.dispose();
			tui.stop();
		});

		// Only the extension host is simulated. The actual TUI stack dispatches input
		// and restores focus when the editor and then the report are dismissed.
		type Report = Component & { dispose?(): void };
		const keys = getKeybindings();
		type Factory = (host: typeof tui, colors: Theme, bindings: typeof keys, done: () => void) => Report;
		let report!: Report;
		const ctx = {
			modelRegistry: { getAll: () => [] },
			ui: {
				custom(factory: Factory, options: { overlayOptions: OverlayOptions }) {
					return new Promise<void>(resolve => {
						report = factory(tui, theme, keys, () => {
							handle.hide();
							report.dispose?.();
							resolve();
						});
						const handle = tui.showOverlay(report, options.overlayOptions);
					});
				},
			},
		} as unknown as ExtensionContext;
		const state = await reportData(26);
		const job = new UsageJob({
			async run(notify) {
				notify?.(state);
				return state.ledger;
			},
		});
		await job.promise;
		const shown = ui.show(job, ctx, 0);
		tui.renderNow();
		const key = (...inputs: string[]) => {
			for (const input of inputs) terminal.input!(input);
		};
		const lines = () => report.render(128).map(stripTerminalSequences);
		const selected = () => lines().find(line => line.includes("❯"))?.trim();
		assert.ok(tui.getFocusedComponent() === report);
		key(right, enter);
		assert.ok(lines().some(line => line.includes(`${columns[1].label}↓`)));
		assert.match(lines().find(line => line.includes("fixture/"))!, /fixture\/chat-26 /);
		key(enter);
		assert.ok(lines().some(line => line.includes(`${columns[1].label}↑`)));
		assert.match(lines().find(line => line.includes("fixture/"))!, /fixture\/chat-1 /);

		// Do not paint between sort and edit: Enter must not use the old row order.
		key(enter, tab, down, enter);
		await ui.settled();
		assert.deepEqual(loaded, [{ provider: "fixture", model: "chat-25", chatApi: "openai-completions" }]);
		const editor = tui.getFocusedComponent();
		assert.ok(editor && editor !== report);
		terminal.rows = 10;
		const firstPage = editor.render(68);
		key(pageDown);
		assert.notDeepEqual(editor.render(68), firstPage);
		key(pageUp);
		assert.deepEqual(editor.render(68), firstPage);
		terminal.rows = 24;
		key("9", esc);
		assert.deepEqual(writes, []);
		assert.ok(tui.getFocusedComponent() === report);
		assert.match(selected()!, /❯fixture\/chat-25 /);

		key(enter);
		await ui.settled();
		key(left, "7", enter, "8", tab, shiftTab, "9", save);
		await ui.settled();
		assert.deepEqual(writes, [{ input: 71, output: 289, cacheRead: 3, cacheWrite: 4 }]);
		assert.ok(tui.getFocusedComponent() === report);
		assert.match(selected()!, /❯fixture\/chat-25 /);
		key(home);
		assert.match(selected()!, /❯fixture\/chat-26 /);
		key(pageDown);
		assert.doesNotMatch(selected()!, /❯fixture\/chat-26 /);
		key(pageUp);
		assert.match(selected()!, /❯fixture\/chat-26 /);
		key(end);
		assert.match(selected()!, /❯fixture\/chat-1 /);
		key(up);
		assert.match(selected()!, /❯fixture\/chat-2 /);
		key(esc);
		assert.ok(tui.getFocusedComponent() === prompt);
		await shown;
		assert.equal(prompt.handleInput.mock.callCount(), 0);
	});
}

async function panelFixture() {
	const { getKeybindings, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { UsagePanel } = await import("../../mpep/usage/ui/panel.ts");
	const { columns } = await import("../../mpep/usage/ui/table.ts");
	const source = { state: await reportData(2), complete: true, error: undefined as string | undefined };
	const edits: ModelTarget[] = [];
	const panel = new UsagePanel({
		source,
		days: 0,
		theme,
		modelOrder: [],
		rows: () => 10,
		matches: (data, action) => getKeybindings().matches(data, action),
		redraw() {},
		close() {},
		editPrice: target => edits.push(target),
	});
	return {
		panel, source, edits, columns,
		key(...inputs: string[]) {
			for (const input of inputs) panel.handleInput(input);
		},
		click(label: string) {
			const lines = panel.render(128).map(stripTerminalSequences);
			const y = lines.findIndex(line => line.includes(label));
			assert.ok(y >= 0, `Missing click target: ${label}`);
			const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label)));
			panel.handleMouse({ type: "click", button: "left", x, y } as TuiMouseEvent);
		},
	};
}

test("wrapped headers stay reachable and a multiline model has one keyboard stop across resize", async () => {
	const { panel, source, edits, columns, key } = await panelFixture();
	source.state.ledger.daily[0].model = "a".repeat(60);
	panel.render(28);
	key(tab, down);
	assert.ok(panel.render(28).some(line => line.includes("❯fixture/chat-2")));
	assert.ok(panel.render(128).some(line => line.includes("❯fixture/chat-2")));
	key(enter, shiftTab, left, enter);
	assert.equal(edits[0].model, "chat-2");
	assert.ok(panel.render(28).some(line => line.includes(`${columns.at(-1)!.label}↓`)));
	key(down, enter);
	assert.equal(edits[1].model, "chat-2");
});

test("clicks and keyboard share the sort order, target and reverse direction", async () => {
	const { panel, edits, columns, click, key } = await panelFixture();
	click(columns[1].label);
	assert.ok(panel.render(128).some(line => line.includes(`${columns[1].label}↓`)));
	click("fixture/chat-2");
	key(enter, tab, enter);
	assert.deepEqual(edits.map(target => target.model), ["chat-2", "chat-2"]);
	assert.ok(panel.render(128).some(line => line.includes(`${columns[1].label}↑`)));
});

test("only completed, non-failed model rows allow edits, including incomplete reports", async () => {
	const { panel, source, edits, key } = await panelFixture();
	source.complete = false;
	panel.render(128);
	key(tab, enter);
	source.complete = true;
	source.error = "synthetic failure";
	panel.invalidate();
	key(home, enter);
	source.error = undefined;
	const [chat, tool] = source.state.ledger.daily;
	tool.kind = "summary";
	source.state.ledger.daily = [tool];
	panel.render(128);
	key(end, enter);
	assert.equal(edits.length, 0);
	source.state.incomplete = true;
	source.state.ledger.daily.push(chat);
	panel.invalidate();
	key(end, enter);
	assert.deepEqual(edits.map(target => target.model), ["chat-1"]);
});
