import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

async function setup(t: TestContext) {
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");
	const { NavigationPanel } = await import("../../mpep/turn-navigator/navigation-panel.ts");
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	t.after(() => nav.dispose());

	function viewport() {
		const f = transcriptFixture();
		t.after(() => f.tui.stop({ preserveScreen: true }));
		assert.ok(nav.attach(f.tui));
		function paint() {
			f.tui.renderNow();
			f.tui.renderNow(); // The rail follows the transcript frame.
			return f.screen().slice(0, f.transcript.viewportHeight);
		}
		function row(glyph: string) {
			const y = paint().findIndex(line => line.endsWith(glyph));
			assert.ok(y >= 0, `missing rail glyph ${glyph}`);
			return y;
		}
		function click(y: number, ctrl = false) {
			const x = f.terminal.columns - 1;
			const button = ctrl ? 16 : 0;
			f.terminal.mouse(button, x, y);
			f.terminal.mouse(button, x, y, true);
		}
		paint();
		return { ...f, paint, row, click };
	}
	return { viewport, NavigationPanel, nav };
}

for (const rail of [false, true]) {
	for (const scrolling of [false, true]) {
		const target = rail ? "marker" : "adjacent cell";
		test(`transcript drag ends on the ${target} (auto-scroll=${scrolling})`, async t => {
			const { viewport } = await setup(t);
			const { Text } = await import("@earendil-works/pi-tui");
			const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
			t.mock.timers.enable({ apis: ["setInterval"] });
			const f = viewport();
			const copies: string[] = [];
			// Keep Pi's release and copy-on-select path intact; replace only its output sink.
			assert.ok(Reflect.set(f.tui, "copySelection", async (text: string) => {
				copies.push(text);
				return true;
			}));
			f.tui.setCopyOnSelect(true);
			f.chat.clear();
			f.chat.addChild(new UserMessageComponent("first"));
			f.chat.addChild(new Text(Array<string>(40).fill("0123456789").join("\n"), 0, 0));
			f.chat.addChild(new UserMessageComponent("last"));
			f.paint();
			f.transcript.scrollTo(8);
			const y = f.row("─"); // An accidental click would jump to the last turn.
			const x = f.terminal.columns - (rail ? 1 : 2);
			const mouse = f.terminal.mouse.bind(f.terminal);
			assert.ok(y > 1 && y < f.transcript.viewportHeight - 1);
			mouse(0, 1, y - 1);
			mouse(32, 4, scrolling ? f.transcript.viewportHeight - 1 : y - 1);
			if (scrolling) {
				// A release can arrive on the rail without a preceding motion there.
				assert.ok(Reflect.get(f.tui, "selectionAutoScrollTimer"));
				t.mock.timers.tick(50);
				assert.equal(f.transcript.scrollTop, 9);
				f.paint();
			} else {
				mouse(32, x, y);
			}
			const focusBeforeRelease = Reflect.get(f.tui, "selectionFocus").col;
			assert.deepEqual(copies, []);
			mouse(0, x, y, true);
			t.mock.timers.tick(100);
			f.paint();
			const selected = scrolling ? "123456789\n0123456789\n0123456789" : "123456789\n0123456789";
			assert.deepEqual({
				pressed: Reflect.get(f.tui, "selectionPressActive"),
				scrolling: !!Reflect.get(f.tui, "selectionAutoScrollTimer"),
				top: f.transcript.scrollTop,
				text: Reflect.get(f.tui, "getActiveSelectionText").call(f.tui),
				copies,
			}, { pressed: false, scrolling: false, top: scrolling ? 9 : 8, text: selected, copies: [selected] });
			if (!scrolling) assert.equal(focusBeforeRelease, f.terminal.columns - 2, "drag reaches the last transcript cell");
		});
	}
}

test("a marker press dragged into the transcript and back neither selects nor jumps", async t => {
	const { viewport } = await setup(t);
	const f = viewport();
	const y = f.row("─");
	const x = f.terminal.columns - 1;
	const before = f.transcript.scrollTop;
	f.terminal.mouse(0, x, y);
	f.terminal.mouse(32, 3, y);
	f.terminal.mouse(32, x, y);
	f.terminal.mouse(0, x, y, true);
	assert.equal(f.tui.hasActiveSelection(), false);
	assert.equal(f.transcript.scrollTop, before);
	f.click(y);
	assert.ok(f.transcript.scrollTop < before);
});

