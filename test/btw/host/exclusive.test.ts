import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { getShortcutHintMode, setShortcutHintMode } from "../../../mpep/shared/interaction/hints.ts";
import { BtwHost, card, f2, screen, transport } from "./fixture.ts";

// The fixture isolates Pi's settings before the extensions load. Exercise Pi's
// actual async custom-overlay lifecycle without starting a runner or worker.
const { InteractiveMode } = await import("../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js");
const { default: christina } = await import("../../../mpep/christina-mode/index.ts");
const { showGitPreview } = await import("../../../mpep/statusline/git/preview.ts");

const f4 = "\x1bOS";
const altR = "\x1br";

async function setup(t: TestContext, mode: TUI["mode"] = "fullscreen") {
	const h = screen(t, undefined, "en", mode);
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
	const appendEntry = t.mock.fn();
	// The test runner may itself be a worker. Only registration chooses which
	// extension entry point to install; restore the inherited role immediately.
	const previousWorker = process.env.MPEP_CHRISTINA_WORKER;
	try {
		delete process.env.MPEP_CHRISTINA_WORKER;
		christina({
			on: (name: string, handler: Parameters<typeof handlers.set>[1]) => handlers.set(name, handler),
			registerTool() {},
			registerShortcut() { assert.fail("Christina must use the mounted interaction router"); },
			appendEntry,
			getActiveTools: () => [], getAllTools: () => [],
		} as unknown as ExtensionAPI);
	} finally {
		if (previousWorker === undefined) delete process.env.MPEP_CHRISTINA_WORKER;
		else process.env.MPEP_CHRISTINA_WORKER = previousWorker;
	}
	await handlers.get("session_start")!({ reason: "startup" }, h.ctx);
	const host = new BtwHost();
	host.bind(h.ctx, transport().services);
	t.after(async () => {
		host.dispose();
		await handlers.get("session_shutdown")!({ reason: "quit" }, h.ctx);
	});
	const { x, y } = h.point("Christina Mode", 5);
	const badge = () => h.terminal.click(x, y);
	return { ...h, host, overlays, badge, appendEntry };
}

for (const mode of ["regular", "fullscreen"] as const) {
	test(`Christina: ${mode} F4 toggles only the panel, with live hints and no legacy binding`, async t => {
		const previous = getShortcutHintMode();
		t.after(() => setShortcutHintMode(previous));
		setShortcutHintMode("auto");
		const h = await setup(t, mode);
		const entries = h.appendEntry.mock.callCount();
		assert.equal(h.subscriptions(), 1);
		assert.match(h.frame(), mode === "regular" ? /Christina Mode F4 ──/ : /Christina Mode ──/);
		setShortcutHintMode("always");
		assert.match(h.frame(), /Christina Mode F4 ──/);
		setShortcutHintMode("never");
		assert.match(h.frame(), /Christina Mode ──/);

		const main = t.mock.method(h.editor, "handleInput", () => {});
		h.input(altR);
		assert.deepEqual(main.mock.calls[0].arguments, [altR]);
		assert.equal(h.overlays.size, 0);
		h.input(f4);
		assert.match(await h.settle(), /cannot turn off/);
		assert.equal(main.mock.callCount(), 1);
		main.mock.restore();
		const root = h.renderer.getFocusedComponent();
		assert.notEqual(root, h.editor);
		h.input(altR, "\x1b[1;1:2S", "\x1b[1;1:3S");
		assert.equal(h.renderer.getFocusedComponent(), root);
		assert.equal(h.overlays.size, 1);
		h.input("\x1b[14~");
		assert.equal(h.overlays.size, 0);
		assert.equal(h.renderer.getFocusedComponent(), h.editor);

		h.input(f4, f4); // Cancel even before Pi's asynchronous overlay mount.
		await h.settle();
		assert.equal(h.overlays.size, 0);
		h.input(f4);
		await h.settle();
		h.add(card("switch"));
		h.input(f2, "d");
		assert.match(await h.settle(), /Question switch/);
		assert.equal(h.overlays.size, 0);
		h.input(f4);
		assert.match(await h.settle(), /╭ Christina Mode/);
		h.input("\x1b");
		assert.equal(h.renderer.getFocusedComponent(), h.editor);
		assert.equal(h.editor.getText(), "main-draft");
		assert.equal(h.appendEntry.mock.callCount(), entries);
		assert.deepEqual(h.notices, []);
		assert.deepEqual(h.answers, []);
	});
}

test("Christina: a deferred factory neither consumes F4 nor mounts after the key passed through", async t => {
	const h = await setup(t);
	const show = h.ctx.ui.custom;
	h.ctx.ui.custom = async (factory, options) => {
		await Promise.resolve();
		return show(factory, options);
	};
	const main = t.mock.method(h.editor, "handleInput", () => {});
	h.input(f4);
	assert.deepEqual(main.mock.calls[0].arguments, [f4]);
	await h.settle();
	assert.equal(h.overlays.size, 0);
	assert.ok(h.editor.focused);
	h.ctx.ui.custom = show;
	h.input(f4);
	assert.match(await h.settle(), /╭ Christina Mode/);
	h.input("\x1b");
});

test("Christina: a capturing review keeps F4 even during a pending overlay mount", async t => {
	const h = await setup(t);
	h.input(f4);
	const received: string[] = [];
	const review = {
		render: () => ["Synthetic review"], invalidate() {},
		handleInput(data: string) { received.push(data); },
	};
	const overlay = h.tui.showOverlay(review);
	t.after(() => overlay.hide());
	await h.settle();
	h.input(f4);
	assert.deepEqual(received, [f4]);
	assert.equal(h.overlays.size, 0);
	assert.equal(h.renderer.getFocusedComponent(), review);
	assert.equal(h.editor.getText(), "main-draft");
});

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
	h.input(f2);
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
