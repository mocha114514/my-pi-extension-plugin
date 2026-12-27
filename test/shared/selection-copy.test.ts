import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import {
	CURSOR_MARKER,
	encodeKitty,
	HStack,
	Markdown,
	ScrollView,
	Text,
	stripTerminalSequences,
	TuiAltScreen,
	TuiMainScreen,
	type Terminal,
} from "@earendil-works/pi-tui";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import { expandPathLinks } from "../../mpep/path-links/paths.ts";
import { readFullscreenLines } from "../../mpep/shared/fullscreen-lines.ts";
import { installSelectionCopy } from "../../mpep/shared/selection/copy.ts";
import {
	decorateFrame,
	markTableLine,
	markWrapLines,
	parseSelectionMarkers,
	SELECTION_MARKER_PREFIX,
} from "../../mpep/shared/selection/markers.ts";
import { planSelection, planSelectionHighlight, setCopiedTextExpander } from "../../mpep/shared/selection/plan.ts";
import { UserBubbleBox } from "../../mpep/user-bubble/bubble-component.ts";

const RESET = "\x1b[0m\x1b]8;;\x07";
const UP = "\x1b[1A";
const CLEAR = "\x1b[2K";
const PRIVATE_OSC = "\x1b]777;mpep";

// Exercise Pi's actual rendering, diff and selection code. Only the terminal is
// synthetic: capture the byte stream after all writer chunks have been joined.
class RecordingTerminal implements Terminal {
	kittyProtocolActive = false;
	private output = "";
	input?: (data: string) => void;

	constructor(public columns: number, public rows: number) {}

	start(onInput: (data: string) => void) { this.input = onInput; }
	write(data: string) { this.output += data; }
	take() {
		const output = this.output;
		this.output = "";
		assert.ok(!output.includes(PRIVATE_OSC), "neither selection nor transport OSC may reach the terminal");
		return output;
	}
	stop() {}
	async drainInput() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
}

test("regular: only adjacent prose and code parts wrap; Pi owns resets, cursor, images and unrelated OSC", (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(8, 8);
	const tui = new TuiMainScreen(terminal);
	const body = { role: "body", left: 1, right: 1, src: 0, partCount: 2 } as const;
	const code = decorateFrame([
		{ ...body, line: "│code01│", part: 0 },
		{ ...body, line: "│code02│", part: 1 },
		{ ...body, line: "│next  │", part: 0, src: 1, partCount: 1 },
	], 8, ["code01code02", "next"]);
	const image = encodeKitty("AAAA", { imageId: 33, columns: 2, rows: 1, moveCursor: false });
	const other = "\x1b]777;other;ok\x07\x1b]8;;https://example.org\x07";
	const lines = Object.freeze([
		...markWrapLines(["prose", "tail"], "prose tail"),
		...code,
		...markWrapLines([image], "image"),
		`\x1b]133;A\x07${other}a\t${CURSOR_MARKER}b`,
	]);
	tui.addChild({ render: () => lines, invalidate() {} });
	tui.renderNow();
	const output = terminal.take();
	assert.equal(output.split(`${UP}\x1b[8G`).length - 1, 2);
	assert.ok(output.includes(`prose${RESET}\r\n${UP}\x1b[8G${RESET}  \rtail`));
	assert.ok(output.includes(`│code01│${RESET}\r\n${UP}\x1b[8G│${RESET} \r│code02│${RESET}\r\n│next  │`));
	assert.ok(output.includes(`${image}\r\n${other}a   b${RESET}`));
	assert.ok(!output.includes(CURSOR_MARKER) && !output.includes("\x1b]133;A"));
	assert.ok(output.endsWith("\x1b[5G"));
	assert.ok(tui.render(8)[0]!.includes(SELECTION_MARKER_PREFIX), "component cache retains selection metadata");
	assert.ok(!tui.captureRenderState().previousLines.join("").includes(PRIVATE_OSC));
});