test("Pi delivers Ctrl-left to the rail on markers and outside the marker band", async t => {
	const { viewport, NavigationPanel } = await setup(t);
	const f = viewport();
	const mouse = t.mock.method(NavigationPanel.prototype, "handleMouse");
	const marker = f.row("─");
	assert.ok(f.row("▲") > 0);
	for (const y of [0, marker]) {
		f.click(y, true);
		const events = mouse.mock.calls.map(call => call.arguments[0]).filter(event => event.y === y);
		assert.ok(events.some(event => event.type === "press" && event.ctrl && event.button === "left"));
		assert.ok(events.some(event => event.type === "click" && event.ctrl && event.button === "left"));
	}
});

test("Ctrl-left swaps actual viewport tops after wheel scrolling, including both edges of the rail", async t => {
	const { viewport } = await setup(t);
	const f = viewport();
	const bottom = f.transcript.scrollTop;
	assert.ok(bottom > 0 && f.transcript.isFollowingEnd);
	const first = f.row("─");
	f.click(first, true); // No saved position: the modifier must not fall through to a jump.
	assert.equal(f.transcript.scrollTop, bottom);
	f.click(first);
	const landing = f.transcript.scrollTop;
	assert.ok(landing < bottom);
	f.paint();
	f.terminal.mouse(65, 3, 2);
	const reading = f.transcript.scrollTop;
	assert.ok(reading > landing && reading < bottom);
	const line = f.paint()[0];
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, bottom);
	assert.equal(f.transcript.isFollowingEnd, true);
	f.click(f.transcript.viewportHeight - 1, true);
	assert.equal(f.transcript.scrollTop, reading);
	assert.equal(f.paint()[0], line);
	f.click(f.row("▲"), true);
	assert.equal(f.transcript.scrollTop, bottom);
	f.click(f.row("═"), true);
	assert.equal(f.transcript.scrollTop, reading);
});

test("the latest real jump replaces the saved position; a no-op jump does not", async t => {
	const { viewport } = await setup(t);
	const f = viewport();
	f.transcript.scrollToStart();
	f.click(f.row("▼"));
	const second = f.transcript.scrollTop;
	assert.ok(second > 0);
	f.click(f.row("▼"), true);
	assert.equal(f.transcript.scrollTop, 0);
	f.click(f.row("▲"), true);
	assert.equal(f.transcript.scrollTop, second);
	f.terminal.mouse(65, 2, 2);
	const beforeJump = f.transcript.scrollTop;
	assert.ok(beforeJump > second);
	f.click(f.row("▲"));
	const first = f.transcript.scrollTop;
	assert.ok(first < second);
	f.click(f.row("═"));
	assert.equal(f.transcript.scrollTop, first);
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, beforeJump);
});

test("reflow returns to the wrapped text, not to the old screen row or the beginning of the turn", async t => {
	const { viewport } = await setup(t);
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Text } = await import("@earendil-works/pi-tui");
	const f = viewport();
	const words = Array.from({ length: 420 }, (_, i) => "word" + String(i).padStart(3, "0"));
	f.document.clear();
	f.document.addChild(new UserMessageComponent("repeat"));
	f.document.addChild(new Text(words.join(" "), 0, 0));
	f.document.addChild(new UserMessageComponent("repeat"));
	f.document.addChild(new Text("other\n".repeat(30), 0, 0));
	f.paint();
	f.transcript.scrollTo(19);
	const word = f.paint()[0].match(/word\d+/)?.[0];
	assert.ok(word);
	f.click(f.row("─"));
	f.terminal.columns = 38;
	f.terminal.rows = 18;
	const away = f.paint()[0];
	assert.ok(!away.includes(word));
	f.click(0, true);
	assert.ok(f.transcript.scrollTop > 19);
	assert.ok(f.paint()[0].includes(word));
	f.click(0, true);
	assert.equal(f.paint()[0], away);
});

