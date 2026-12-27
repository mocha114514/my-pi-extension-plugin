import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { BtwHost, card, f6, screen, transport } from "./fixture.ts";

// The fixture isolates Pi's settings before the extensions load. Exercise Pi's
// actual async custom-overlay lifecycle without starting a runner or worker.
const { InteractiveMode } = await import("../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js");
const { default: christina } = await import("../../../mpep/christina-mode/index.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");

async function setup(t: TestContext) {
	const h = screen(t);
	h.peers();
	const overlays = new Map();
	const custom = Reflect.get(InteractiveMode.prototype, "showExtensionCustom") as ExtensionUIContext["custom"];
	h.ctx.ui.custom = custom.bind({
		editor: h.editor,
		ui: h.tui,
		keybindings: getKeybindings(),
		extensionOverlays: overlays,
	});
	const handlers = new Map<string, (event: { reason: string }, ctx: typeof h.ctx) => Promise<void>>();
	christina({
		on: (name: string, handler: Parameters<typeof handlers.set>[1]) => handlers.set(name, handler),
		registerTool() {}, registerShortcut() {}, appendEntry() {},
		getActiveTools: () => [], getAllTools: () => [],
	} as unknown as ExtensionAPI);
	await handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	const host = new BtwHost();
	host.bind(h.ctx, transport().services);
	t.after(async () => {
		host.dispose();
		await handlers.get("session_shutdown")!({ reason: "quit" }, h.ctx);
	});
	const { x, y } = h.point("Christina Mode", 5);
	const badge = () => h.terminal.click(x, y);
	return { ...h, host, overlays, badge };
}

test("exclusive popups: the same Christina badge toggles with BTW installed, including a rapid switch", async t => {
	const h = await setup(t);
	h.badge();
	await h.settle();
	assert.equal(h.overlays.size, 1);
	h.badge();
	await h.settle();
	assert.equal(h.tui.hasOverlay(), false);
	assert.ok(h.editor.focused);

	h.button("btw");
	await h.settle();
	h.input("draft");
	h.badge();
	await h.settle();
	assert.equal(h.host.state.open, false);
	assert.equal(h.host.state.draft, "draft");
	assert.equal(h.overlays.size, 1);
	h.add(card("busy"));
	h.button("list");
	assert.match(await h.settle(), /Checklist/);
	assert.equal(h.overlays.size, 0);
	h.button("list");
	assert.doesNotMatch(await h.settle(), /Question busy|Checklist|\[ Send \]/);
	assert.equal(h.tui.hasOverlay(), false);

	// Pi mounts custom overlays on a microtask. The last explicit choice wins.
	h.badge();
	h.input(f6);
	assert.match(await h.settle(), /Question busy/);
	assert.equal(h.overlays.size, 0);
	h.input("\x1b");
	assert.equal(h.tui.hasOverlay(), false);
});

test("the shared × dismisses List, Ask and Christina without answering or stealing editor focus", async t => {
	const h = await setup(t);
	const close = async () => {
		h.click("× ╮");
		await h.settle();
		assert.equal(h.tui.hasOverlay(), false);
		assert.ok(h.editor.focused);
	};

	h.button("list");
	h.click("Step-02");
	assert.match(h.frame(), /Details-2/);
	await close();
	h.button("list");
	assert.doesNotMatch(h.frame(), /Details-2/);
	await close();

	h.add(card("pending"));
	assert.match(await h.settle(), /Question pending/);
	await close();
	assert.deepEqual(h.answers, []);
	assert.equal(h.pending.length, 1);

	h.badge();
	assert.match(await h.settle(), /╭ Christina Mode ─+ × ╮/);
	await close();
	assert.equal(h.overlays.size, 0);
});

test("exclusive popups: Git and its file viewer close as one visit when switching", async t => {
	const h = await setup(t);
	h.button("btw");
	await h.settle();
	let fileRead: AbortSignal | undefined;
	const closed = t.mock.fn();
	const close = showGitPreview({
		tui: h.tui,
		root: "/fixture",
		theme: () => h.ctx.ui.theme,
		onClose: closed,
		readers: {
			workspace: async () => [{
				path: "file.txt", categories: ["modified"], kind: "text", deleted: false, additions: 1, deletions: 0,
			}],
			history: async () => ({ commits: [], hasMore: false }),
			commit: async () => [],
			diff: (_root, _source, _file, signal) => {
				fileRead = signal;
				return new Promise(() => {});
			},
		},
	});
	t.after(close);
	await h.settle();
	assert.equal(h.host.state.open, false);
	h.click("Modified files");
	h.click("file.txt");
	assert.equal(fileRead?.aborted, false);
	assert.equal(closed.mock.callCount(), 0);
	h.add(card("git"));
	h.button("ask");
	assert.match(await h.settle(), /Question git/);
	assert.equal(fileRead?.aborted, true);
	assert.equal(closed.mock.callCount(), 1);
	h.button("ask");
	assert.equal(h.tui.hasOverlay(), false);
	assert.ok(h.editor.focused);
});