test("regular: a changed edge re-diffs its unchanged successor, but a broken group keeps Pi's hard clear", (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(8, 3);
	const tui = new TuiMainScreen(terminal);
	let lines = markWrapLines(["1234567A", "tail"], "1234567Atail");
	tui.addChild({ render: () => lines, invalidate() {} });
	tui.renderNow();
	terminal.take();
	lines = [lines[0]!.slice(0, -1) + "B", lines[1]!];
	tui.renderNow();
	assert.ok(terminal.take().includes(`${CLEAR}${UP}\x1b[8GB${RESET} \rtail`));

	// Identical visible text, but the second row no longer belongs to the first.
	lines = [markWrapLines(["1234567B", "tail"], "1234567Btail")[0]!, lines[1]!];
	tui.renderNow();
	assert.ok(terminal.take().includes(`${CLEAR}tail`));
});

test("bubbles retain raw frame identity across redraws without merging identical prompts", () => {
	const bubble = () => {
		const box = new UserBubbleBox();
		box.addChild({ render: () => ["repeat"], invalidate() {} });
		return box;
	};
	const first = bubble();
	const lines = first.render(20);
	const id = parseSelectionMarkers(lines[0]!).frame?.id;
	assert.notEqual(id, undefined);
	assert.deepEqual(first.render(20), lines);
	first.invalidate();
	assert.equal(parseSelectionMarkers(first.render(12)[0]!).frame?.id, id);
	assert.deepEqual(first.render(20), lines);
	const other = bubble().render(20);
	assert.notEqual(parseSelectionMarkers(other[0]!).frame?.id, id);
	const both = [...lines, ...other];
	const plan = planSelection(
		both,
		{ start: { row: 0, col: 0 }, end: { row: both.length - 1, col: 19 } },
		() => ({ start: 0, end: 20 }),
	);
	assert.deepEqual(plan?.lines, ["repeat", "repeat"]);
});

test("a mounted Pi prompt keeps narrow OSC 133 zones and drops even cached nested markers after disposal", async (t) => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/selection-copy", `agent-${process.pid}`);
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { initTheme, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { setupUserBubble } = await import("../../mpep/user-bubble/patcher.ts");
	initTheme("dark");
	const dispose = setupUserBubble();
	t.after(dispose);
	const prompt = new UserMessageComponent("hi");
	const narrow = prompt.render(4);
	assert.ok(narrow[0]!.startsWith("\x1b]133;A\x07"));
	assert.ok(narrow.at(-1)!.startsWith("\x1b]133;B\x07\x1b]133;C\x07"));
	const box = prompt.children[0];
	assert.ok(box instanceof UserBubbleBox);
	const cached = markWrapLines(["hi"], "hi");
	box.clear();
	box.addChild({ render: () => cached, invalidate() {} });
	assert.ok(prompt.render(20).join("").includes(PRIVATE_OSC));
	// On a signal Pi disposes extensions before the final regular-screen repaint.
	dispose();
	prompt.invalidate();
	for (const width of [20, 4]) {
		const transcript = prompt.render(width).join("");
		assert.ok(!transcript.includes(PRIVATE_OSC));
		assert.ok(transcript.startsWith("\x1b]133;A\x07"));
		assert.match(stripTerminalSequences(transcript), /hi/);
	}
	assert.ok(cached[0]!.includes(PRIVATE_OSC), "the child cache was not mutated");
});