// Mount Pi's actual folded assistant as the last reply. Only the test oracle
// inspects the painted transcript for the expected absolute row.
async function foldedReply(t: TestContext, answer: string, work?: string) {
	const { viewport } = await setup(t);
	const { AssistantMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
	const { installActivityComponents } = await import("../../mpep/turn-fold/view/activity-components.ts");
	const state = await import("../../mpep/turn-fold/state/turn-manager.ts");
	const f = viewport();
	const dispose = installActivityComponents();
	t.after(() => {
		dispose();
		state.resetTurnState();
	});
	const message = fauxAssistantMessage([
		...(work ? [{ type: "text" as const, text: work }] : []),
		{ type: "thinking", thinking: "sample activity" },
		{ type: "text", text: answer },
	]);
	function replay() {
		state.syncFromSessionHistory([{ type: "message", message }]);
		f.chat.removeChild(f.chat.children.at(-1)!);
		const reply = new AssistantMessageComponent(message);
		f.chat.addChild(reply);
		f.paint();
		return reply;
	}
	const reply = replay();
	function rows(label: string) {
		const lines: string[] = Reflect.get(f.document, "childLines").joined;
		return lines.flatMap((line, index) => stripTerminalSequences(line).includes(label) ? [index] : []);
	}
	function leave(row: number) {
		f.transcript.scrollTo(row);
		f.paint();
		assert.equal(f.transcript.scrollTop, row);
		f.click(f.row("─"));
		f.paint();
		assert.ok(f.transcript.scrollTop < row);
		return f.transcript.scrollTop;
	}
	function expand(value: boolean) {
		state.setAllGlobalExpanded(value);
		f.paint();
	}
	return { ...f, message, reply, replay, rows, leave, expand, swap: () => f.click(0, true) };
}

test("Ctrl-click follows the same final answer through process expansion and collapse", async t => {
	const paragraphs = Array.from({ length: 45 }, (_, i) => "B" + i + " - sample paragraph");
	const f = await foldedReply(t, paragraphs.join("\n\n"));
	const [before] = f.rows("B29");
	const away = f.leave(before);
	f.expand(true);
	const [after] = f.rows("B29");
	assert.ok(after > before);
	f.swap();
	assert.equal(f.transcript.scrollTop, after);
	assert.match(f.paint()[0], /B29/);
	f.swap();
	assert.equal(f.transcript.scrollTop, away);
	f.expand(false);
	f.swap();
	assert.equal(f.transcript.scrollTop, before);
});

test("identical process and answer paragraphs cannot steal one another's return", async t => {
	const repeated = Array<string>(45).fill("same paragraph").join("\n\n");
	const f = await foldedReply(t, repeated, repeated);
	f.leave(f.rows("same paragraph")[29]);
	f.expand(true);
	const both = f.rows("same paragraph");
	assert.equal(both.length, 90);
	f.swap();
	assert.equal(f.transcript.scrollTop, both[45 + 29]);

	// In the other direction the original process text no longer exists on screen.
	const away = f.leave(both[29]);
	f.expand(false);
	f.swap();
	assert.equal(f.transcript.scrollTop, away);
	f.expand(true);
	f.swap();
	assert.equal(f.transcript.scrollTop, away);
});

test("width reflow uses the offset inside the answer, not the expanded assistant", async t => {
	const words = Array.from({ length: 420 }, (_, i) => "token" + String(i).padStart(3, "0"));
	const f = await foldedReply(t, words.join(" "));
	const [top] = f.rows("token210");
	f.transcript.scrollTo(top);
	const word = f.paint()[0].match(/token\d+/)?.[0];
	assert.ok(word);
	f.leave(top);
	f.terminal.columns = 38;
	f.expand(true);
	f.swap();
	assert.ok(f.paint()[0].includes(word));
});

test("a rewritten slice cannot return to identical text inserted before the original", async t => {
	const answer = "same paragraph\n\n".repeat(45);
	const f = await foldedReply(t, answer);
	const away = f.leave(f.rows("same paragraph")[29]);
	// Pi can reuse the Markdown instance when it replaces the contents of a slot.
	f.reply.updateContent({
		...f.message,
		content: [f.message.content[0], { type: "text", text: "same paragraph\n\n" + answer }],
	});
	f.paint();
	assert.equal(f.rows("same paragraph").length, 46);
	f.swap();
	assert.equal(f.transcript.scrollTop, away);
});

for (const change of ["slot replacement", "history rebuild"] as const) {
	test("identical folded reply loses its return after " + change, async t => {
		const f = await foldedReply(t, "repeated answer\n\n".repeat(45));
		const away = f.leave(f.rows("repeated answer")[29]);
		if (change === "history rebuild") f.replay();
		else f.reply.setOutputPad(2); // Same assistant; Pi creates new Markdown slots.
		f.paint();
		f.swap();
		assert.equal(f.transcript.scrollTop, away);
	});
}

test("removing the anchored component clears the return even if identical messages occupy its path", async t => {
	const { viewport } = await setup(t);
	const { Text } = await import("@earendil-works/pi-tui");
	const f = viewport();
	const repeated = "same line\n".repeat(30);
	const original = new Text(repeated, 0, 0);
	f.chat.addChild(original);
	f.paint();
	f.click(f.row("─"));
	const landing = f.transcript.scrollTop;
	f.chat.removeChild(original);
	f.chat.addChild(new Text(repeated, 0, 0));
	f.paint();
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, landing);
	f.chat.removeChild(f.chat.children.at(-1)!);
	f.chat.addChild(original);
	f.paint();
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, landing);
});

