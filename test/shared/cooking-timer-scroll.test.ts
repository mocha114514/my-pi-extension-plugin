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

for (const variant of ["pure", "paired", "missing ID", "stale record"] as const) {
	test(`timer matches expanded skill history by entry identity (${variant})`, async t => {
		const {
			getAgentDir, getMarkdownTheme, InteractiveMode, SessionManager, SettingsManager,
			SkillInvocationMessageComponent, UserMessageComponent,
		} = await import("@earendil-works/pi-coding-agent");
		const { readRenderedChildLayout } = await import("../../mpep/shared/rendered-child-layout.ts");
		const f = transcriptFixture();
		t.after(() => f.tui.stop());
		f.terminal.rows = 22;
		const skill = (body: string) => `<skill name="demo" location="synthetic">\n${body}\n</skill>`;
		const [first, , second] = f.entries;
		assert.ok(first.type === "message" && first.message.role === "user");
		assert.ok(second.type === "message" && second.message.role === "user");
		first.message.content = skill("first invocation");
		const body = Array.from({ length: 32 }, (_, i) => `second invocation ${i}`).join("\n\n");
		const suffix = variant === "paired" ? "\n\nextra request" : "";
		second.message.content = [{ type: "text", text: skill(body) + suffix }];

		// Let Pi parse the messages and assign the actual history IDs to painted components.
		const cwd = getAgentDir();
		const header = SessionManager.inMemory(cwd).getHeader()!;
		const manager = SessionManager.inMemory(cwd, undefined, [header, ...f.entries]);
		const mode = InteractiveMode.prototype;
		f.chat.clear();
		Reflect.get(mode, "renderSessionEntries").call({
			ui: f.tui, renderer: f.tui, chatContainer: f.chat, pendingTools: new Map(), outputPad: 1,
			settingsManager: SettingsManager.inMemory({ notices: { cacheMisses: false } }),
			getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
			getUserMessageText: Reflect.get(mode, "getUserMessageText"),
			addMessageToChat: Reflect.get(mode, "addMessageToChat"),
			renderSessionItems: Reflect.get(mode, "renderSessionItems"),
		}, manager.buildContextEntries());
		const skills = f.chat.children.filter(child => child instanceof SkillInvocationMessageComponent);
		assert.equal(skills.length, 2);
		const target = skills[1];
		assert.equal(Reflect.get(target, "messageId"), second.id);
		if (variant === "missing ID") Reflect.set(target, "messageId", undefined);
		if (variant === "stale record") second.message.content = skill("different invocation");

		const ctx = { ui: { theme }, sessionManager: manager } as unknown as ExtensionContext;
		const widget = createCookedWidget(f.tui, ctx, () => false);
		t.after(() => widget.dispose());
		f.widgetsAbove.addChild(widget);
		const paint = async () => {
			f.tui.renderNow();
			await Promise.resolve();
			f.tui.renderNow(); // Paint the label measured after the first frame.
			await Promise.resolve();
		};
		const label = () => f.screen().join("\n").match(/cooked for (\d+s)/)?.[1];
		await paint();
		assert.equal(label(), "23s");
		f.tui.scrollToTop();
		await paint();
		assert.equal(label(), "7s");

		target.setExpanded(true);
		await paint();
		const layout = Reflect.get(f.document, "childLines");
		const leaves = readRenderedChildLayout(f.document, layout.width, layout.height)!;
		const block = leaves.find(leaf => leaf.component === target)!;
		assert.ok(block.height > f.transcript.viewportHeight);
		f.transcript.scrollTo(block.row, { disableFollow: true });
		await paint();
		assert.equal(f.transcript.scrollTop, block.row, "the skill fills the viewport without end clamping");
		assert.match(f.screen().join("\n"), /second invocation 0/);
		// Paired skills use the separate user anchor. Unverified IDs must not
		// displace the nearest existing anchor, even with the same skill name.
		assert.equal(label(), variant === "pure" ? "23s" : "7s");
		if (variant === "paired") {
			const prompt = leaves.find(leaf => leaf.component instanceof UserMessageComponent)!;
			f.transcript.scrollTo(prompt.row, { disableFollow: true });
			await paint();
			assert.match(f.screen().join("\n"), /extra request/);
			assert.equal(label(), "23s");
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
