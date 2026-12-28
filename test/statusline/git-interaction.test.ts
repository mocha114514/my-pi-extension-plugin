import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, KeybindingsManager } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Component, TuiInputListener } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };
import type { GitChangeFile } from "../../mpep/shared/git/changes.ts" with { "resolution-mode": "import" };

// No user preferences, session, Git subprocess or physical terminal.
const root = resolve("vb-test/statusline", randomUUID());
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: root, HOME: root, USERPROFILE: root, PI_OFFLINE: "1",
	LANGUAGE: "en", LC_ALL: "en_US.UTF-8",
});

const F6 = "\x1b[17~";
const ESC = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const HOME = "\x1b[H";
const END = "\x1b[F";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

function file(path: string): GitChangeFile {
	return { path, categories: ["modified"], kind: "text", deleted: false, additions: 1, deletions: 1 };
}

/** Mount the production footer and both overlays. Only the extension host,
 * terminal device and read-only data sources are synthetic. */
async function fixture(t: TestContext, mode: "regular" | "fullscreen") {
	const { Container, TuiMainScreen, TuiAltScreen, VStack, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { CustomEditor, initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme("dark");
	const { editorTheme, MemoryTerminal } = await import("../path-links/terminal.ts");
	const { hasPopup, isPopupRoot } = await import("../../mpep/shared/exclusive-popup.ts");
	const { getShortcutHintMode, setShortcutHintMode } = await import("../../mpep/shared/interaction/hints.ts");
	const { registerStatusline } = await import("../../mpep/statusline/index.ts");
	const { parseGitStatus } = await import("../../mpep/shared/git/status.ts");
	const { createFullFileDiff } = await import("../../mpep/shared/git/file-diff.ts");
	const { GitPreviewPanel, showGitPreview } = await import("../../mpep/statusline/git/preview.ts");
	const { GitCodePreviewPanel } = await import("../../mpep/statusline/git/code-preview.ts");
	const original = getShortcutHintMode();
	setShortcutHintMode("auto");
	const terminal = new MemoryTerminal(94, 18);
	const tui = mode === "regular" ? new TuiMainScreen(terminal)
		: new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
	const dock = new Container();
	const makeEditor = () => new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as KeybindingsManager);
	const editor = makeEditor();
	editor.setText("existing draft");
	editor.onSubmit = () => assert.fail("Git submitted the editor");
	dock.addChild(editor);
	tui.addChild(dock);
	tui.setFocus(editor);
	const events = new Map<string, (event: object, context: object) => void>();
	const api = { on: events.set.bind(events) } as unknown as ExtensionAPI;
	const resolveRoot = t.mock.fn(async (): Promise<string | null> => "/project");
	const files = Array.from({ length: 25 }, (_, i) => file(`item-${i}.txt`));
	files[0] = file("wrapped/" + "a".repeat(100) + "/first.txt");
	const workspace = t.mock.fn(async (_root: string, _signal?: AbortSignal) => files);
	const commit = { hash: "a".repeat(40), parents: [], subject: "renderer", date: "2026-01-01" };
	const opened: string[] = [];
	const pages: number[] = [];
	registerStatusline(api, {
		resolveRoot,
		readStatus: async () => parseGitStatus("# branch.head main\n"),
	}, options => showGitPreview({
		...options,
		readers: {
			workspace,
			history: async (_root, { skip = 0 } = {}) => {
				pages.push(skip);
				const earlier = { ...commit, hash: "b".repeat(40), subject: "previous" };
				return { commits: [skip ? earlier : commit], hasMore: !skip, anchor: commit.hash };
			},
			commit: async () => [file("archived.txt")],
			diff: async (_root, source, file) => {
				opened.push(`${source.kind}:${file.path}`);
				return createFullFileDiff("head\nold\nmiddle\nlast", "head\nnew\nmiddle\nupdated");
			},
		},
	}));

	let footer!: Component & { dispose(): void };
	let listeners = 0;
	const paint = (_color: string, text: string) => text;
	const ctx = {
		cwd: "/project/sub",
		ui: {
			theme: { fg: paint, bg: paint, getBgAnsi: () => "" },
			onTerminalInput(listener: TuiInputListener) {
				listeners++;
				const off = tui.addInputListener(listener);
				return () => { listeners--; off(); };
			},
			setWidget() {},
			setFooter(factory: (host: object, theme: object, data: object) => typeof footer) {
				footer = factory(tui, {}, {
					getAvailableProviderCount: () => 1,
					getExtensionStatuses: () => new Map(),
					onBranchChange: () => () => {},
				});
				tui.addChild(footer);
			},
		},
		getContextUsage: () => undefined,
		sessionManager: {
			getSessionName: () => undefined,
			getSessionId: () => "fixture",
			getLeafEntry: () => undefined,
			getEntries: () => [],
		},
	};
	events.get("session_start")!({}, ctx);
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([{ component: new Container(), basis: 0, grow: 1 }, dock, footer]));
	}
	tui.start();
	t.after(() => {
		footer.dispose();
		tui.stop();
		setShortcutHintMode(original);
		assert.equal(listeners, 0);
	});
	await setImmediate();
	const send = (...keys: string[]) => keys.forEach(key => terminal.input!(key));
	const status = () => stripTerminalSequences(footer.render(terminal.columns)[0]);
	const view = (width = 72) => tui.getFocusedComponent()!.render(width).map(stripTerminalSequences).join("\n");
	const bottom = (width?: number) => view(width).split("\n").at(-1)!;
	function click(label: string) {
		assert.ok(tui instanceof TuiAltScreen);
		tui.renderNow();
		const lines = tui.getScreenLines().map(stripTerminalSequences);
		const y = lines.findIndex(line => line.includes(label));
		assert.ok(y >= 0, `Missing ${label}:\n${lines.join("\n")}`);
		terminal.click(visibleWidth(lines[y].slice(0, lines[y].indexOf(label))), y);
	}
	function browser() {
		const panel = tui.getFocusedComponent();
		assert.ok(panel instanceof GitPreviewPanel && panel.focused && isPopupRoot(tui, panel));
		return panel;
	}
	return {
		tui, dock, makeEditor, editor, status, send, click, browser, view, resolveRoot, workspace, pages, opened,
		bottom, setShortcutHintMode,
		isOpen: () => hasPopup(tui),
		inDiff: () => tui.getFocusedComponent() instanceof GitCodePreviewPanel,
	};
}

