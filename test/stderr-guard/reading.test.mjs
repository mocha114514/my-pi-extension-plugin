import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";

process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const { TuiMainScreen, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
const load = name => import(`../../mpep/stderr-guard/${name}.ts`).then(mod => mod.default ?? mod);
const { StderrLogBuffer } = await load("buffer");
const { installStderrInterceptor } = await load("interceptor");
const { dismissStderrModal, showStderrModal } = await load("modal");

function screen(t) {
	// Use Pi's real compositor and input routing, but never start a terminal.
	// Drive frames explicitly so input and writes can race the next paint.
	const terminal = { columns: 80, rows: 18, hideCursor() {}, showCursor() {}, write: assert.fail };
	const tui = new TuiMainScreen(terminal, false);
	tui.ownsTerminal = true;
	tui.requestRender = () => {};
	tui.requestImmediateRender = () => {};
	t.mock.timers.enable({ apis: ["setInterval"] });

	const stream = { isTTY: true, write: assert.fail };
	const buffer = new StderrLogBuffer();
	const theme = () => ({ fg: (_, text) => text });
	const release = installStderrInterceptor(() => tui, buffer, theme, stream);
	t.after(() => {
		dismissStderrModal();
		release();
	});

	function draw() {
		const { columns, rows } = terminal;
		const background = Array(rows).fill(".".repeat(columns));
		const lines = tui.compositeOverlays(background, columns, rows).map(line => stripTerminalSequences(line));
		assert.ok(lines.every(line => visibleWidth(line) === columns));
		return lines;
	}
	const mouse = (screenX, screenY, wheelDelta) => tui.dispatchMouseToOverlay({
		screenX, screenY, wheelDelta, type: wheelDelta ? "wheel" : "click", button: "left",
	});
	return {
		terminal, draw, mouse,
		open: () => showStderrModal(tui, buffer, theme),
		write: text => stream.write(text),
		key: data => tui.handleTerminalInput(data),
		layout: () => tui.renderedOverlayLayouts[0],
		visible() {
			const rows = draw().join("\n").matchAll(/row-(\d+)/g);
			return Array.from(rows, match => Number(match[1]));
		},
	};
}

const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => first + i);
const logs = (first, last) => range(first, last).map(id => `row-${id}`).join("\n");

test("history stays put across continuations and split newlines until End resumes following", t => {
	const { open, write, key, draw, visible } = screen(t);
	open();
	write(logs(1, 24));
	assert.deepEqual(visible(), range(14, 24));
	write(" 中文");
	assert.match(draw().join("\n"), /row-24 中文/);
	key("\x1b[H");
	assert.deepEqual(visible(), range(1, 11));
	write(" continued");
	assert.deepEqual(visible(), range(1, 11));
	write("\r");
	write("\nrow-25");
	assert.deepEqual(visible(), range(1, 11));
	key("\x1b[F");
	write("\nrow-26");
	assert.deepEqual(visible(), range(16, 26));
	assert.match(draw().join("\n"), /row-24 中文 continued/);
});

test("keys and wheel scroll from the visible rows even when the next frame is pending", t => {
	const { open, write, key, mouse, visible } = screen(t);
	open();
	write(logs(1, 24));
	assert.deepEqual(visible(), range(14, 24));
	write("\nrow-25");
	key("\x1b[A");
	write("\nrow-26");
	assert.deepEqual(visible(), range(13, 23));
	key("\x1b[5~");
	assert.deepEqual(visible(), range(2, 12));
	key("\x1b[6~");
	key("j");
	assert.deepEqual(visible(), range(14, 24));
	assert.ok(mouse(40, 9, -3).result?.handled);
	write("\nrow-27");
	assert.deepEqual(visible(), range(11, 21));
	assert.ok(mouse(40, 9, 6).result?.handled);
	write("\nrow-28");
	assert.deepEqual(visible(), range(18, 28));
	key("k");
	key("x");
	write(logs(31, 48));
	assert.deepEqual(visible(), range(38, 48));
});

test("a temporarily taller window does not replace the history anchor with the tail", t => {
	const { open, terminal, write, key, draw, visible } = screen(t);
	open();
	write(`${logs(1, 11)}\nrow-12 ${"中文".repeat(20)}\n${logs(13, 24)}`);
	visible();
	key("\x1b[H");
	key("\x1b[6~");
	assert.deepEqual(visible(), range(12, 22));
	terminal.columns = 21;
	assert.match(draw().join("\n"), /row-12 中文中文…/);
	assert.deepEqual(visible(), range(12, 23));
	terminal.rows = 40;
	assert.deepEqual(visible(), range(1, 24));
	key("k"); // No room to scroll up; this is not a request to follow the tail.
	write("\n" + logs(25, 33));
	assert.deepEqual(visible(), range(1, 30));
	terminal.columns = 120;
	terminal.rows = 18;
	assert.deepEqual(visible(), range(12, 22));
	assert.ok(draw().join("\n").includes("中文".repeat(20)));
});

test("FIFO eviction keeps the same entry or the earliest survivor when it expires", t => {
	const { open, write, key, mouse, visible } = screen(t);
	open();
	write(logs(1, 1000));
	visible();
	key("\x1b[H");
	mouse(40, 9, 3);
	assert.deepEqual(visible(), range(4, 14));
	write("\nrow-1001\nrow-1002");
	assert.deepEqual(visible(), range(4, 14));
	write("\nrow-1003\nrow-1004");
	assert.deepEqual(visible(), range(5, 15));
});

test("toast covers only its right-aligned label as the count, clock and screen change", t => {
	const { write, draw, terminal, layout } = screen(t);
	write(`row-1 ${"宽".repeat(64)}`);
	function badge(columns, text) {
		terminal.columns = columns;
		const line = draw()[1];
		const { row, col, width, height } = layout();
		assert.deepEqual([row, col, width, height], [1, columns - visibleWidth(text) - 1, visibleWidth(text), 1]);
		assert.equal(line, ".".repeat(col) + text + ".");
	}
	badge(80, " ⚠ stderr (Click to view) [10s] ");
	const toast = layout().entry.component;
	t.mock.timers.tick(1000);
	write(" continued");
	badge(120, " ⚠ stderr (Click to view) [9s] ");
	write("\n" + logs(2, 9));
	badge(120, " ⚠ stderr (9 logs) (Click to view) [10s] ");
	write("\nrow-10");
	const prefix = " ⚠ stderr (10 logs)";
	badge(visibleWidth(prefix) + 2, prefix);
	badge(80, " ⚠ stderr (10 logs) (Click to view) [10s] ");
	assert.equal(layout().entry.component, toast);
});

test("toast click boundaries follow the last paint, not a pending countdown or resize", t => {
	const { write, draw, layout, mouse, terminal, visible, key } = screen(t);
	write("row-1\n");
	draw();
	const { col, row, width } = layout();
	t.mock.timers.tick(1000);
	assert.equal(mouse(col - 1, row).hit, false);
	assert.equal(mouse(col + width, row).hit, false);
	assert.ok(mouse(col + width - 1, row).result?.handled);
	assert.deepEqual(visible(), [1]);
	key("q");
	write("row-2\n");
	draw();
	terminal.columns = 18;
	draw();
	assert.equal(mouse(0, row).hit, false);
	assert.equal(mouse(17, row).hit, false);
	assert.ok(mouse(1, row).result?.handled);
	assert.deepEqual(visible(), [1, 2]);
});
