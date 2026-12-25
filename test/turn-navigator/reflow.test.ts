import assert from "node:assert/strict";
import test from "node:test";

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
