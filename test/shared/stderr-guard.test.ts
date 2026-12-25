import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayOptions, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";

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
	const components: Component[] = [];
	const terminal = { rows, columns: 200 };
	let renders = 0;
	const tui = {
		terminal, ownsTerminal: true, stopped: false,
		requestRender() { renders++; },
		showOverlay(component: Component, options: OverlayOptions) {
			overlays.push(options);
			components.push(component);
			return { hide() {} };
		},
	} as unknown as TUI;
	return { tui, terminal, overlays, components, renders: () => renders };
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

test("split UTF-8, CRLF and partial lines update the modal without inflating toast counts", t => {
	const { tui, components, renders } = fakeTui();
	const buffer = new StderrLogBuffer();
	const stream = { isTTY: true, write: () => false } as unknown as typeof process.stderr;
	const uninstall = installStderrInterceptor(() => tui, buffer, getTheme, stream);
	t.after(uninstall);
	t.after(dismissStderrModal);
	const bytes = Buffer.from("中");
	stream.write(bytes.subarray(0, 1));
	assert.equal(buffer.getCount(), 0);
	assert.equal(stream.write("\x07"), false);
	stream.write(bytes.subarray(1, 2));
	stream.write(bytes.subarray(2));
	const first = buffer.getEntries()[0];
	assert.equal(first.plain, "中");
	stream.write("文\r");
	stream.write("\nsecond");
	assert.equal(buffer.getEntries()[0], first);
	assert.deepEqual(buffer.getEntries().map(e => e.plain), ["中文", "second"]);
	assert.equal(components.length, 1);
	assert.match(components[0].render(90).join(""), /2 logs/);

	showStderrModal(tui, buffer, getTheme);
	const before = renders();
	stream.write("\x1b[3");
	stream.write("1m part\x1b[0m");
	assert.ok(renders() > before);
	assert.match(components[1].render(90).join("\n"), /second part/);
	assert.match(buffer.toPlainText(), /second part$/);
	assert.equal(buffer.getCount(), 2);
});

test("control sequences never reach a partial display or copy, at any string or UTF-8 split", () => {
	const controls = [
		"\x1b[38;5;214m", "\x1b[?25l", "\x1b[2K", "\x1b[1 q", "\x1b(B",
		"\x1b]8;;fixture-中文\x1b\\", "\x1b]0;title\x07", "\x1b_private\x1b\\",
		"\x1bPdata\x1b\\", "\x1b^private\x1b\\", "\x1bXprivate\x1b\\",
		"\u009b31m", "\u009dtitle\u009c", "\u009fpayload\u009c",
		"\x00\x08\x07\x7f", "\x1b[?25h",
	];
	for (const control of controls) {
		for (const input of [control, Buffer.from(control)]) {
			for (let cut = 0; cut <= input.length; cut++) {
				const buffer = new StderrLogBuffer();
				assert.equal(buffer.append("before"), 1);
				const row = buffer.getEntries()[0];
				for (const part of [input.slice(0, cut), input.slice(cut)]) {
					assert.equal(buffer.append(part), 0);
					assert.equal(row.plain, "before", `split ${cut} of ${JSON.stringify(control)}`);
					assert.equal(buffer.toPlainText(), `[${row.timeStr}] before`);
				}
				assert.equal(buffer.append("中文 after\n"), 0);
				assert.equal(row.plain, "before中文 after");
				assert.equal(row.raw, `before${control}中文 after`);
				assert.equal(buffer.toPlainText(), `[${row.timeStr}] before中文 after`);
			}
		}
	}
});

test("CSI ends at its own final byte and preserves the following diagnostic", () => {
	const buffer = new StderrLogBuffer();
	buffer.append("start\x1b[?25lmessage\x1b[?25h OK\t中文\r");
	buffer.append("\nnext\x1b[0m\n");
	assert.deepEqual(buffer.getEntries().map(entry => entry.plain), ["startmessage OK\t中文", "next"]);
});

test("a split BEL terminator is captured once; the next standalone bell still forwards backpressure", async t => {
	const { tui } = fakeTui();
	const forwarded: unknown[][] = [];
	const stream = {
		isTTY: true,
		write(...args: unknown[]) {
			forwarded.push(args);
			const callback = args.at(-1);
			if (typeof callback === "function") callback();
			return false;
		},
	} as unknown as typeof process.stderr;
	const buffer = new StderrLogBuffer();
	const release = installStderrInterceptor(() => tui, buffer, getTheme, stream);
	t.after(release);
	const modal = new StderrModalComponent({ tui, buffer, getTheme, onClose() {} });
	t.after(() => modal.dispose());
	const completed: string[] = [];
	for (const bell of ["\x07", new Uint8Array([7])]) {
		buffer.clear();
		for (const part of ["left\x1b", "]0;", Buffer.from("private")]) {
			stream.write(part);
			assert.doesNotMatch(modal.render(80).join("\n"), /private|\]0;/);
			assert.equal(buffer.getEntries()[0].plain, "left");
			assert.equal(buffer.toPlainText(), `[${buffer.getEntries()[0].timeStr}] left`);
		}
		const captured = (error?: Error | null) => {
			assert.equal(error, null);
			completed.push("captured");
		};
		const forwardedBell = () => { completed.push("forwarded"); };
		assert.equal(stream.write(bell, captured), true);
		assert.equal(completed.length, 0);
		await new Promise<void>(resolve => process.nextTick(resolve));
		assert.equal(forwarded.length, 0);
		assert.equal(stream.write(bell, forwardedBell), false);
		assert.deepEqual(forwarded.pop(), [bell, forwardedBell]);
		assert.deepEqual(completed.splice(0), ["captured", "forwarded"]);
		stream.write("right\n");
		assert.equal(buffer.getEntries()[0].plain, "leftright");
	}
});