test("fullscreen: Pi-loaded Markdown and bubbles keep prior code out of a paragraph drag", async (t) => {
	const cwd = process.cwd();
	const previous = process.env.PI_CODING_AGENT_DIR;
	const agentDir = resolve(cwd, "vb-test/selection-copy", randomUUID());
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});

	const sdk = await import("@earendil-works/pi-coding-agent");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { resolve: resolveModule } = await import("import-meta-resolve");
	const entry = resolveModule("@earendil-works/pi-coding-agent", pathToFileURL(resolve(cwd, "package.json")).href);
	const { loadExtensions } = await import(new URL("./core/extensions/loader.js", entry).href);
	assert.equal(sdk.getAgentDir(), agentDir);
	sdk.initTheme("dark", false);

	// Pi loads each entry in its own module graph. Importing all three factories
	// directly in this test would accidentally give them one module-local counter.
	const paths = ["turn-fold", "markdown-enhancer", "user-bubble"].map(name => resolve(cwd, "mpep", name, "index.ts"));
	const loaded = await loadExtensions(paths, cwd);
	const runner = new sdk.ExtensionRunner(
		loaded.extensions, loaded.runtime, cwd, sdk.SessionManager.inMemory(cwd), {} as ModelRegistry,
	);
	t.after(async () => { await runner.emit({ type: "session_shutdown", reason: "quit" }); });
	assert.deepEqual(loaded.errors, []);
	const transforms = runner.getMarkdownTransformers();
	const prompt = (text: string) => new sdk.UserMessageComponent(text, undefined, 1, transforms);
	const terminal = new RecordingTerminal(48, 24);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: true,
		copySelection: async text => { copied.push(text); return true; },
	});
	const message = fauxAssistantMessage("~~~\nOLD_ONE\nOLD_TWO\n~~~");
	await runner.emit({ type: "message_start", message });
	await runner.emitMessageEnd({ type: "message_end", message });
	tui.addChild(prompt("HELLO"));
	tui.addChild(new sdk.AssistantMessageComponent(message, false, undefined, undefined, 1, transforms));
	tui.addChild(prompt("FIRST_PART\n\nLAST_PART"));
	tui.start();
	try {
		tui.renderNow();
		const lines = tui.getScreenLines().map(stripTerminalSequences);
		const first = lines.findIndex(line => line.includes("FIRST_PART"));
		const last = lines.findIndex(line => line.includes("LAST_PART"));
		assert.ok(first > 0 && last === first + 2);
		assert.ok(lines.slice(0, first).some(line => line.includes("OLD_TWO")));
		const x = lines[first].indexOf("FIRST_PART") + 1;
		const end = lines[last].indexOf("LAST_PART") + "LAST_PART".length;
		terminal.input!(`\x1b[<0;${x};${first + 1}M`);
		terminal.input!(`\x1b[<32;${end};${last + 1}M`);
		tui.renderNow();
		terminal.input!(`\x1b[<0;${end};${last + 1}m`);
		await Promise.resolve();
		assert.deepEqual(copied, ["FIRST_PART\n\nLAST_PART"]);

		const frames = tui.render(terminal.columns).map(line => parseSelectionMarkers(line).frame);
		const ids = frames.filter(frame => frame?.role === "top").map(frame => frame!.id);
		assert.equal(ids.length, 3);
		assert.equal(new Set(ids).size, 3);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("regular: stable bubble IDs do not replay history, and cached edges survive a real redraw", (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(16, 2);
	const tui = new TuiMainScreen(terminal);
	const bubble = new UserBubbleBox();
	bubble.addChild({ render: () => ["question"], invalidate() {} });
	const history = markWrapLines(["history", "continued"], "history continued");
	let status = "idle";
	tui.addChild(bubble);
	tui.addChild({ render: () => [...history, "hard", status], invalidate() {} });
	tui.renderNow();
	terminal.take();
	const initial = tui.fullRedraws;
	status = "busy";
	tui.renderNow();
	const delta = terminal.take();
	assert.equal(tui.fullRedraws, initial);
	assert.ok(delta.includes(`${CLEAR}busy`) && !delta.includes("question"));
	tui.renderNow();
	assert.equal(terminal.take(), "");

	// Pi reuses both history rows, but changing the bubble forces them to be written.
	bubble.setBorderFn((text) => `\x1b[31m${text}\x1b[0m`);
	tui.renderNow();
	assert.equal(tui.fullRedraws, initial + 1);
	assert.ok(terminal.take().includes(`${UP}\x1b[16G${RESET}  \rcontinued`));
});

test("regular: a reused offscreen predecessor protects the viewport top without moving up", (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(12, 2);
	class CountingScreen extends TuiMainScreen {
		prepared = 0;
		protected override prepareTextLine(line: string) {
			this.prepared++;
			return super.prepareTextLine(line);
		}
	}
	const tui = new CountingScreen(terminal);
	const [head, tail] = markWrapLines(["above", "tail"], "above tail");
	let suffix = "";
	tui.addChild({ render: () => [head!, tail! + suffix, "bottom"], invalidate() {} });
	tui.renderNow();
	terminal.take();
	tui.prepared = 0;
	suffix = "!";
	tui.renderNow();
	const delta = terminal.take();
	assert.equal(tui.prepared, terminal.rows);
	assert.ok(delta.includes("\r\x1b[12Xtail!") && !delta.includes(CLEAR) && !delta.includes(`${UP}\x1b[12G`));
});

test("regular: composite overlay markers are stripped even with no room for a wrap trigger", (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(12, 1);
	const tui = new TuiMainScreen(terminal);
	t.after(() => tui.stop({ preserveScreen: true }));
	tui.addChild({ render: () => markWrapLines(["base", "under"], "base under"), invalidate() {} });
	const overlay = tui.showOverlay({ render: () => markWrapLines(["overlay"], "overlay"), invalidate() {} }, {
		width: 8, anchor: "top-left",
	});
	tui.renderNow();
	const output = terminal.take();
	assert.ok(output.includes("overlay") && !output.includes(UP));
	overlay.hide();
	tui.renderNow();
	assert.ok(terminal.take().includes("under"));
});

test("partial wraps: follow the selected occurrence and keep slices if a predecessor is missing", (t) => {
	const selection = { start: { row: 2, col: 0 }, end: { row: 3, col: 3 } };
	const copyTail = (lines: string[]) => planSelection(lines, selection, () => ({ start: 0, end: 4 }))?.lines;
	const lines = markWrapLines(["aaaa", "bbbb", "aaaa", "bbbb"], "aaaa bbbb aaaabbbb");
	assert.deepEqual(copyTail(lines), ["aaaabbbb"]);
	lines[1] = "bbbb"; // Same visible text, but no longer a verified part of the group.
	assert.deepEqual(copyTail(lines), ["aaaa", "bbbb"]);

	setCopiedTextExpander(value => expandPathLinks(value, stripTerminalSequences));
	t.after(() => setCopiedTextExpander(null));
	const link = (target: string) => `\x1b]8;;https://example.org/${target}\x07link\x1b]8;;\x07`;
	const links = markWrapLines([link("one"), "tail", link("two"), "tail"], `${link("one")} tail ${link("two")} tail`);
	assert.deepEqual(copyTail(links), ["https://example.org/two tail"]);
});

for (const nested of [false, true]) {
	test(`fullscreen: ${nested ? "bubble" : "plain"} table drags preserve empty cell lines without widening the selection`, async t => {
		const { applyTablePatch, applyHtmlBreakPatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
		t.after(applyTablePatch());
		t.after(applyHtmlBreakPatch());
		t.after(installSelectionCopy());
		const plain = (value: string) => value;
		const table = new Markdown("", 1, 0, {
			heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
			quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: plain, italic: plain,
			underline: plain, strikethrough: plain,
		});
		const terminal = new RecordingTerminal(48, 18);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async value => { copied.push(value); return true; },
		});
		const bubble = new UserBubbleBox(1);
		if (nested) bubble.addChild(table);
		tui.addChild(nested ? bubble : table);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));

		async function drag(x: number, y: number, endX: number, endY: number) {
			tui.resetTextSelection();
			terminal.input!(`\x1b[<0;${x + 1};${y + 1}M`);
			terminal.input!(`\x1b[<32;${endX + 1};${endY + 1}M`);
			tui.renderNow();
			terminal.input!(`\x1b[<0;${endX + 1};${endY + 1}m`);
			assert.equal(await tui.copyActiveSelectionToClipboard(), true);
			return copied.pop();
		}

		const highlighted = (row: number) => {
			const span = tui.getScreenLines()[row].match(/\x1b\[7m(.*?)\x1b\[27m/);
			return span && stripTerminalSequences(span[1]);
		};
		for (const breaks of [1, 2, 3]) {
			table.setText(`|A|B|\n|---|---|\n|AX${"<br>".repeat(breaks)}BZ|CC|`);
			tui.renderNow();
			const lines = tui.getScreenLines().map(stripTerminalSequences);
			const top = lines.findIndex(line => line.includes("AX"));
			const bottom = lines.findIndex(line => line.includes("BZ"));
			assert.ok(top >= 0 && bottom === top + breaks);
			const left = lines[top].indexOf("AX");
			const right = lines[top].indexOf("CC");
			assert.ok(right > left);
			const cell = `AX${"\n".repeat(breaks)}BZ`;
			assert.equal(await drag(left, top, right + 1, bottom), cell + "\tCC");
			assert.equal(await drag(left, top, left + 1, bottom), cell);
			assert.equal(highlighted(top), "AX");
			if (breaks > 1) assert.equal(highlighted(top + 1), "  ");
			assert.equal(await drag(right, top, right + 1, bottom), "CC");
			// A partial row keeps its visual fields, including an empty field in each column.
			assert.equal(await drag(left + 1, top, right + 1, bottom), `X\tCC\n${"\t\n".repeat(breaks - 1)}BZ\t`);
			assert.equal(highlighted(top), lines[top].slice(left + 1, right + 2));
			if (breaks > 1) {
				assert.equal(await drag(left, top, right + 1, top + 1), "AX\tCC\n\t");
				assert.equal(await drag(left, bottom - 1, right + 1, bottom), "\t\nBZ\t");
			}
		}
	});
}

