import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { theme, transcriptFixture } from "./transcript-fixture.ts";

const { createCookedWidget } = await import("../../mpep/cooking-timer/widget.ts");
const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");

for (const embedded of [false, true]) {
	test(`timer follows viewport-only scrolling in the ${embedded ? "editor border" : "widget row"} without a rail`, async t => {
		const f = transcriptFixture(embedded);
		const original = Reflect.get(f.tui, "doRender");
		const getBranch = t.mock.fn(() => f.entries.slice());
		const ctx = {
			ui: { theme }, sessionManager: { getBranch, getLeafEntry: () => f.entries.at(-1) },
		} as unknown as ExtensionContext;
		const widget = createCookedWidget(f.tui, ctx, () => false);
		f.widgetsAbove.addChild(widget);
		const render = t.mock.method(widget, "render");
		const frame = async () => {
			f.flushFrame();
			await Promise.resolve();
		};
		const idle = () => assert.equal(Reflect.get(f.tui, "renderRequested"), false, "no redraw loop");
		const label = (seconds: number) => assert.match(f.screen().join("\n"), new RegExp(`cooked for ${seconds}s`));
		try {
			await frame();
			await frame();
			label(23);
			idle();
			const measurements = t.mock.method(f.prefix, "render");
			const calls = render.mock.callCount();
			f.tui.scrollToTop();
			await frame();
			assert.equal(render.mock.callCount(), calls, "Pi reused the dock on the scroll frame");
			await frame();
			label(7);
			idle();

			// A real wheel event within the same round needs no label repaint.
			f.terminal.mouse(65, 4, 2);
			await frame();
			assert.ok(f.tui.viewportTop > 0);
			label(7);
			idle();
			f.tui.scrollToBottom();
			await frame();
			await frame();
			label(23);
			idle();
			assert.equal(measurements.mock.callCount(), 0, "label changes never remeasure the transcript");
			assert.equal(getBranch.mock.callCount(), 1, "one branch scan while the leaf is unchanged");

			// A new, unfinished last turn must not inherit the previous duration.
			f.entries.push({
				type: "message", id: "pending", parentId: f.entries.at(-1)!.id,
				timestamp: new Date(3_000_000).toISOString(), message: { role: "user", content: "new", timestamp: 3_000_000 },
			});
			f.tui.requestRender();
			await frame();
			await frame();
			assert.doesNotMatch(f.screen().join("\n"), /cooked for/);
			assert.equal(getBranch.mock.callCount(), 2);
			idle();
			widget.dispose();
			assert.equal(Reflect.get(f.tui, "doRender"), original);
		} finally {
			widget.dispose();
			f.tui.stop();
		}
	});
}

test("timer and rail detach independently in either order", async () => {
	for (const railFirst of [true, false]) {
		const f = transcriptFixture();
		const original = Reflect.get(f.tui, "doRender");
		const nav = installNavigator({ theme: () => theme, error: assert.fail });
		const ctx = {
			ui: { theme }, sessionManager: { getBranch: () => f.entries, getLeafEntry: () => f.entries.at(-1) },
		} as unknown as ExtensionContext;
		const widget = createCookedWidget(f.tui, ctx, () => false);
		try {
			if (railFirst) nav.attach(f.tui);
			f.widgetsAbove.addChild(widget);
			f.tui.renderNow();
			await Promise.resolve();
			if (!railFirst) nav.attach(f.tui);
			f.tui.renderNow();
			await Promise.resolve();
			if (railFirst) nav.dispose();
			else widget.dispose();
			f.tui.renderNow();
			await Promise.resolve();
			f.tui.scrollToTop();
			f.flushFrame();
			await Promise.resolve();
			f.flushFrame();
			await Promise.resolve();
			if (railFirst) assert.match(f.screen().join("\n"), /cooked for 7s/);
			else assert.match(f.screen().join("\n"), /═/);
			nav.dispose();
			widget.dispose();
			assert.equal(Reflect.get(f.tui, "doRender"), original);
		} finally {
			widget.dispose();
			nav.dispose();
			f.tui.stop();
		}
	}
});
