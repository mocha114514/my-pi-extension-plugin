import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
	ExtensionContext, ExtensionUIContext, KeybindingsManager, Theme,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { TipsState } from "../../mpep/tips/model.ts" with { "resolution-mode": "import" };

const save = "\x13";
const enter = "\r";
const esc = "\x1b";
const tab = "\t";
const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;

// Only the terminal, tool and controller are synthetic. Pi owns focus, mouse
// dispatch, the editor (including its paste registry) and overlay composition.
async function fixture(t: TestContext, language = "en") {
	t.mock.property(process, "env", {
		...process.env,
		PI_CODING_AGENT_DIR: join(tmpdir(), `tips-conflict-${randomUUID()}`),
		LANGUAGE: language,
		LC_ALL: language,
	});
	const { getKeybindings, stripTerminalSequences, TuiAltScreen, visibleWidth } = await import("@earendil-works/pi-tui");
	const { MemoryTerminal } = await import("../path-links/terminal.ts");
	const { openTipsPanel } = await import("../../mpep/tips/panel.ts");
	const { addTip, applyTemplates, emptyState, updateTip } = await import("../../mpep/tips/model.ts");
	const terminal = new MemoryTerminal(84, 24);
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	tui.start();
	let state = addTip(addTip(emptyState(), "original"), "other");
	let active = true;
	let listener: (() => void) | undefined;
	const writes: string[] = [];
	const notices: string[] = [];
	const publish = (next: TipsState) => {
		state = next;
		listener?.();
	};
	const tool = {
		update: (id: number, text: string) => publish(updateTip(state, id, text)),
		missing: (id: number) => publish({ ...state, tips: state.tips.filter(tip => tip.id !== id) }),
		template: () => publish(applyTemplates(state, [{ kind: "default", filename: "tips.md", contents: ["locked"] }])),
		reload() {
			active = false;
			listener?.();
		},
	};
	const ui = {
		notify: (text: string) => notices.push(text),
		async custom(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
			const closed = Promise.withResolvers<void>();
			const panel = await factory(tui, theme, getKeybindings() as KeybindingsManager, () => closed.resolve());
			const overlay = tui.showOverlay(panel, { width: "100%", anchor: "center" });
			t.after(() => closed.resolve());
			await closed.promise;
			overlay.hide();
			panel.dispose?.();
		},
	};
	const task = openTipsPanel({ hasUI: true, ui } as unknown as ExtensionContext, {
		getState: () => state,
		isActive: () => active,
		subscribe(callback) {
			listener = callback;
			return () => { listener = undefined; };
		},
		add(text) {
			writes.push(`add:${text}`);
			publish(addTip(state, text));
		},
		update(id, text) {
			writes.push(`${id}:${text}`);
			publish(updateTip(state, id, text));
		},
		remove(id) {
			// Record the request without changing even the synthetic snapshot.
			writes.push(`remove:${id}`);
		},
	});
	await Promise.resolve();
	t.after(async () => {
		await task;
		tui.stop({ preserveScreen: true });
	});
	const draw = () => {
		tui.renderNow();
		return tui.getScreenLines().map(stripTerminalSequences).join("\n");
	};
	const input = (...keys: string[]) => {
		for (const key of keys) terminal.input!(key);
	};
	const edit = (draft = "mine") => {
		input(enter);
		draw();
		input("\x05", "\x15", `\x1b[200~${draft}\x1b[201~`);
	};
	const button = (label: string) => {
		const rows = draw().split("\n");
		const y = rows.findIndex(row => row.includes(`[ ${label} ]`));
		assert.ok(y >= 0, `Missing button: ${label}`);
		const line = rows[y]!;
		const x = visibleWidth(line.slice(0, line.indexOf(`[ ${label} ]`))) + 2;
		return {
			click: () => terminal.click(x, y),
			press: () => input(`\x1b[<0;${x + 1};${y + 1}M`),
			release: () => input(`\x1b[<0;${x + 1};${y + 1}m`),
		};
	};
	draw();
	return { tool, edit, input, draw, button, writes, notices, tui, terminal, state: () => state };
}

test("tips: conflict compares the latest text and draft, defaults to back and requires explicit overwrite", async t => {
	const { tool, edit, input, draw, button, writes, state } = await fixture(t);
	edit("mine\nsecond line");
	tool.update(1, "theirs\nnew line");
	input(save); // No intervening repaint.
	assert.deepEqual(writes, []);
	const comparison = draw();
	for (const text of ["Latest", "theirs", "new line", "Your draft", "mine", "second line"]) {
		assert.ok(comparison.includes(text), text);
	}
	input(save, enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /Edit session tip/);
	input("!");
	button("Save").click();
	assert.match(draw(), /second line!/);
	input(esc);
	assert.match(draw(), /second line!/);
	input(save);
	button("Overwrite").click();
	assert.deepEqual(writes, ["1:mine\nsecond line!"]);
	assert.equal(state().tips[0]!.content, "mine\nsecond line!");
});

test("tips: conflict ignores other IDs, same-content writes and a draft already applied by the tool", async t => {
	const { tool, edit, input, draw, writes, state } = await fixture(t);
	edit();
	tool.update(2, "independent");
	tool.update(1, "original");
	draw();
	input(tab, enter);
	assert.deepEqual(writes, ["1:mine"]);
	assert.equal(state().tips[1]!.content, "independent");
	draw();
	edit("  converged  ");
	tool.update(1, "converged");
	input(save);
	assert.deepEqual(writes, ["1:mine"]);
	assert.match(draw(), /Session tips/);
});