test("an unmarked blank is not a table fragment and ordinary paragraphs retain their indentation", () => {
	const columns = () => ({ start: 0, end: 12 });
	const selection = { start: { row: 0, col: 0 }, end: { row: 2, col: 11 } };
	const prose = [...markWrapLines(["  first"], "  first"), "", ...markWrapLines(["  last"], "  last")];
	assert.deepEqual(planSelection(prose, selection, columns)?.lines, ["  first", "", "  last"]);

	const cells = [{ start: 0, end: 6 }];
	const interrupted = [
		markTableLine("  AX  ", 23, 0, cells, [["  AX\nmissing\n  BZ"]]),
		"   ",
		markTableLine("  BZ  ", 23, 0, cells),
	];
	const partial = planSelection(interrupted, selection, columns);
	assert.deepEqual(partial?.lines, ["  AX", "  BZ"]);
	assert.equal(partial?.highlight.has(1), false);
});

test("drag and copy clip the same table and code spans without needing source payloads for drag", () => {
	const table = [
		markTableLine("──────", 1, -1, [], [["ab", "cd"]]),
		markTableLine("│ab│cd", 1, 0, [{ start: 1, end: 3 }, { start: 4, end: 6 }]),
	];
	const body = { role: "body", left: 1, right: 1, src: 0, partCount: 2 } as const;
	const code = decorateFrame([
		{ ...body, line: "│abcd│", part: 0 },
		{ ...body, line: "│efgh│", part: 1 },
	], 6, ["abcdefgh"]);
	const selection = { start: { row: 0, col: 0 }, end: { row: 1, col: 5 } };
	const columns = () => ({ start: 0, end: 6 });
	for (const lines of [table, code]) {
		const plan = planSelection(lines, selection, columns);
		assert.ok(plan?.highlight.size);
		assert.deepEqual(planSelectionHighlight(lines, selection, columns), plan.highlight);
	}
	assert.equal(parseSelectionMarkers(table[0]!, false).tableRows, undefined);
	assert.equal(parseSelectionMarkers(code[0]!, false).frameSource, undefined);
});

