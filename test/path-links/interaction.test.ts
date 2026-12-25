import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	getOsc8LinkAtColumn,
	hyperlink,
	resetCapabilitiesCache,
	ScrollView,
	setCapabilities,
	stripTerminalSequences,
	Text,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import { MemoryTerminal, pathTheme } from "./terminal.ts";

const first = "https://example.invalid/first";
const second = "https://example.invalid/second";
const local = "mpep-path:src%2Fpreview.ts";
const slot = (href: string) => hyperlink("same", href);

// Use Pi's real OSC 8 cells, viewport, input routing and overlay compositor.
// Both openers and the selection clipboard are recorders, never OS services.
function fixture(t: TestContext, text = slot(first)) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	const terminal = new MemoryTerminal(60, 6);
	const opened: string[] = [];
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		openUrl: href => opened.push(href),
		copyOnSelect: true,
		copySelection: async value => { copied.push(value); return true; },
	});
	const body = new Text(text, 0, 0);
	const view = new ScrollView(body, { primary: true, scrollbar: "hidden", follow: "none" });
	const interaction = installPathLinkInteraction({
		theme: pathTheme,
		cwd: () => process.platform === "win32" ? "D:/synthetic" : "/synthetic",
		openPath: async path => { opened.push(path); },
	});
	tui.setLayoutRoot(view);
	assert.ok(interaction.attach(tui));
	tui.start();
	t.after(() => {
		interaction.dispose();
		tui.stop({ preserveScreen: true });
		resetCapabilitiesCache();
	});
	const mouse = (button: number, x = 1, y = 0, release = false) => {
		terminal.input!(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
	};
	const draw = () => { tui.renderNow(); return tui.getScreenLines(); };
	const preview = () => stripTerminalSequences(draw().slice(1).join("\n"));
	draw();
	return { terminal, tui, body, interaction, mouse, opened, copied, draw, preview };
}

test("path-interaction: a pending hover cannot follow a replaced target with the same label", t => {
	const { tui, body, mouse, draw, preview } = fixture(t, slot(local));
	mouse(35);
	t.mock.timers.tick(80);
	body.setText(slot(second));
	assert.equal(getOsc8LinkAtColumn(draw()[0]!, 1), second);
	t.mock.timers.tick(160);
	assert.equal(tui.hasOverlay(), false);
	mouse(35);
	t.mock.timers.tick(159);
	assert.equal(tui.hasOverlay(), false);
	t.mock.timers.tick(1);
	assert.ok(preview().includes(second));
	mouse(65);
	assert.equal(tui.hasOverlay(), false);
});

test("path-interaction: a visible preview retires on passive reflow without a render loop", t => {
	const { tui, terminal, mouse, preview, draw } = fixture(t, "prefix " + slot(local));
	mouse(35, 9);
	t.mock.timers.tick(160);
	assert.ok(preview().includes("src/preview.ts"));
	const requests = t.mock.method(tui, "requestRender");
	draw();
	assert.equal(requests.mock.callCount(), 0, "stable frames do not invalidate themselves");
	terminal.columns = 8;
	assert.equal(getOsc8LinkAtColumn(draw()[0]!, 9), undefined);
	assert.equal(tui.hasOverlay(), false);
	assert.equal(requests.mock.callCount(), 1, "one cleanup frame removes the composited preview");
	const count = requests.mock.callCount();
	assert.ok(!preview().includes("src/preview.ts"));
	draw();
	assert.equal(requests.mock.callCount(), count);
});

test("path-interaction: wheel cancels pending hover and steady frames do not copy the screen", t => {
	const { tui, mouse } = fixture(t);
	const snapshots = t.mock.method(tui, "getScreenLines");
	mouse(35);
	t.mock.timers.tick(100);
	mouse(64);
	t.mock.timers.tick(160);
	assert.equal(tui.hasOverlay(), false);
	mouse(35);
	tui.renderNow();
	t.mock.timers.tick(160);
	tui.renderNow();
	assert.ok(tui.hasOverlay());
	assert.equal(snapshots.mock.callCount(), 0);
});

