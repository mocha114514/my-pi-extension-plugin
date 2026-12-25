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