test("fullscreen: highlight before stripping, rejoin selected prose, and restore hooks on last release", async (t) => {
	const hooks = () => [
		Reflect.get(TuiMainScreen.prototype, "prepareFrame"),
		Reflect.get(TuiMainScreen.prototype, "doRender"),
		Reflect.get(TuiAltScreen.prototype, "doRender"),
		Reflect.get(TuiAltScreen.prototype, "applyLineResets"),
		Reflect.get(TuiAltScreen.prototype, "applySelection"),
	];
	const original = hooks();
	const first = installSelectionCopy();
	const last = installSelectionCopy();
	t.after(last);
	first();
	first();
	const terminal = new RecordingTerminal(16, 3);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => { copied.push(text); return true; },
	});
	const snapshots = t.mock.method(tui, "getScreenLines");
	const expand = t.mock.fn(stripTerminalSequences);
	setCopiedTextExpander(expand);
	t.after(() => setCopiedTextExpander(null));
	const lines = markWrapLines(["alpha", "beta"], "alpha beta");
	tui.addChild({ render: () => lines, invalidate() {} });
	tui.start();
	try {
		tui.renderNow();
		assert.ok(terminal.take().includes(`${CLEAR}\x1b[?7h${UP}\x1b[16G${RESET}  \r\x1b[?7lbeta`));
		terminal.input!("\x1b[<0;1;1M");
		terminal.input!("\x1b[<32;4;2M");
		tui.renderNow();
		assert.equal(expand.mock.callCount(), 0, "dragging must not build clipboard text");
		terminal.input!("\x1b[<0;4;2m");
		tui.renderNow();
		assert.ok(terminal.take().includes("\x1b[7m"));
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.ok(expand.mock.callCount() > 0);
		assert.deepEqual(copied, ["alpha beta"]);
		assert.equal(snapshots.mock.callCount(), 0, "scroll selections use the document, not screen snapshots");
	} finally {
		tui.stop();
	}
	assert.ok(terminal.take().includes("alpha"), "the fullscreen exit document is stripped without a decoder");
	last();
	assert.deepEqual(hooks(), original);
	assert.ok(!Object.hasOwn(terminal, "write"));
});

