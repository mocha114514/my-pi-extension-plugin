import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { OverlayOptions, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";

process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const { stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
const { default: register } = await import("../../mpep/stderr-guard/index.ts");
const { StderrLogBuffer } = await import("../../mpep/stderr-guard/buffer.ts");
const { installStderrInterceptor } = await import("../../mpep/stderr-guard/interceptor.ts");
const { StderrModalComponent, showStderrModal, dismissStderrModal } = await import("../../mpep/stderr-guard/modal.ts");

function session() {
	let start!: (event: object, ctx: ExtensionCommandContext) => void;
	let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	register({
		on(event: string, listener: typeof start) {
			if (event === "session_start") start = listener;
			return () => {};
		},
		registerCommand(_name: string, command: { handler: typeof handler }) { handler = command.handler; },
	} as unknown as ExtensionAPI);
	let output = "";
	const ctx = {
		hasUI: false, mode: "print",
		ui: { notify: (value: string) => { output = value; } },
	} as unknown as ExtensionCommandContext;
	return {
		start: () => start({}, ctx),
		read: async () => { await handler("", ctx); return output; },
	};
}

test("cached extension factories and repeated session starts do not share logs", async t => {
	// Observe the command's buffer in headless mode without patching the process stream.
	const read = t.mock.method(StderrLogBuffer.prototype, "toPlainText");
	const first = session();
	first.start();
	const empty = await first.read();
	const buffer = read.mock.calls[0].this as InstanceType<typeof StderrLogBuffer>;
	buffer.append("first-session-only");
	assert.match(await first.read(), /first-session-only/);
	const second = session();
	assert.equal(await second.read(), empty);
	assert.match(await first.read(), /first-session-only/);
	first.start();
	assert.equal(await first.read(), empty);
});

const accent = "\x1b[96m";
const getTheme = () => ({
	fg: (color: string, text: string) => color === "accent" ? `${accent}${text}\x1b[39m` : text,
} as Theme);

function fakeTui(rows = 24) {
	const overlays: OverlayOptions[] = [];
	const terminal = { rows, columns: 200 };
	const tui = {
		terminal, ownsTerminal: true, stopped: false,
		requestRender() {},
		showOverlay(_component: unknown, options: OverlayOptions) {
			overlays.push(options);
			return { hide() {} };
		},
	} as unknown as TUI;
	return { tui, terminal, overlays };
}

test("standalone BEL passes through unchanged, including callbacks and backpressure", async t => {
	const { tui, overlays } = fakeTui();
	const buffer = new StderrLogBuffer();
	const forwarded: unknown[][] = [];
	const write = (...args: unknown[]) => {
		forwarded.push(args);
		const callback = args.at(-1);
		if (typeof callback === "function") callback();
		return false;
	};
	const stream = { isTTY: true, write } as unknown as typeof process.stderr;
	const uninstall = installStderrInterceptor(() => tui, buffer, getTheme, stream);
	t.after(uninstall);
	let completed = 0;
	const callback = () => { completed++; };
	const bytes = new Uint8Array([7]);
	assert.equal(stream.write("\x07", "utf8", callback), false);
	assert.equal(stream.write(bytes, callback), false);
	assert.deepEqual(forwarded, [["\x07", "utf8", callback], [bytes, callback]]);
	assert.equal(forwarded[1][0], bytes);
	assert.equal(completed, 2);
	assert.equal(buffer.getCount(), 0);
	assert.equal(overlays.length, 0);
	await new Promise<void>(resolve => {
		assert.equal(stream.write("message\x07\n", () => resolve()), true);
	});
	assert.equal(forwarded.length, 2);
	assert.equal(buffer.getCount(), 1);
	assert.equal(overlays.length, 1);
	uninstall();
	assert.equal(stream.write, write);
});

test("Pi allocates the modal width; first render and resize keep the actual last row in view", t => {
	const { tui, terminal, overlays } = fakeTui();
	const buffer = new StderrLogBuffer();
	buffer.append(Array.from({ length: 90 }, (_, i) => `L${i} 中文`).join("\n"));
	showStderrModal(tui, buffer, getTheme);
	t.after(dismissStderrModal);
	assert.deepEqual(overlays[0], { anchor: "center", width: "85%", minWidth: 40, maxHeight: "100%" });
	dismissStderrModal();
	let closed = 0;
	const modal = new StderrModalComponent({ tui, buffer, getTheme, onClose: () => closed++ });
	t.after(() => modal.dispose());
	for (const [width, rows] of [[170, 15], [40, 50], [26, 4], [16, 2], [10, 1], [72, 12]]) {
		terminal.rows = rows;
		const lines = modal.render(width);
		assert.ok(lines.length <= rows);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		assert.match(lines.join("\n"), /L89/);
	}
	modal.handleInput("k");
	assert.doesNotMatch(modal.render(72).join("\n"), /L89/);
	modal.handleInput("j");
	const frame = modal.render(72);
	for (const glyph of "╭╮╰╯│─") {
		assert.ok(frame.some(line => line.includes(`${accent}${glyph}`)), `Expected accent on ${glyph}`);
	}
	const header = stripTerminalSequences(frame[0]);
	const close = visibleWidth(header.slice(0, header.indexOf("[Esc/q] Close")));
	const click = (x: number) => modal.handleMouse({ type: "click", button: "left", x, y: 0 } as TuiMouseEvent);
	click(close - 1);
	assert.equal(closed, 0);
	click(close);
	assert.equal(closed, 1);
});