test("tips: conflict rechecks at confirmation without a repaint and keeps unrelated writes", async t => {
	const { tool, edit, input, draw, writes, state } = await fixture(t);
	edit();
	tool.update(1, "revision one");
	draw();
	input(save);
	assert.match(draw(), /revision one/);
	input(tab);
	tool.update(1, "revision two");
	input(enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /revision two/);
	tool.update(2, "unrelated");
	input(tab, enter);
	assert.deepEqual(writes, ["1:mine"]);
	assert.equal(state().tips[1]!.content, "unrelated");
});

test("tips: conflict redraw invalidates an armed key and a mouse press on the previous value", async t => {
	const { tool, edit, input, draw, button, writes } = await fixture(t);
	edit();
	tool.update(1, "first");
	input(save);
	const overwrite = button("Overwrite");
	overwrite.press();
	tool.update(1, "second");
	assert.match(draw(), /second/);
	overwrite.release();
	assert.deepEqual(writes, []);
	input(tab);
	tool.update(1, "third");
	assert.match(draw(), /third/);
	input(enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /mine/);
});

test("tips: conflict does not reuse a confirmation after the tool restores the original content", async t => {
	const { tool, edit, input, draw, writes } = await fixture(t);
	edit();
	tool.update(1, "temporary");
	input(save);
	draw();
	input(tab);
	tool.update(1, "original");
	input(enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /Edit session tip/);
	input(save);
	assert.deepEqual(writes, ["1:mine"]);
});

for (const phase of ["draft", "confirmation", "reload"]) {
	test("tips: conflict never revives a missing or inactive target during " + phase, async t => {
		const { tool, edit, input, draw, writes, notices, tui, state } = await fixture(t);
		edit();
		if (phase !== "draft") {
			tool.update(1, "changed");
			input(save);
			draw();
			input(tab);
		}
		if (phase === "reload") tool.reload();
		else tool.missing(1);
		input(phase === "draft" ? save : enter);
		assert.deepEqual(writes, []);
		if (phase === "reload") {
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(tui.hasOverlay(), false);
			assert.match(notices.join(""), /no longer active/);
		} else {
			const screen = draw();
			assert.match(screen, /mine/);
			assert.match(screen, /no longer editable/);
			input(save);
			assert.deepEqual(writes, []);
			assert.deepEqual(state().tips.map(tip => tip.id), [2]);
		}
	});
}

async function deletion(t: TestContext) {
	const panel = await fixture(t);
	panel.edit();
	panel.input(tab, tab, tab, enter);
	const screen = panel.draw();
	assert.match(screen, /\[ Confirm delete \]/);
	assert.match(screen, /original/);
	return panel;
}

test("tips: delete rechecks the chosen version before repaint and allows a fresh confirmation", async t => {
	const { tool, input, draw, writes } = await deletion(t);
	input("\x1b[A");
	tool.update(1, "new version");
	input(enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /new version/);
	input("\x1b[A", enter);
	assert.deepEqual(writes, ["remove:1"]);
});

test("tips: delete redraw resets an armed key to cancel and preserves the draft", async t => {
	const { tool, input, draw, writes } = await deletion(t);
	input("\x1b[A");
	tool.update(1, "new version");
	assert.match(draw(), /new version/);
	input(enter);
	assert.deepEqual(writes, []);
	assert.match(draw(), /mine/);
});

for (const repaint of [false, true]) {
	test(`tips: delete rejects a mouse press on old content (repaint: ${repaint})`, async t => {
		const { tool, button, draw, input, writes } = await deletion(t);
		const confirm = button("Confirm delete");
		confirm.press();
		tool.update(1, "new version");
		if (repaint) assert.match(draw(), /new version/);
		confirm.release();
		assert.deepEqual(writes, []);
		assert.match(draw(), /new version/);
		input(enter);
		assert.deepEqual(writes, []);
		assert.match(draw(), /mine/);
	});
}

test("tips: delete cannot follow a missing target to the next row", async t => {
	const { tool, input, draw, writes } = await deletion(t);
	input("\x1b[A");
	tool.missing(1);
	input(enter);
	assert.deepEqual(writes, []);
	const screen = draw();
	assert.match(screen, /no longer editable/);
	assert.match(screen, /mine/);
});

test("tips: delete accepts the same content despite a new snapshot and unrelated changes", async t => {
	const { tool, button, draw, writes } = await deletion(t);
	const confirm = button("Confirm delete");
	confirm.press();
	tool.update(1, "original");
	tool.update(2, "independent");
	draw();
	confirm.release();
	assert.deepEqual(writes, ["remove:1"]);
});

test("tips: conflict keeps template rows read-only and still allows adding and deleting a session tip", async t => {
	const { tool, input, draw, writes } = await fixture(t);
	tool.template();
	draw();
	input("\x1b[H", enter, save);
	assert.match(draw(), /read-only/);
	assert.deepEqual(writes, []);
	input("a", ..."new", save);
	assert.deepEqual(writes, ["add:new"]);
	draw();
	input("\x1b[H", tab, enter);
	draw();
	input(tab, tab, tab, enter);
	draw();
	input("\x1b[A", enter);
	assert.deepEqual(writes, ["add:new", "remove:1"]);
});

test("tips: conflict offers a scrollable Chinese comparison and keeps the complete expanded draft", async t => {
	const { tool, edit, input, draw, terminal, writes } = await fixture(t, "zh-CN");
	const long = "甲".repeat(1001) + "结尾";
	edit(long);
	tool.update(1, "最新修改");
	terminal.columns = 36;
	terminal.rows = 11;
	input(save);
	assert.match(draw(), /最新修改/);
	for (let i = 0; i < 40; i++) input("\x1b[6~");
	assert.match(draw(), /结尾/);
	input(esc, "!", save);
	draw();
	input(tab, enter);
	assert.deepEqual(writes, [`1:${long}!`]);
});