test("path-interaction: the latest cell of the same target keeps its original deadline", t => {
	const { tui, mouse, body, draw, preview } = fixture(t, slot(first) + " " + slot(first));
	mouse(35);
	t.mock.timers.tick(100);
	mouse(35, 6);
	body.setText(slot(second) + " " + slot(first));
	draw();
	t.mock.timers.tick(60);
	assert.ok(preview().includes(first));
	body.setText(slot(first) + " " + slot(second));
	draw();
	assert.equal(tui.hasOverlay(), false);
});

test("path-interaction: pending preview requires a current painted layout and a live attachment", t => {
	const { tui, mouse, interaction, draw } = fixture(t);
	mouse(35);
	tui.setLayoutRoot(new Text(slot(second), 0, 0));
	t.mock.timers.tick(160);
	assert.equal(tui.hasOverlay(), false, "the previous screen belongs to the detached root");
	draw();
	mouse(35);
	interaction.dispose();
	t.mock.timers.tick(160);
	assert.equal(tui.hasOverlay(), false);
});

for (const href of [first, local]) {
	test(`path-interaction: release over a replaced ${href === first ? "web" : "private"} target does not open the old URL`, t => {
		const { tui, body, mouse, draw, terminal, opened, copied } = fixture(t, slot(href));
		mouse(0);
		body.setText(slot(second));
		assert.equal(getOsc8LinkAtColumn(draw()[0]!, 1), second);
		mouse(0, 1, 0, true);
		assert.deepEqual(opened, []);
		assert.deepEqual(copied, []);
		// Do not turn the control click into Pi's word-selection double click.
		tui.resetTextSelection();
		terminal.click(1, 0);
		assert.deepEqual(opened, [second]);
	});
}

const scrollable = [slot(first), slot(second), "c", "d", "e", "f", "g", "h"].join("\n");

test("path-interaction: between wheel and repaint the old screen cannot activate a stale URL", t => {
	const { tui, terminal, mouse, opened, draw } = fixture(t, scrollable);
	mouse(65);
	assert.equal(tui.viewportTop, 1);
	terminal.click(1, 0);
	assert.deepEqual(opened, []);
	assert.equal(getOsc8LinkAtColumn(draw()[0]!, 1), second);
	tui.resetTextSelection();
	terminal.click(1, 0);
	assert.deepEqual(opened, [second]);
});

test("path-interaction: scrolling while held cannot activate the old logical row before repaint", t => {
	const { mouse, opened, tui } = fixture(t, scrollable);
	mouse(0, 1, 1);
	mouse(65);
	assert.equal(tui.viewportTop, 1);
	mouse(0, 1, 0, true);
	assert.deepEqual(opened, []);
});

test("path-interaction: a held wheel gesture that Pi resolves as a selection still copies once", t => {
	const { mouse, draw, copied, opened } = fixture(t, scrollable);
	mouse(0);
	mouse(65);
	draw();
	mouse(0, 1, 0, true);
	assert.deepEqual(opened, []);
	assert.deepEqual(copied, ["ame\nsa"]);
});

test("path-interaction: no-op wheel, stable redraw, private click and native dragging stay independent", t => {
	const { tui, terminal, mouse, opened, draw, copied } = fixture(t, slot(local));
	mouse(64);
	assert.equal(tui.viewportTop, 0);
	mouse(0);
	draw();
	mouse(0, 1, 0, true);
	assert.equal(opened.length, 1);
	assert.match(opened[0]!, /[\\/]src[\\/]preview\.ts$/);
	tui.resetTextSelection();
	terminal.drag(0, 0, 2);
	assert.deepEqual(copied, ["sam"]);
	assert.equal(opened.length, 1);
});
