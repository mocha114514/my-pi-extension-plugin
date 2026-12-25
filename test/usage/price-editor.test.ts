import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Prices } from "../../mpep/usage/pricing/prices.ts" with { "resolution-mode": "import" };

const save = "\x13";
const esc = "\x1b";
const ctrlC = "\x03";
const initial = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };

interface Options {
	failure?: "read" | "save";
	loading?: Promise<void>;
	writing?: Promise<void>;
	remapCancel?: boolean;
}

// Pi dispatches the real keys to a focused price overlay. Only the backing
// store and the report beneath the editor are stand-ins.
async function fixture(t: TestContext, options: Options = {}) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `price-editor-${randomUUID()}`);
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { KeybindingsManager, TUI_KEYBINDINGS, TuiAltScreen } = await import("@earendil-works/pi-tui");
	const { MemoryTerminal } = await import("../path-links/terminal.ts");
	const { PriceEditor } = await import("../../mpep/usage/ui/price-editor.ts");
	const keys = new KeybindingsManager(
		TUI_KEYBINDINGS,
		options.remapCancel ? { "tui.select.cancel": "ctrl+g" } : {},
	);
	const terminal = new MemoryTerminal(90, 24);
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const report = { render: () => ["report"], invalidate() {}, handleInput: t.mock.fn() };
	tui.addChild(report);
	tui.setFocus(report);
	tui.start();
	t.after(() => tui.stop());

	const store = { prices: { ...initial }, revision: { config: "original", model: "chat" } };
	const attempts: Prices[] = [];
	const editor = new PriceEditor({
		target: { provider: "fixture", model: "chat", chatApi: "openai-completions" },
		theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme,
		rows: () => terminal.rows,
		matches: (data, key) => keys.matches(data, key),
		redraw: () => tui.requestRender(),
		close() {
			overlay.hide();
			editor.dispose();
		},
		actions: {
			async load() {
				await options.loading;
				if (options.failure === "read") throw new Error("read failed");
				return { ...store, tiered: false };
			},
			async save(_target, prices, revision) {
				attempts.push(prices);
				await options.writing;
				if (revision !== store.revision) throw new Error("stale draft");
				if (options.failure === "save") throw new Error("save failed");
				store.prices = prices;
				store.revision = { config: "saved", model: "chat" };
			},
		},
	});
	const overlay = tui.showOverlay(editor, { anchor: "center", width: 68 });
	if (!options.loading) await editor.settled();
	tui.renderNow();
	return {
		store, attempts,
		key(...inputs: string[]) {
			for (const input of inputs) terminal.input!(input);
		},
		settled: () => editor.settled(),
		assertOpen: () => assert.ok(tui.getFocusedComponent() === editor),
		assertClosed() {
			assert.ok(tui.getFocusedComponent() === report);
			assert.equal(report.handleInput.mock.callCount(), 0);
		},
	};
}

for (const [name, cancel] of [["Esc", esc], ["Ctrl+C", ctrlC], ["remapped Ctrl+G", "\x07"]]) {
	test(`price editor discards a valid change on ${name} without saving`, async t => {
		const ui = await fixture(t, { remapCancel: cancel === "\x07" });
		ui.key("7", cancel);
		await ui.settled();
		assert.deepEqual(ui.attempts, []);
		assert.deepEqual(ui.store.prices, initial);
		ui.assertClosed();
	});
}

test("Enter, Tab and arrows move between price fields; only Ctrl+S submits", async t => {
	const ui = await fixture(t);
	ui.key("5", "\r", "6", "\t", "7", "\x1b[B", "8", "\x1b[A", "9");
	ui.assertOpen();
	assert.deepEqual(ui.attempts, []);
	ui.key(save);
	await ui.settled();
	assert.deepEqual(ui.store.prices, { input: 15, output: 26, cacheRead: 379, cacheWrite: 48 });
	assert.equal(ui.attempts.length, 1);
	ui.assertClosed();
});

test("Ctrl+S on unchanged prices closes without a write", async t => {
	const ui = await fixture(t);
	ui.key(save);
	await ui.settled();
	assert.deepEqual(ui.attempts, []);
	ui.assertClosed();
});

for (const reason of ["invalid", "read", "stale", "save"] as const) {
	test(`cancel exits after ${reason} without validation or another attempt`, async t => {
		const ui = await fixture(t, { failure: reason === "read" || reason === "save" ? reason : undefined });
		if (reason === "stale") ui.store.revision = { config: "changed elsewhere", model: "chat" };
		if (reason !== "read") ui.key(reason === "invalid" ? "x" : "7", save);
		await ui.settled();
		ui.assertOpen();
		const count = reason === "save" || reason === "stale" ? 1 : 0;
		assert.equal(ui.attempts.length, count);
		ui.key(reason === "save" ? ctrlC : esc);
		await ui.settled();
		assert.equal(ui.attempts.length, count);
		assert.deepEqual(ui.store.prices, initial);
		ui.assertClosed();
	});
}

test("a pending read does not trap the user or reopen a dismissed editor", async t => {
	const loading = Promise.withResolvers<void>();
	const ui = await fixture(t, { loading: loading.promise });
	ui.key(save, esc);
	ui.assertClosed();
	loading.resolve();
	await ui.settled();
	assert.deepEqual(ui.attempts, []);
	ui.assertClosed();
});

test("a pending save cannot be cancelled or submitted twice", async t => {
	const writing = Promise.withResolvers<void>();
	const ui = await fixture(t, { writing: writing.promise });
	ui.key("7", save);
	assert.equal(ui.attempts.length, 1);
	ui.key(esc, ctrlC, save);
	ui.assertOpen();
	assert.equal(ui.attempts.length, 1);
	writing.resolve();
	await ui.settled();
	assert.equal(ui.attempts.length, 1);
	assert.equal(ui.store.prices.input, 17);
	ui.assertClosed();
});
