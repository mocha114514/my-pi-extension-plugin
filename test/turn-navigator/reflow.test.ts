import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

test("rail releases a clamped selection when reflow moves the chosen turn off screen", async (t) => {
	// The fixture isolates Pi's profile before the coding agent initializes.
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");

	const f = transcriptFixture();
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	t.after(() => {
		nav.dispose();
		f.tui.stop({ preserveScreen: true });
	});
	f.document.clear();
	f.document.addChild(new UserMessageComponent("word ".repeat(66)));
	f.document.addChild(new UserMessageComponent("last-prompt"));
	f.terminal.columns = 160;
	f.terminal.rows = 18;
	assert.ok(nav.attach(f.tui));
	const paint = () => {
		f.tui.renderNow();
		f.tui.renderNow(); // panel updates after the transcript frame
		return f.screen().slice(0, f.transcript.viewportHeight).map((line) => line.at(-1));
	};
	const click = (y: number) => {
		assert.ok(y >= 0);
		const x = f.terminal.columns - 1;
		f.terminal.mouse(0, x, y);
		f.terminal.mouse(0, x, y, true);
	};
	click(paint().indexOf("─"));
	const first = paint();
	assert.ok(first.indexOf("═") < first.indexOf("─"));
	click(first.indexOf("─"));
	const last = paint();
	assert.ok(last.indexOf("═") > last.indexOf("─"));
	assert.equal(f.transcript.scrollTop, 0);
	assert.equal(f.transcript.isFollowingEnd, false);
	f.terminal.columns = 20;
	const narrow = paint();
	assert.equal(f.transcript.scrollTop, 0);
	assert.doesNotMatch(f.screen().join(""), /last-prompt/);
	assert.ok(narrow.includes("═") && narrow.indexOf("═") < narrow.indexOf("─"));
	click(narrow.indexOf("▼"));
	paint();
	assert.match(f.screen().join(""), /last-prompt/);
});

async function selectB(t: TestContext, columns: number, tailRows = 45) {
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Text } = await import("@earendil-works/pi-tui");
	const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");
	const f = transcriptFixture();
	Reflect.set(f.tui, "openUrl", assert.fail);
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	t.after(() => {
		nav.dispose();
		f.tui.stop({ preserveScreen: true });
	});

	// A rewraps. B and C stay close enough that without a deliberate choice
	// the viewport midpoint already belongs to C when B is at the top.
	const b = new UserMessageComponent("second-B");
	f.document.clear();
	f.document.addChild(new UserMessageComponent("A " + "before ".repeat(200)));
	f.document.addChild(b);
	f.document.addChild(new UserMessageComponent("third-C"));
	f.document.addChild(new Text("tail\n".repeat(tailRows), 0, 0));
	f.terminal.columns = columns;
	f.terminal.rows = 21;
	assert.ok(nav.attach(f.tui));

	function paint(width = f.terminal.columns) {
		f.terminal.columns = width;
		f.tui.renderNow();
		f.tui.renderNow(); // The rail follows the transcript frame.
		const lines = f.screen().slice(0, f.transcript.viewportHeight);
		const marks = lines.flatMap((line, y) => /[═─]$/.test(line) ? [y] : []);
		assert.equal(marks.length, 3);
		const top = f.transcript.scrollTop;
		const layout = Reflect.get(f.document, "childLines");
		return {
			top, lines, marks,
			remaining: layout.height - top,
			component: layout.anchorAt(top)?.component,
			active: "ABC"[marks.findIndex(y => lines[y].endsWith("═"))],
		};
	}
	function click(y: number, button: number) {
		const x = f.terminal.columns - 1;
		f.terminal.mouse(button, x, y);
		f.terminal.mouse(button, x, y, true);
	}
	click(paint().marks[1], 0);
	const initial = paint();
	assert.equal(initial.active, "B");
	assert.equal(f.transcript.isFollowingEnd, false);
	return { ...f, b, initial, paint, swap: () => click(0, 16) };
}