for (const mode of ["regular", "fullscreen"] as const) {
	test(`Git ${mode}: F6 owns only the root, search and Diff return one level, references append once`, async t => {
		const f = await fixture(t, mode);
		assert.equal(f.status().endsWith("main ✓ F6"), mode === "regular");
		f.setShortcutHintMode("always");
		assert.match(f.status(), /main ✓ F6$/);
		f.setShortcutHintMode("never");
		assert.doesNotMatch(f.status(), /F6/);
		f.send(F6);
		const panel = f.browser();
		assert.equal(f.workspace.mock.callCount(), 0, "focus precedes the verified snapshot");
		await setImmediate();
		assert.match(f.bottom(), /Double-click node/);
		f.setShortcutHintMode("auto");
		assert.equal(f.bottom().includes("r Refresh"), mode === "regular");
		f.setShortcutHintMode("always");
		assert.match(f.bottom(), /↑↓.*←→.*Enter.*\/ Search.*r Refresh/);
		f.send("/", "r", F6);
		assert.doesNotMatch(f.bottom(), /r Refresh|Double-click node/);
		assert.match(f.view(), /› aaaaaaaa/);
		assert.equal(f.workspace.mock.callCount(), 1);
		f.send(ESC);
		assert.equal(f.browser(), panel);
		f.send(LEFT, RIGHT, DOWN, RIGHT, DOWN, DOWN, ENTER);
		await setImmediate();
		assert.deepEqual(f.opened, ["workspace:item-1.txt"], "wrapped paths are one navigation target");
		f.send(F6, "]");
		await setImmediate();
		assert.ok(f.inDiff());
		assert.match(f.view(), /item-2.txt/);
		assert.match(f.bottom(), /Enter Quote.*\[ \] Files.*p\/n Changes.*Esc Back/);
		f.setShortcutHintMode("auto");
		assert.equal(f.bottom().includes("Enter Quote"), mode === "regular");
		f.setShortcutHintMode("never");
		assert.match(f.bottom(), /Ruler: Jump/);
		f.send(ESC);
		assert.equal(f.browser(), panel);
		f.view();
		f.send(PAGE_DOWN);
		assert.doesNotMatch(f.view(), /item-2\.txt/);
		f.send(END);
		assert.match(f.view(), /item-24\.txt/);
		f.send(PAGE_UP);
		assert.doesNotMatch(f.view(), /item-24\.txt/);
		f.send(END, ENTER);
		await setImmediate();
		assert.equal(f.opened.at(-1), "workspace:item-24.txt");
		f.setShortcutHintMode("always");
		assert.match(f.bottom(32), /Enter Quote.*\d+–\d+\/\d+/);
		f.send(HOME);
		assert.doesNotMatch(f.bottom(), /Enter Quote/);
		f.send(ENTER);
		assert.equal(f.editor.getText(), "existing draft", "context lines are not changes");
		f.send("n", "n");
		assert.match(f.view(), /›- last/);
		f.send(ENTER);
		assert.equal(f.editor.getText(), 'existing draft\n\ndiff "item-24.txt"\n@@ -4,1 +4,1 @@\n-4 | last\n+4 | updated');
		assert.equal(f.tui.getFocusedComponent(), f.editor);
		assert.equal(f.isOpen(), false);
	});

	test(`Git ${mode}: explicit history paging, read-only commits and live editor restoration`, async t => {
		const f = await fixture(t, mode);
		f.send(F6);
		await setImmediate();
		f.view();
		f.send(UP, UP, ENTER);
		await setImmediate();
		assert.deepEqual(f.pages, [0, 1]);
		f.send("/", "previous", ENTER);
		await setImmediate();
		assert.match(f.view(), /▼ bbbbbbbb/);
		f.send(DOWN, ENTER, DOWN, ENTER);
		await setImmediate();
		assert.deepEqual(f.opened, ["commit:archived.txt"]);
		f.setShortcutHintMode("always");
		assert.match(f.bottom(), /p\/n Changes.*Esc Back/);
		assert.doesNotMatch(f.bottom(), /Enter Quote/);
		f.send(ENTER);
		assert.ok(f.inDiff());
		f.send(ESC);
		f.browser();
		const next = f.makeEditor();
		next.setText("replacement");
		f.dock.removeChild(f.editor);
		f.dock.addChild(next);
		f.send(F6);
		assert.equal(f.tui.getFocusedComponent(), next);
		assert.equal(f.editor.getText(), "existing draft");
		f.send(F6, ESC);
		assert.equal(next.getText(), "replacement");
		assert.ok(next.focused && !f.isOpen());
	});
}

