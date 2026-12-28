import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, KeybindingsManager as AppKeys } from "@earendil-works/pi-coding-agent";
import {
	Container, getCapabilities, hyperlink, Markdown, ScrollView, setCapabilities, stripTerminalSequences,
	TuiAltScreen, TuiMainScreen, VStack, type Component, type TUI, type TuiInputListener,
} from "@earendil-works/pi-tui";
import { theme } from "../shared/transcript-fixture.ts";
import { editorTheme, MemoryTerminal } from "./terminal.ts";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import { installMarkdownLinkColor } from "../../mpep/path-links/link-color.ts";
import { transformPathMarkdown } from "../../mpep/path-links/paths.ts";
import { installPathReading } from "../../mpep/path-links/reading.ts";
import { readingProvider, registerReadingProvider, type ReadingBlock, type ReadingTarget } from "../../mpep/shared/reading/targets.ts";
import { decorateFrame, markWrapLines } from "../../mpep/shared/selection/markers.ts";

// The transcript fixture isolates Pi's profile before the extension factories load.
const { CustomEditor, InteractiveMode, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
const { default: pathLinks } = await import("../../mpep/path-links/index.ts");
const { default: navigator } = await import("../../mpep/turn-navigator/index.ts");
const cwd = fileURLToPath(new URL("../", import.meta.url));
const source = "path-links/terminal.ts";
const file = resolve(cwd, source);
const url = "https://example.invalid/inspect";
const other = "https://example.invalid/replacement";
type Link = Extract<ReadingTarget, { kind: "link" }>;

function capabilities(t: TestContext) {
	const saved = getCapabilities();
	setCapabilities({ ...saved, images: null, hyperlinks: true });
	t.after(() => setCapabilities(saved));
}

function fixture(t: TestContext, mode: ReadingBlock["mode"]) {
	capabilities(t);
	const opened: string[] = [];
	const terminal = new MemoryTerminal();
	const tui = mode === "fullscreen" ? new TuiAltScreen(terminal, false, undefined, {
		openUrl: target => opened.push(target), copyOnSelect: false,
	}) : new TuiMainScreen(terminal, false);
	let base = cwd;
	const open = async (target: string) => { opened.push(target); };
	if (mode === "fullscreen") {
		const interaction = installPathLinkInteraction({ theme: () => theme, cwd: () => base, openPath: open });
		t.after(() => interaction.dispose());
		assert.ok(interaction.attach(tui));
	}
	const dispose = installPathReading(tui, { cwd: () => base, open });
	t.after(dispose);
	t.after(installMarkdownLinkColor({ fullscreen: () => mode === "fullscreen" }));
	const provider = readingProvider(tui, "path-links")!;
	assert.ok(provider);
	const owner = { render: () => assert.fail("must not render the live component"), invalidate() {} };
	const block = { mode, visit: {}, component: owner, document: new Container(), width: 79 };
	function read(lines: readonly string[]): Link[] {
		const result = provider({ ...block, lines });
		assert.equal(result?.lines, undefined);
		return (result?.targets ?? []).map(target => {
			assert.equal(target.kind, "link");
			return target;
		});
	}
	function render(text: string, width = 96, show = false) {
		const style = Reflect.get(InteractiveMode.prototype, "getMarkdownThemeWithSettings").call({
			settingsManager: { getCodeBlockIndent: () => "  ", getShowLinkUrls: () => show },
			sessionManager: { getCwd: () => base },
		});
		return new Markdown(text, 0, 0, style, undefined, {
			transform: raw => transformPathMarkdown(raw, mode),
		}).render(width);
	}
	return { tui, read, render, dispose, opened, move: () => { base = resolve(cwd, "path-links"); } };
}

for (const mode of ["regular", "fullscreen"] as const) {
	test(`path reading ${mode}: rendered links, bare URL, named file and local spelling`, t => {
		const f = fixture(t, mode);
		const rows = f.render(`[Guide](${url}) ${url} [Code](${source}#L3-L5) ${source}:42:7`);
		const visible = rows.map(stripTerminalSequences).join("").trim();
		assert.equal(visible, mode === "regular" ? `Guide ${url} Code ${source}:42:7` : "Guide inspect Code terminal.ts:42:7");
		const targets = f.read(rows);
		assert.deepEqual(targets.map(target => target.detail), [url, url, file + "#L3-L5", file + ":42:7"]);
		assert.equal(targets[0]!.label, "Guide");
		assert.equal(targets[2]!.label, "Code");
		assert.ok(targets.every(target => target.current()));
		targets[0]!.open();
		targets[2]!.open();
		targets[3]!.open();
		assert.deepEqual(f.opened, [url, pathToFileURL(file).href, file]);
	});

	test(`path reading ${mode}: wrap a tagged occurrence once, keep repeats and skip printed addresses`, t => {
		const f = fixture(t, mode);
		const named = `[a-long-wrapped-title](${url})`;
		const rows = f.render(`${named}  \n${named}`, 12, true);
		assert.ok(rows.length > 2);
		const first = f.read(rows);
		assert.deepEqual(first.map(target => target.detail), [url, url]);
		assert.equal(first[0]!.row, 0);
		assert.ok(first[1]!.row > 1);
		assert.notEqual(first[0]!.id, first[1]!.id);
		const shifted = f.read(["new row", ...rows]);
		assert.deepEqual(shifted.map(target => target.id), first.map(target => target.id));
		assert.equal(shifted[0]!.row, 1);
		assert.equal(first[0]!.current(), false);
		const repeated = f.read([hyperlink("same", url), hyperlink("same", url)]);
		assert.equal(repeated.length, 2);
		assert.notEqual(repeated[0]!.id, repeated[1]!.id);
		const remaining = f.read([hyperlink("same", url)])[0]!;
		assert.ok(!repeated.some(target => target.id === remaining.id));
	});

	test(`path reading ${mode}: no hidden, unsupported, missing or stale destinations`, t => {
		const f = fixture(t, mode);
		assert.deepEqual(f.read([
			`\x1b[8m${hyperlink("secret", url)} ${url}\x1b[28m`,
			...markWrapLines(["only visible prose"], hyperlink("not painted", url)),
			...decorateFrame([{
				role: "body", line: source, left: 0, right: 0, src: 0, part: 0, partCount: 1,
			}], 80, [url]),
			hyperlink(url, "javascript:alert(1)"), hyperlink("x", "ftp://example.invalid/file"),
			hyperlink("empty", "https://"), hyperlink(" ", url), hyperlink("x", "mpep-path:%GG"),
			hyperlink("x", "mpep-path:" + encodeURIComponent("//example.invalid/share")),
			hyperlink("x", "file://example.invalid/share/a.txt"), "path-links/not-present.ts",
			"/reload --out=./dist/a.js 1/2/3", "mpep-path:path-links%2Fterminal.ts",
		]), []);
		const rows = [hyperlink("Guide", url)];
		const old = f.read(rows)[0]!;
		rows[0] = hyperlink("Guide", other);
		assert.equal(old.current(), false);
		old.open();
		const fresh = f.read(rows)[0]!;
		assert.equal(fresh.detail, other);
		assert.notEqual(fresh.id, old.id);
		assert.deepEqual(f.read([]), []);
		fresh.open();
		const last = f.read(rows)[0]!;
		f.dispose();
		assert.equal(readingProvider(f.tui, "path-links"), undefined);
		assert.equal(last.current(), false);
		last.open();
		assert.deepEqual(f.opened, []);
	});
}

test("path reading regular: resolve an unlinked file on the session host; keep positions out of the opener", t => {
	const f = fixture(t, "regular");
	const absolute = f.render("`" + file.replaceAll("\\", "/") + ":42`");
	assert.equal(absolute.map(stripTerminalSequences).join("").trim(), "terminal.ts:42");
	assert.equal(f.read(absolute)[0]!.detail, file + ":42");
	const rows = f.render(`see ${source}:42 and ${source}:42`);
	assert.ok(!rows.join("").includes("\x1b]8;"));
	const [a, b] = f.read(rows);
	assert.ok(a && b);
	assert.notEqual(a.id, b.id);
	assert.equal(a.detail, file + ":42");
	a.open();
	f.move();
	assert.equal(b.current(), false);
	b.open();
	assert.deepEqual(f.opened, [file]);
	assert.deepEqual(f.read([hyperlink("private", "mpep-path:path-links%2Fterminal.ts")]), []);
});

test("path reading regular: a full raw URL spanning several native rows has one inspection target", t => {
	const f = fixture(t, "regular");
	const full = url + "/__guide__/[id].tsx?lang=en&next=a%2Fb#section-2";
	const rows = f.render(full, 14);
	assert.ok(rows.length > 2);
	assert.deepEqual(f.read(rows).map(target => [target.row, target.detail]), [[0, full]]);
	setCapabilities({ ...getCapabilities(), hyperlinks: false });
	assert.deepEqual(f.read([url, "www.example.invalid/guide"]).map(target => target.detail),
		[url, "https://www.example.invalid/guide"]);
});

// Exercise the actual shortcut, panel, registry and two-step Reader, not a
// test-side imitation of Enter. All activation sinks are in memory.
async function host(t: TestContext, mode: ReadingBlock["mode"]) {
	capabilities(t);
	const { RegularPanel } = await import("../../mpep/turn-navigator/regular-panel.ts");
	const terminal = new MemoryTerminal(80, 16);
	const opened: string[] = [];
	const tui = mode === "regular" ? new TuiMainScreen(terminal, false) : new TuiAltScreen(terminal, false, undefined, {
		openUrl: href => opened.push(href), copyOnSelect: false,
	});
	const document = new Container();
	const chat = new Container();
	const prompt = new UserMessageComponent("inspect the reply");
	const reply = mode === "regular" ? { render: () => [], invalidate() {} } : new UserMessageComponent(`[Guide](${url})`);
	chat.addChild(prompt);
	chat.addChild(reply);
	document.addChild(new Container());
	document.addChild(chat);
	const widgets = new Container();
	const dock = new Container();
	const editor = new CustomEditor(tui, editorTheme, { matches: () => false } as unknown as AppKeys);
	dock.addChild(editor);
	for (const component of [document, widgets, dock]) tui.addChild(component);
	const transcript = new ScrollView(document, { primary: true, follow: "end" });
	if (tui instanceof TuiAltScreen) {
		tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, widgets, dock]));
	}
	tui.setFocus(editor);
	const mounts = new Map<string, Component & { dispose?(): void }>();
	const ctx = {
		mode: "tui", hasUI: true, sessionManager: { getCwd: () => cwd },
		ui: {
			theme, notify: assert.fail,
			onTerminalInput: (listener: TuiInputListener) => tui.addInputListener(listener),
			setWidget(name: string, factory?: (host: TUI) => Component) {
				const previous = mounts.get(name);
				previous?.dispose?.();
				if (previous) widgets.removeChild(previous);
				mounts.delete(name);
				const widget = factory?.(tui);
				if (widget) {
					mounts.set(name, widget);
					widgets.addChild(widget);
				}
			},
		},
	};
	function mount(factory: typeof pathLinks) {
		const handlers = new Map<string, (event: object, context: object) => void>();
		factory({ on: handlers.set.bind(handlers), registerMarkdownTransformer() {} } as unknown as ExtensionAPI);
		handlers.get("session_start")!({}, ctx);
		return () => handlers.get("session_shutdown")!({}, ctx);
	}
	const stopNavigator = mount(navigator);
	const stopPaths = mode === "fullscreen" ? mount(pathLinks) : installPathReading(tui, {
		cwd: () => cwd, open: async address => { opened.push(address); },
	});
	t.after(() => {
		stopPaths();
		stopNavigator();
		tui.stop({ preserveScreen: true });
	});
	assert.ok(readingProvider(tui, "path-links"));
	tui.start();
	function paint() {
		tui.renderNow();
		tui.renderNow();
		const focus = tui.getFocusedComponent();
		const rows = tui instanceof TuiAltScreen ? tui.getScreenLines() :
			focus instanceof RegularPanel ? focus.render(terminal.columns) : tui.render(terminal.columns);
		return rows.map(stripTerminalSequences).join("\n");
	}
	function send(...keys: string[]) {
		for (const key of keys) terminal.input!(key);
	}
	return { tui, prompt, reply, send, paint, opened, stopPaths };
}