test("fullscreen: a public-only renderer supplies fresh rows when borrowing is unavailable", () => {
	const host = {
		rows: ["before"],
		getScreenLines() { return [...this.rows]; },
	};
	assert.deepEqual(readFullscreenLines(host, "borrow"), ["before"]);
	host.rows = ["after"];
	assert.deepEqual(readFullscreenLines(host, "borrow"), ["after"]);
	assert.equal(readFullscreenLines({}, "borrow"), undefined);
});

for (const scenario of [
	"forward", "reverse", "overlay", "panel origin", "rail", "flash", "indicator", "scroll", "resize", "replacement",
	"transient cover", "wide boundary", "detour",
]) {
	test(`fullscreen: a non-capturing panel and a bubble drag — ${scenario}`, async t => {
		t.after(installSelectionCopy());
		const short = scenario === "indicator" || scenario === "scroll";
		const terminal = new RecordingTerminal(41, short ? 4 : 10);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: true,
			copySelection: async text => { copied.push(text); return true; },
			scrollToEndIndicator: scenario === "indicator" ? () => "MORE" : undefined,
		});
		const bubble = new UserBubbleBox();
		const first = "  literal │ ▲ Copied!  ";
		const last = scenario === "wide boundary" ? "  012中" : "  0123456789abcdefghijk";
		let lines = [...markWrapLines([first], first), "secret", ...markWrapLines([last], last)];
		bubble.addChild({ render: () => lines, invalidate() {} });
		const chat = new ScrollView(bubble, { primary: true, follow: "end" });
		tui.setLayoutRoot(new HStack([
			{ component: chat, grow: 1, basis: 0 },
			{ component: new Text("▲\n▲\n▲\n▲", 0, 0), basis: 1, shrink: 0 },
		]));
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		const panel = (row: number, col: number) => {
			const handle = tui.showOverlay(new Text("PANEL!", 0, 0), { row, col, width: 6, nonCapturing: true });
			t.after(() => handle.hide());
			return handle;
		};
		panel(short ? 0 : 8, 12);
		tui.renderNow();
		if (short) chat.scrollToStart();
		const cover = scenario === "panel origin" ? panel(1, 3) : undefined;
		if (scenario === "overlay") panel(2, 3);
		// Cover only the right cell. Pi blanks the left cell during compositing.
		if (scenario === "wide boundary") panel(3, 9);
		if (scenario === "flash") {
			// Flash rows are composited after selection, outside the overlay stack.
			tui.flash("first");
			tui.flash("second");
			tui.flash("MASK".repeat(10));
		}
		tui.renderNow();
		const mouse = (button: number, x: number, y: number, release = false) =>
			terminal.input!(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
		const reverse = scenario === "reverse";
		const x = reverse ? 3 : scenario === "rail" ? 40 : 3 + last.length - 1;
		const y = reverse ? 1 : 3;
		mouse(0, reverse ? 3 + last.length - 1 : 3, reverse ? 3 : 1);
		cover?.hide();
		if (scenario === "resize") terminal.columns++;
		if (scenario === "replacement") lines = [...lines]; // Same paint, different document output.
		if (cover || scenario === "resize" || scenario === "replacement") tui.renderNow();
		if (scenario === "detour") mouse(32, 13, 8);
		mouse(32, x, y);
		tui.renderNow();
		if (scenario === "transient cover") {
			const notice = panel(2, 3);
			tui.renderNow();
			notice.hide();
			tui.renderNow();
		}
		if (scenario === "scroll") chat.scrollToEnd(); // Pending, not painted yet.
		mouse(0, x, y, true);
		assert.equal(copied.length, 1, "the release callback reads synchronously");
		assert.equal(Reflect.get(tui, "selectionAnchor").scrollView, undefined);
		assert.ok(await tui.copyActiveSelectionToClipboard());
		assert.equal(copied[1], copied[0]);
		if (scenario === "forward" || reverse) {
			assert.equal(copied[0], `${first}\nsecret\n${last}`);
		} else {
			// A flash covers the rail too, but the next row's left edge stays visible.
			assert.match(copied[0]!, /\n │ /, "mixed or stale selections keep the screen frame");
			if (scenario === "overlay" || scenario === "flash") {
				assert.ok(!copied[0]!.includes("secret"));
				assert.ok(copied[0]!.includes(scenario === "overlay" ? "PANEL!" : "MASK"));
			}
			if (scenario === "indicator") assert.ok(copied[0]!.includes("MORE"));
			if (scenario === "wide boundary") assert.ok(!copied[0]!.includes("中"));
		}
	});
}