test("truncating a live component cannot turn a missing text anchor into its last remaining row", async t => {
	const { viewport } = await setup(t);
	const { Text } = await import("@earendil-works/pi-tui");
	const f = viewport();
	const reply = new Text("long reply\n".repeat(30), 0, 0);
	f.chat.addChild(reply);
	f.paint();
	f.click(f.row("─"));
	const landing = f.transcript.scrollTop;
	reply.setText("short replacement");
	f.paint();
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, landing);
});

test("attachments have independent return positions and replacing a session layout clears them", async t => {
	const { viewport } = await setup(t);
	const a = viewport();
	const b = viewport();
	const bottom = a.transcript.scrollTop;
	a.click(a.row("─"));
	b.transcript.scrollTo(12);
	b.click(b.row("─"));
	a.click(0, true);
	assert.equal(a.transcript.scrollTop, bottom);
	b.click(0, true);
	assert.equal(b.transcript.scrollTop, 12);
	b.tui.setLayoutRoot(b.root);
	b.paint();
	const afterReset = b.transcript.scrollTop;
	b.click(0, true);
	assert.equal(b.transcript.scrollTop, afterReset);
	a.click(0, true);
	assert.ok(a.transcript.scrollTop < bottom);
});

test("new output while away does not move the saved place to the new end", async t => {
	const { viewport } = await setup(t);
	const { Text } = await import("@earendil-works/pi-tui");
	const f = viewport();
	const before = f.paint()[0];
	const bottom = f.transcript.scrollTop;
	f.click(f.row("─"));
	f.chat.addChild(new Text("more output\n".repeat(24), 0, 0));
	f.paint();
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, bottom);
	assert.equal(f.transcript.isFollowingEnd, false);
	assert.equal(f.paint()[0], before);
});

// Keep Pi's real wheel and click dispatch, but record destinations without
// jumping: moving the transcript would re-center the marker window.
async function railFixture(t: TestContext, count: number) {
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { NavigationPanel } = await import("../../mpep/turn-navigator/navigation-panel.ts");
	const { Text } = await import("@earendil-works/pi-tui");
	const f = transcriptFixture();
	t.after(() => f.tui.stop({ preserveScreen: true }));
	const jumps: number[] = [];
	const redraw = t.mock.fn(() => f.tui.requestRender());
	const panel = new NavigationPanel({
		theme: () => theme,
		jump: index => jumps.push(index + 1),
		swapPosition: assert.fail,
		preview: () => {},
		redraw,
	});
	const anchors = Array.from({ length: count }, (_, key) => ({
		key, row: key, height: 1, component: new Text(`turn ${key + 1}`, 0, 0),
	}));
	f.terminal.columns = 1;
	f.tui.setLayoutRoot(panel);
	function show(height: number, active: number) {
		f.terminal.rows = height;
		panel.update(anchors, active, height);
		f.tui.renderNow();
	}
	function click(y: number) {
		f.terminal.mouse(0, 0, y);
		f.terminal.mouse(0, 0, y, true);
	}
	return { ...f, show, click, jumps, redraw };
}