test("F8 fullscreen: inspect before opening a mounted link and retire on shutdown", async t => {
	const { tui, send, paint, opened, stopPaths } = await host(t, "fullscreen");
	assert.doesNotMatch(paint(), /example\.invalid/);
	send("\x1b[19~", "\t", "\x1b[C", "\r", "\r");
	assert.deepEqual(opened, [], "a second Enter before paint is insufficient");
	assert.ok(paint().includes(url));
	send("\x1b");
	assert.ok(!paint().includes(url));
	send("\r");
	assert.ok(paint().includes(url));
	send("\r");
	assert.deepEqual(opened, [url]);
	send("\r");
	assert.ok(paint().includes(url));
	stopPaths();
	assert.equal(readingProvider(tui, "path-links"), undefined);
	send("\r");
	assert.deepEqual(opened, [url]);
});

test("F8 regular: inspect a zero-height sibling only through its live retained projection", async t => {
	const { tui, prompt, reply, send, paint, opened } = await host(t, "regular");
	let visible = true;
	t.after(registerReadingProvider(tui, "turn-fold", block => {
		if (block.component !== prompt) return;
		const expanded = visible;
		return {
			retained: {
				members: [{ component: reply, lines: expanded ? ["retained body", hyperlink("Guide", url)] : [] }],
				current: () => visible === expanded,
			},
		};
	}));
	assert.doesNotMatch(paint(), /retained body|example\.invalid/);
	send("\x1b[19~", "\t");
	assert.match(paint(), /retained body/);
	send("\x1b[C", "\r");
	assert.ok(paint().includes(url));
	assert.deepEqual(opened, []);
	send("\r");
	assert.deepEqual(opened, [url]);
	send("\r");
	assert.ok(paint().includes(url));
	visible = false;
	send("\r");
	assert.deepEqual(opened, [url]);
	assert.doesNotMatch(paint(), /retained body|example\.invalid/);
});