test("oversized controls stay discarded through termination; line and stream boundaries recover", () => {
	for (const [start, end] of [["\x1b]0;", "\x07"], ["\x1b_", "\x1b\\"], ["\x1b[", "m"]]) {
		const buffer = new StderrLogBuffer();
		buffer.append("left" + start);
		const row = buffer.getEntries()[0];
		for (let i = 0; i < 80; i++) {
			buffer.append("1".repeat(1024));
			assert.equal(row.plain, "left");
			assert.equal(row.raw, "left");
			assert.equal(buffer.toPlainText(), `[${row.timeStr}] left`);
		}
		for (const char of "222" + end) {
			buffer.append(char);
			assert.equal(buffer.toPlainText(), `[${row.timeStr}] left`);
		}
		buffer.append("right\n");
		assert.equal(row.plain, "leftright");
		assert.equal(row.raw, "leftright");
		buffer.append("one" + start + "123\r");
		buffer.append("\ntwo" + start);
		buffer.endStream();
		buffer.append("three" + start);
		assert.deepEqual(buffer.getEntries().map(entry => entry.plain), ["leftright", "one", "two", "three"]);
		buffer.clear();
		buffer.append("fresh");
		assert.equal(buffer.getEntries()[0].plain, "fresh");
	}
});

test("split terminators resume within the same write, and discarded rows cannot poison the retained tail", () => {
	const buffer = new StderrLogBuffer();
	const parts = [
		["a\x1b]0;private\x1b", "a"],
		["\\b\x1b_omitted\x1b", "ab"],
		["\\c\x1b[31", "abc"],
		["中文\x1b]more", "abc中文"],
		["\x18next", "abc中文next"],
	];
	for (const [part, expected] of parts) {
		buffer.append(Buffer.from(part));
		const [row] = buffer.getEntries();
		assert.equal(row.plain, expected);
		assert.equal(buffer.toPlainText(), `[${row.timeStr}] ${expected}`);
	}
	buffer.append("\x1b]unfinished");
	buffer.append("\n" + "retained\n".repeat(1000));
	assert.equal(buffer.getEntries()[0].plain, "retained");
});

test("clear and uninstall disconnect partial lines and bytes, even under a later write wrapper", t => {
	const { tui } = fakeTui();
	const buffer = new StderrLogBuffer();
	const incomplete = Buffer.from("中").subarray(0, 1);
	const forwarded: unknown[][] = [];
	const stream = {
		isTTY: true,
		write(...args: unknown[]) { forwarded.push(args); return false; },
	} as unknown as typeof process.stderr;
	let lookups = 0;
	const uninstall = installStderrInterceptor(() => { lookups++; return tui; }, buffer, getTheme, stream);
	t.after(uninstall);
	stream.write("before");
	stream.write(incomplete);
	buffer.clear();
	stream.write("after");
	stream.write(incomplete);
	assert.deepEqual(buffer.getEntries().map(e => e.plain), ["after"]);

	const guarded = stream.write;
	const later = function (this: typeof stream) { return Reflect.apply(guarded, this, arguments); };
	stream.write = later;
	uninstall();
	uninstall();
	const before = lookups;
	assert.equal(stream.write, later);
	assert.equal(stream.write("forward", "utf8"), false);
	assert.deepEqual(forwarded, [["forward", "utf8"]]);
	assert.equal(lookups, before);

	const release = installStderrInterceptor(() => tui, buffer, getTheme, stream);
	t.after(release);
	stream.write("fresh");
	assert.deepEqual(buffer.getEntries().map(e => e.plain), ["after", "fresh"]);
	buffer.append("\r");
	buffer.clear();
	assert.equal(buffer.append("\n"), 1);
});

test("oversized batches count all new lines but retain only the ordered tail and its open row", () => {
	const buffer = new StderrLogBuffer();
	const counts: number[] = [];
	buffer.subscribe(count => counts.push(count));
	buffer.append("old\npart");
	const batch = Array.from({ length: 1_500 }, (_, i) => `row-${i}`).join("\r\n");
	assert.equal(buffer.append(`ial\n${batch}`), 1_500);
	const entries = buffer.getEntries();
	assert.equal(entries.length, 1_000);
	assert.equal(entries[0].plain, "row-500");
	assert.equal(entries[0].id, 503);
	assert.equal(buffer.append("!"), 0);
	assert.equal(entries.at(-1)?.plain, "row-1499!");
	assert.equal(buffer.append("\n\nnext\n"), 2);
	assert.deepEqual(entries.slice(-3).map(e => e.plain), ["row-1499!", "", "next"]);
	assert.equal(entries.at(-1)?.id, 1_504);
	assert.deepEqual(counts, [2, 1_500, 0, 2]);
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