test("fullscreen: a screen selection borrows during drag and takes one fresh snapshot for copy", async (t) => {
	t.after(installSelectionCopy());
	const terminal = new RecordingTerminal(16, 3);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => { copied.push(text); return true; },
	});
	const snapshots = t.mock.method(tui, "getScreenLines");
	let first = "old";
	// A plain layout root bypasses Pi's implicit transcript ScrollView.
	tui.setLayoutRoot({ render: () => [first, "mid", "end"], invalidate() {} });
	tui.start();
	try {
		tui.renderNow();
		assert.equal(tui.hasActiveSelection(), false);
		terminal.input!("\x1b[<0;1;1M");
		terminal.input!("\x1b[<32;3;2M");
		tui.renderNow();
		terminal.input!("\x1b[<32;3;3M");
		tui.renderNow();
		terminal.input!("\x1b[<0;3;3m");
		first = "new";
		tui.renderNow();
		assert.ok(terminal.take().includes("\x1b[7m"));
		assert.equal(snapshots.mock.callCount(), 0);
		assert.equal(await tui.copyActiveSelectionToClipboard(), true);
		assert.deepEqual(copied, ["new\nmid\nend"]);
		assert.equal(snapshots.mock.callCount(), 1);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("fullscreen: link hover follows repaints without snapshots and leaves click versus drag to Pi", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new RecordingTerminal(40, 6);
	const opened: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		openUrl: (url) => opened.push(url),
	});
	const snapshots = t.mock.method(tui, "getScreenLines");
	const originalInput = Reflect.get(tui, "handleViewportInput");
	const originalOpen = Reflect.get(tui, "openUrl");
	const links = installPathLinkInteraction({ theme: () => ({ fg: (_, text) => text }) });
	let href = "https://example.org/old";
	tui.addChild({ render: () => [`\x1b]8;;${href}\x07link\x1b]8;;\x07`], invalidate() {} });
	tui.start();
	try {
		assert.equal(links.attach(tui), true);
		tui.renderNow();
		const hover = "\x1b[<35;1;1M";
		terminal.input!(hover);
		t.mock.timers.tick(159);
		assert.equal(tui.hasOverlay(), false);
		href = "https://example.org/new";
		tui.renderNow();
		terminal.input!(hover);
		t.mock.timers.tick(159);
		assert.equal(tui.hasOverlay(), false, "the old preview was cancelled");
		t.mock.timers.tick(1);
		tui.renderNow();
		assert.ok(stripTerminalSequences(terminal.take()).includes(href));

		terminal.input!("\x1b[<0;1;1M");
		terminal.input!("\x1b[<32;3;1M");
		terminal.input!("\x1b[<0;3;1m");
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(opened, []);
		terminal.input!("\x1b[<0;1;1M");
		terminal.input!("\x1b[<0;1;1m");
		assert.deepEqual(opened, [href]);
		terminal.input!(hover);
		links.dispose();
		t.mock.timers.tick(160);
		assert.equal(tui.hasOverlay(), false);
		assert.equal(snapshots.mock.callCount(), 0);
		assert.equal(Reflect.get(tui, "handleViewportInput"), originalInput);
		assert.equal(Reflect.get(tui, "openUrl"), originalOpen);
	} finally {
		links.dispose();
		tui.stop({ preserveScreen: true });
	}
});
