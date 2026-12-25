import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Component } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

const href = "https://preview.invalid/test";
const linkX = 20;
const toolX = linkX + "link ".length;

async function previewFixture(t: TestContext) {
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = transcriptFixture();
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	t.after(() => {
		nav.dispose();
		f.tui.stop({ preserveScreen: true });
	});

	// Keep the same two hit targets under every possible preview row.
	const events: string[] = [];
	Reflect.set(f.tui, "openUrl", (url: string) => events.push(url));
	const row = "drag here".padEnd(linkX) + `\x1b]8;;${href}\x07link\x1b]8;;\x07 [tool]`;
	const tool: Component = {
		render: () => Array<string>(32).fill(row),
		invalidate() {},
		handleMouse(event) {
			if (event.x < toolX || event.x >= toolX + "[tool]".length || event.type === "move") return;
			events.push(event.type);
			return { handled: true };
		},
	};
	f.document.clear();
	f.document.addChild(new UserMessageComponent("preview-needle"));
	f.document.addChild(tool);
	assert.ok(nav.attach(f.tui));
	f.tui.renderNow();
	f.tui.renderNow();
	const marker = f.screen().findIndex(line => line.endsWith("═"));
	assert.ok(marker >= 0);
	const mouse = f.terminal.mouse.bind(f.terminal);
	mouse(35, f.terminal.columns - 1, marker);
	t.mock.timers.tick(160);
	f.tui.renderNow();
	const y = f.screen().findIndex(line => line.includes("preview-needle"));
	assert.ok(y >= 0 && y < f.transcript.viewportHeight);
	assert.doesNotMatch(f.screen()[y], /link|\[tool\]/);
	return { ...f, events, mouse, y };
}

for (const [target, x, expected] of [
	["OSC 8 link", linkX, [href]],
	["tool button", toolX, ["press", "release", "click"]],
] as const) {
	test(`preview owns the first click but not the next click on the ${target}`, async (t) => {
		const { tui, events, mouse, y } = await previewFixture(t);
		mouse(35, x, y);
		assert.ok(tui.hasOverlay());
		mouse(0, x, y);
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(events, [], "press must not reach the transcript");
		mouse(0, x, y, true);
		assert.deepEqual(events, [], "release must not activate the underlying target");

		// No timer tick or intervening paint before the second press.
		mouse(0, x, y);
		mouse(0, x, y, true);
		assert.deepEqual(events, expected);
	});
}

test("a press on the preview cannot drag or release onto another target", async (t) => {
	const { events, mouse, y } = await previewFixture(t);
	mouse(0, linkX, y);
	mouse(32, toolX, y);
	mouse(0, toolX, y, true);
	assert.deepEqual(events, []);
});

test("moving out dismisses the preview and leaves transcript drag selection intact", async (t) => {
	const { tui, mouse, y } = await previewFixture(t);
	mouse(35, 0, y);
	assert.equal(tui.hasOverlay(), false);
	tui.renderNow();
	mouse(0, 0, y);
	mouse(32, 3, y);
	mouse(0, 3, y, true);
	assert.equal(Reflect.get(tui, "getActiveSelectionText").call(tui), "drag");
});

test("wheel over the preview still scrolls the transcript", async (t) => {
	const { tui, transcript, mouse, y } = await previewFixture(t);
	const before = transcript.scrollTop;
	mouse(64, linkX, y);
	assert.equal(tui.hasOverlay(), false);
	assert.ok(transcript.scrollTop < before);
});