// Expected offsets include the non-clickable digit after turn five. The last
// page may overlap its neighbor when the entries do not fill a whole page.
for (const [height, count, offsets] of [
	[3, 7, [0, 1, 2, 3, 4, 5, 6, 7]],
	[4, 8, [0, 2, 4, 6, 7]],
	[5, 8, [0, 3, 6]],
	[6, 8, [0, 3, 5]],
] as const) {
	test(`rail wheel covers ${count} turns both ways in ${height} rows`, async t => {
		const f = await railFixture(t, count);
		f.show(height, 0);
		const entries = [1, 2, 3, 4, 5, "5", 6, 7, 8].slice(0, count + 1);
		for (const wheel of [65, 64]) {
			for (const offset of offsets) {
				if (offset) f.terminal.mouse(wheel, 0, 1);
				f.tui.renderNow();
				const start = wheel === 65 ? offset : offsets.at(-1)! - offset;
				const page = entries.slice(start, start + height - 2);
				const glyphs = page.map(entry => typeof entry === "string" ? entry : entry === 1 ? "═" : "─");
				assert.deepEqual(f.screen(), ["▲", ...glyphs, "▼"]);
				for (let y = 1; y < height - 1; y++) f.click(y);
				assert.deepEqual(f.jumps.splice(0), page.filter(entry => typeof entry === "number"));
			}
		}
	});
}

test("no marker slots ignore the wheel; restored arrows step by turn across a separator", async t => {
	const f = await railFixture(t, 7);
	f.show(2, 4);
	f.terminal.mouse(65, 0, 1);
	f.terminal.mouse(64, 0, 0);
	assert.equal(f.redraw.mock.callCount(), 0);
	assert.deepEqual(f.jumps, []);
	f.show(3, 4);
	assert.deepEqual(f.screen(), ["▲", "═", "▼"]);
	f.click(0);
	f.click(2);
	assert.deepEqual(f.jumps, [4, 6]);
});

test("rail wheel and Ctrl-drag do not spend the return; Ctrl-click on a separator does", async t => {
	const { viewport } = await setup(t);
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const f = viewport();
	for (let i = 0; i < 12; i++) f.chat.addChild(new UserMessageComponent("repeat"));
	f.paint();
	const bottom = f.transcript.scrollTop;
	const x = f.terminal.columns - 1;
	const y = f.row("▲");
	// The last two short prompts may share the same clamped bottom offset.
	f.click(f.row("─"));
	const landing = f.transcript.scrollTop;
	assert.ok(landing < bottom);
	f.paint();
	for (let i = 0; i < 4; i++) f.terminal.mouse(64, x, y + 1);
	const separator = f.row("5");
	f.terminal.mouse(16, x, separator);
	f.terminal.mouse(48, x, separator + 1);
	f.terminal.mouse(16, x, separator + 1, true);
	assert.equal(f.transcript.scrollTop, landing);
	f.click(separator, true);
	assert.equal(f.transcript.scrollTop, bottom);
});

test("a new session cannot return to the old one even when Pi reuses the entire viewport", async t => {
	const { viewport, nav } = await setup(t);
	const f = viewport();
	nav.dispose();
	const { theme } = await import("../shared/transcript-fixture.ts");
	const { default: turnNavigator } = await import("../../mpep/turn-navigator/index.ts");
	const handlers = new Map<string, (event: object, context: object) => void>();
	turnNavigator({ on: handlers.set.bind(handlers) } as unknown as Parameters<typeof turnNavigator>[0]);
	const context = {
		hasUI: true,
		mode: "tui",
		ui: {
			theme,
			notify: assert.fail,
			setWidget(_id: string, mount?: (tui: typeof f.tui) => void) { mount?.(f.tui); },
		},
	};
	t.after(() => handlers.get("session_shutdown")!({}, context));
	const start = handlers.get("session_start")!;
	start({}, context);
	const before = f.transcript.scrollTop;
	f.click(f.row("─"));
	assert.ok(f.transcript.scrollTop < before);
	start({}, context);
	f.paint();
	const after = f.transcript.scrollTop;
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, after);
});

test("a temporarily clamped return keeps the anchor and does not change follow mode", async t => {
	const { viewport } = await setup(t);
	const f = viewport();
	const bottom = f.transcript.scrollTop;
	f.transcript.scrollToStart();
	f.click(f.row("▼"));
	assert.ok(f.transcript.scrollTop > 0);
	f.terminal.rows = 120;
	f.paint();
	assert.equal(f.transcript.scrollTop, 0);
	const following = f.transcript.isFollowingEnd;
	f.click(0, true);
	assert.equal(f.transcript.isFollowingEnd, following);
	f.terminal.rows = 14;
	f.paint();
	f.transcript.scrollTo(bottom - 5);
	f.click(0, true);
	assert.equal(f.transcript.scrollTop, 0);
});