for (const [from, to] of [[100, 44], [44, 100]]) {
	test(`rail keeps the selected component when Pi reanchors it from ${from} to ${to} columns`, async t => {
		const { b, initial, paint } = await selectB(t, from);
		const resized = paint(to);
		assert.notEqual(resized.top, initial.top);
		assert.equal(initial.component, b);
		assert.equal(resized.component, b);
		assert.ok(resized.lines.some(line => line.includes("third-C")));
		assert.equal(resized.active, "B", `Pi kept B at the top (${initial.top} -> ${resized.top})`);
	});
}

test("Ctrl-click round trip remembers the explicit choice at its reflowed landing", async t => {
	const f = await selectB(t, 100);
	const resized = f.paint(44);
	f.swap();
	assert.equal(f.paint().active, "C");
	assert.equal(f.transcript.isFollowingEnd, true);
	f.swap();
	const returned = f.paint();
	assert.equal(returned.top, resized.top);
	assert.equal(returned.component, f.b);
	assert.equal(returned.active, "B");
});

test("wheel movement releases B even if scrolling back and resizing puts B at the top again", async t => {
	const f = await selectB(t, 100);
	f.terminal.mouse(65, 3, 2);
	const moved = f.paint();
	assert.ok(moved.top > f.initial.top);
	assert.equal(moved.active, "C");
	f.transcript.scrollTo(f.initial.top);
	assert.equal(f.paint().active, "C");
	const resized = f.paint(44);
	assert.equal(resized.component, f.b);
	assert.equal(resized.active, "C");
});

test("Pi can keep B as its resize anchor even when the end clamps B one row below the top", async t => {
	const f = await selectB(t, 100);
	const chrome = f.terminal.rows - f.transcript.viewportHeight;
	f.terminal.rows = f.initial.remaining + chrome + 1;
	const resized = f.paint(44);
	assert.equal(resized.remaining, f.transcript.viewportHeight);
	assert.notEqual(resized.component, f.b);
	const rowOfB = (lines: string[]) => lines.findIndex(line => line.includes("second-B"));
	assert.equal(rowOfB(resized.lines), rowOfB(f.initial.lines) + 1);
	assert.equal(resized.active, "B");
});

test("a scroll inside B before reflow still releases it when the new viewport clamps back to B", async t => {
	const f = await selectB(t, 100);
	const chrome = f.terminal.rows - f.transcript.viewportHeight;
	f.transcript.scrollBy(1);
	assert.equal(f.transcript.scrollTop, f.initial.top + 1);
	f.terminal.rows = f.initial.remaining + chrome;
	const resized = f.paint(44);
	assert.equal(resized.component, f.b);
	assert.equal(f.transcript.isFollowingEnd, false);
	assert.equal(resized.active, "C");
});

test("identical text in a replacement component does not inherit B's selection", async t => {
	const f = await selectB(t, 100);
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const replacement = new UserMessageComponent("second-B");
	f.document.children[1] = replacement;
	f.document.invalidate();
	const replaced = f.paint();
	assert.equal(replaced.top, f.initial.top);
	assert.equal(replaced.component, replacement);
	assert.equal(replaced.active, "C");
});

test("following the end releases a clamped B even without moving the viewport", async t => {
	const f = await selectB(t, 44, 1);
	f.transcript.scrollToEnd();
	const end = f.paint();
	assert.equal(f.transcript.isFollowingEnd, true);
	assert.equal(end.top, f.initial.top);
	assert.equal(end.active, "C");
});

test("a new clamped landing alone is not proof that Pi anchored B", async t => {
	const f = await selectB(t, 44, 1);
	assert.notEqual(f.initial.component, f.b);
	const resized = f.paint(100);
	assert.notEqual(resized.top, f.initial.top);
	assert.equal(resized.component, f.initial.component);
	assert.equal(resized.remaining, f.transcript.viewportHeight);
	assert.equal(f.transcript.isFollowingEnd, false);
	assert.ok(resized.lines.some(line => line.includes("second-B")));
	assert.equal(resized.active, "C");
});