test("Git stale Diff switches refresh instructions without reloading the file", async t => {
	const f = await fixture(t, "regular");
	const { GitCodePreviewPanel } = await import("../../mpep/statusline/git/code-preview.ts");
	f.send(F6);
	await setImmediate();
	f.view();
	f.send(DOWN, RIGHT, DOWN, ENTER);
	await setImmediate();
	const panel = f.tui.getFocusedComponent();
	assert.ok(panel instanceof GitCodePreviewPanel);
	panel.setData({ kind: "stale" });
	assert.match(f.view(), /Esc to go back, then r to refresh/);
	assert.doesNotMatch(f.bottom(), /Enter Quote/);
	f.setShortcutHintMode("never");
	assert.match(f.view(124), /press Esc twice, then double-click/);
});

test("Git fullscreen: the F6 suffix belongs to the mouse target and keyboard resumes at the clicked file", async t => {
	const f = await fixture(t, "fullscreen");
	f.setShortcutHintMode("always");
	f.click("F6");
	assert.equal(f.resolveRoot.mock.callCount(), 2);
	assert.equal(f.isOpen(), false);
	f.click("F6");
	await setImmediate();
	f.browser();
	f.click("Modified files");
	f.click("item-1.txt");
	assert.ok(f.inDiff());
	f.send(ESC);
	f.view();
	f.send(DOWN, ENTER);
	assert.deepEqual(f.opened, ["workspace:item-1.txt", "workspace:item-2.txt"]);
	f.send(ESC, F6);
	assert.ok(f.editor.focused && !f.isOpen());
});

test("Git refresh replaces old reads without reopening or stealing a dialog's focus", async t => {
	const f = await fixture(t, "regular");
	const initial = Promise.withResolvers<GitChangeFile[]>();
	f.workspace.mock.mockImplementationOnce(() => initial.promise);
	f.send(F6);
	await setImmediate();
	f.resolveRoot.mock.mockImplementationOnce(async () => "/nested");
	f.send("r");
	await setImmediate();
	assert.ok(f.workspace.mock.calls[0].arguments[1]?.aborted);
	assert.equal(f.workspace.mock.calls[1].arguments[0], "/nested");
	initial.resolve([file("obsolete")]);
	await setImmediate();
	assert.match(f.view(), /Modified files \(25\)/);
	const received: string[] = [];
	const selector = { render: () => [], invalidate() {}, handleInput: (data: string) => received.push(data) };
	const approval = f.tui.showOverlay(selector);
	f.send(F6);
	assert.doesNotMatch(f.status(), /F6/);
	assert.deepEqual(received, [F6]);
	approval.hide();
	f.send(ESC);
	f.tui.setFocus(selector);
	f.send(F6);
	assert.deepEqual(received, [F6, F6]);
	f.tui.setFocus(f.editor);
	const pending = Promise.withResolvers<string>();
	f.resolveRoot.mock.mockImplementationOnce(() => pending.promise);
	f.send(F6, F6);
	pending.resolve("/late");
	await setImmediate();
	assert.ok(f.editor.focused && !f.isOpen());
	assert.equal(f.workspace.mock.callCount(), 2);
});
