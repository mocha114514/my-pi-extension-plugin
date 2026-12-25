import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import { initTheme, InteractiveMode, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	getOsc8LinkAtColumn,
	Markdown,
	type MarkdownTheme,
	resetCapabilitiesCache,
	setCapabilities,
	sliceByColumn,
	stripTerminalSequences,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { setupMarkdownEnhancements } from "../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts";
import { patchSelectionCopy } from "../../mpep/path-links/copy.ts";
import { installEditorPathChips } from "../../mpep/path-links/editor.ts";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import { installMarkdownLinkColor } from "../../mpep/path-links/link-color.ts";
import {
	decodePathHref,
	expandPathLinks,
	resolvePrivatePathTarget,
	transformPathMarkdown,
} from "../../mpep/path-links/paths.ts";
import { editorTheme, MemoryTerminal, pathTheme } from "./terminal.ts";

const cwd = resolve("mpep");
const source = "path-links/paths.ts";
const absolute = resolve(cwd, source);
const fileUrl = pathToFileURL(absolute).href;
const copy = (text: string) => expandPathLinks(text, stripTerminalSequences).trimEnd();

// Exercise the installed coding-agent's real session-relative resolver, not a
// second implementation of its suffix parsing or an invented OSC 8 sequence.
function theme(show = false): MarkdownTheme {
	return Reflect.get(InteractiveMode.prototype, "getMarkdownThemeWithSettings").call({
		settingsManager: { getCodeBlockIndent: () => "  ", getShowLinkUrls: () => show },
		sessionManager: { getCwd: () => cwd },
	});
}

function render(text: string, show = false, mode: "fullscreen" | "regular" = "fullscreen") {
	return new Markdown(text, 0, 0, theme(show), undefined, {
		transform: (markdown) => transformPathMarkdown(markdown, mode),
	});
}

beforeEach(() => {
	initTheme("dark");
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
});
afterEach(() => resetCapabilitiesCache());

test("path-links: explicit files keep the native resolver, original spelling and fallback foreground", (t) => {
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	for (const suffix of ["", ":12", ":12:7", "#L3-L5"]) {
		const raw = source + suffix;
		const md = `[code](${raw})`;
		assert.equal(transformPathMarkdown(md), md);
		const line = render(md).render(120)[0]!;
		assert.equal(getOsc8LinkAtColumn(line, 0), fileUrl);
		assert.equal(copy(line), raw);
		assert.equal(getOsc8LinkAtColumn(render(md, false, "regular").render(120)[0]!, 0), fileUrl);
	}
	const missing = new Markdown("[missing](path-links/not-present.ts)", 0, 0, theme(), {
		color: (text) => `\x1b[31m${text}\x1b[39m`,
	}).render(100)[0]!;
	assert.match(missing, /\x1b\[31mmissing/);
	assert.equal(getOsc8LinkAtColumn(missing, 0), undefined);
	assert.equal(copy(missing), "missing (path-links/not-present.ts)");
});

test("path-links: showLinkUrls preserves one target on full selection, expands a label alone", (t) => {
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	for (const href of ["https://example.org/docs", `${source}#L3-L5`, fileUrl]) {
		const line = render(`[ref](${href})`, true).render(512)[0]!;
		assert.equal(copy(line), `ref (${href})`);
		assert.equal(copy(sliceByColumn(line, 0, 3, true)), href === fileUrl ? absolute : href);
	}
	const nativePath = absolute.replaceAll("\\", "/");
	const native = render("[src](<" + nativePath + ">)", true).render(512)[0]!;
	assert.equal(copy(native), "src (" + nativePath + ")");
	const bare = render("`./path-links/paths.ts:12`", true).render(128)[0]!;
	assert.equal(copy(bare), "paths.ts:12 (./path-links/paths.ts:12)");
	assert.equal(copy(sliceByColumn(bare, 0, 11, true)), "./path-links/paths.ts:12");
});

for (const kind of ["Markdown", "editor chips"]) {
	test("path-links: equal targets on separate hard rows stay independent in " + kind, async (t) => {
		const terminal = new MemoryTerminal(32, 10);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => { copied.push(text); return true; },
		});
		t.after(patchSelectionCopy());
		const chips = kind === "editor chips";
		const target = chips ? resolve(cwd, "pictures", "sample.png") : "https://example.org/docs";
		const label = chips ? "sample.png" : "docs";
		const row = chips ? 1 : 0;
		if (chips) {
			t.after(installEditorPathChips(pathTheme));
			const editor = new Editor(tui, editorTheme, { paddingX: 0 });
			editor.setText(target + "\n" + target);
			tui.addChild(editor);
		} else {
			t.after(installMarkdownLinkColor({ fullscreen: () => true }));
			const link = "[" + label + "](" + target + ")";
			tui.addChild(render(link + "  \n" + link));
		}
		tui.start();
		try {
			tui.renderNow();
			for (const line of tui.getScreenLines().slice(row, row + 2)) {
				assert.equal(stripTerminalSequences(line).trim(), label);
			}
			terminal.drag(0, row, label.length - 1, row + 1);
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, [target + "\n" + target]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
}

test("path-links: a single editor chip spanning visual rows expands only once", async (t) => {
	const terminal = new MemoryTerminal(14, 12);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => { copied.push(text); return true; },
	});
	t.after(patchSelectionCopy());
	t.after(installEditorPathChips(pathTheme));
	const editor = new Editor(tui, editorTheme, { paddingX: 0 });
	const target = resolve(cwd, "pictures", "this-is-a-very-long-image-name.png");
	editor.setText(target);
	tui.addChild(editor);
	tui.start();
	try {
		tui.renderNow();
		const rows = tui.getScreenLines().filter((line) => getOsc8LinkAtColumn(line, 0));
		assert.ok(rows.length > 1);
		terminal.drag(0, 1, 2, rows.length);
		await tui.copyActiveSelectionToClipboard();
		assert.deepEqual(copied, [target]);

		// Selecting only two cells of the second visual row must also paint
		// the other fragments and still emit exactly one path on native copy.
		terminal.drag(3, 2, 2);
		tui.renderNow();
		const selected = tui.getScreenLines().slice(1, rows.length + 1).map((row) => {
			const span = /\x1b\[7m(.*?)\x1b\[27m/.exec(row);
			assert.ok(span);
			return stripTerminalSequences(span[1]!).trim();
		});
		assert.equal(selected.join(""), "this-is-a-very-long-image-name.png");
		await tui.copyActiveSelectionToClipboard();
		assert.deepEqual(copied, [target, target]);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("path-links: nested file links sharing a URL retain their own copy spelling and click target", (t) => {
	const terminal = new MemoryTerminal(80, 8);
	const opened: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		openUrl: (url) => opened.push(url),
		copyOnSelect: false,
	});
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	const relative = "./" + source + ":12";
	tui.addChild(render("**[A](" + fileUrl + ")** [B](" + relative + ")"));
	tui.start();
	try {
		tui.renderNow();
		const line = tui.getScreenLines()[0]!;
		assert.equal(stripTerminalSequences(line).trim(), "A B");
		terminal.click(0, 0);
		terminal.click(2, 0);
		assert.deepEqual(opened, [fileUrl, fileUrl]);
		const labels = [0, 2].map((col) => copy(sliceByColumn(line, col, 1, true)));
		assert.deepEqual(labels, [absolute, relative]);
		assert.equal(copy(line), absolute + " " + relative);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("path-links: full wrapped selections do not expand a printed address twice without the enhancer", async (t) => {
	const terminal = new MemoryTerminal(15, 8);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: false,
		copySelection: async (text) => { copied.push(text); return true; },
	});
	t.after(patchSelectionCopy());
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	const href = "https://example.org/docs/intro";
	const label = "very-long-document-label";
	const markdown = render("[" + label + "](" + href + ")", true);
	tui.addChild(markdown);
	tui.start();
	try {
		tui.renderNow();
		const rows = markdown.render(terminal.columns);
		assert.ok(rows.length > 1);
		terminal.drag(0, 0, terminal.columns - 1, rows.length - 1);
		await tui.copyActiveSelectionToClipboard();
		assert.equal(copied[0], label + " (" + href + ")");
		tui.resetTextSelection();
		terminal.drag(0, 0, 3);
		await tui.copyActiveSelectionToClipboard();
		assert.equal(copied[1], href);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("path-links: Markdown reaches Pi fullscreen hover, local activation and real selection copy", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new MemoryTerminal(80, 8);
	const opened: string[] = [];
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		openUrl: (url) => opened.push(url),
		copyOnSelect: false,
		copySelection: async (text) => { copied.push(text); return true; },
	});
	const releaseMarkdown = setupMarkdownEnhancements({ registerMarkdownTransformer() {} } as unknown as ExtensionAPI);
	t.after(releaseMarkdown);
	t.after(patchSelectionCopy());
	const interaction = installPathLinkInteraction({
		theme: pathTheme,
		cwd: () => cwd,
		openPath: async (target) => { opened.push(target); },
	});
	t.after(() => interaction.dispose());
	t.after(installMarkdownLinkColor({ fullscreen: () => interaction.attach(tui) }));
	const raw = "./path-links/paths.ts:12:4";
	const markdown = render("`" + raw + "`");
	tui.addChild(markdown);
	tui.start();
	try {
		tui.renderNow();
		const first = tui.getScreenLines()[0]!;
		assert.equal(decodePathHref(getOsc8LinkAtColumn(first, 0)), raw);
		terminal.input!("\x1b[<35;1;1M");
		t.mock.timers.tick(160);
		tui.renderNow();
		assert.ok(stripTerminalSequences(tui.getScreenLines().join("\n")).includes(raw));
		terminal.click(0, 0);
		assert.deepEqual(opened, [absolute]);
		tui.renderNow();
		terminal.drag(1, 0, 10);
		await tui.copyActiveSelectionToClipboard();
		assert.deepEqual(copied, [raw]);
		assert.deepEqual(opened, [absolute]);
		releaseMarkdown();
		markdown.invalidate();
		assert.equal(decodePathHref(getOsc8LinkAtColumn(markdown.render(80)[0]!, 0)), raw);
	} finally {
		tui.stop({ preserveScreen: true });
	}
});

test("path-links: private targets require a local path and an attached opener", (t) => {
	let fullscreen = true;
	t.after(installMarkdownLinkColor({ fullscreen: () => fullscreen }));
	for (const bad of ["https://example.org", "javascript:alert(1)", "file:///etc", "//host/share", "\\\\host\\share", "a\x00b"]) {
		assert.equal(resolvePrivatePathTarget(bad, cwd), undefined);
		const href = `mpep-path:${encodeURIComponent(bad)}`;
		assert.equal(decodePathHref(href), undefined);
		assert.equal(getOsc8LinkAtColumn(render(`[x](<${href}>)`).render(120)[0]!, 0), undefined);
	}
	for (const href of ["mpep-path:%GG", "vscode://file/x", "ftp://example.org/file"]) {
		assert.equal(getOsc8LinkAtColumn(render(`[x](<${href}>)`).render(100)[0]!, 0), undefined);
	}
	fullscreen = false;
	assert.equal(getOsc8LinkAtColumn(render("[x](mpep-path:src%2Fmain.ts)").render(80)[0]!, 0), undefined);
});

test("path-links: nested and streaming code is opaque, prose resumes after the container", () => {
	const code = "cat ./src/example/file.ts --help";
	const prose = "open ./src/example/file.ts here";
	const rewritten = transformPathMarkdown(prose);
	assert.match(rewritten, /mpep-path:/);
	for (const block of [
		["> ```shell", "> " + code, "> ```"],
		["> > ~~~~", "> > " + code, "> > ~~~~"],
		["1. item", "", "   - ```shell", "     " + code, "     ```"],
		["    " + code], ["\t" + code], ["    - " + code],
		["> ~~~", "> " + code],
	]) {
		const source = block.join("\n");
		assert.equal(transformPathMarkdown(source + "\n\n" + prose), source + "\n\n" + rewritten);
	}
	const pending = "- ~~~js\n  " + code;
	assert.equal(transformPathMarkdown(pending), pending);
});

test("path-links: decoded labels cannot introduce controls or Markdown; OSC and copy retain the URL", (t) => {
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	for (const label of ["a%0Ab", "a%1B%5B31mb", "%2Ax%2A", "a%7Cb", "%E4%B8%AD%E6%96%87"]) {
		const url = "https://example.org/" + label;
		const lines = render("`" + url + "`").render(96);
		assert.equal(lines.length, 1);
		const line = lines[0]!;
		assert.equal(stripTerminalSequences(line).trim(), label.startsWith("%E4") ? "中文" : label);
		assert.equal(getOsc8LinkAtColumn(line, 0), url);
		assert.equal(copy(line), url);
	}
});

for (const linksFirst of [true, false]) {
	test("path-links: label style precedes token splitting, linksFirst=" + linksFirst, (t) => {
		const installLinks = () => installMarkdownLinkColor({ fullscreen: () => true });
		const enhance = () => setupMarkdownEnhancements({ registerMarkdownTransformer() {} } as unknown as ExtensionAPI);
		const first = linksFirst ? installLinks() : enhance();
		const second = linksFirst ? enhance() : installLinks();
		t.after(first);
		t.after(second);
		const url = "https://example.org/label";
		const labels: string[] = [];
		const style = theme();
		style.link = (value) => { labels.push(value); return value; };
		const md = new Markdown("[alpha <br> beta](" + url + ") [a $x$ b](" + url + ")", 0, 0, style, {
			color: (text) => "\x1b[31m" + text + "\x1b[39m",
		});
		const rows = md.render(96);
		assert.equal(labels.length, 2);
		assert.match(stripTerminalSequences(labels[0]!), /alpha\nbeta/);
		assert.doesNotMatch(labels.join(""), /\x1b\[31m/);
		assert.equal(getOsc8LinkAtColumn(rows[0]!, 0), url);
		assert.equal(Object.hasOwn(md, "renderInlineTokens"), false);
		first();
		md.invalidate();
		assert.equal(getOsc8LinkAtColumn(md.render(96)[0]!, 0), url);
	});
}

test("path-links: hover treats decoded file names as plain text without changing activation", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const terminal = new MemoryTerminal(100, 12);
	const opened: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, { openUrl: (url) => opened.push(url) });
	const interaction = installPathLinkInteraction({ theme: pathTheme });
	const href = fileUrl + "%1B%5B31m_suffix";
	tui.addChild(render("[file](<" + href + ">)"));
	tui.start();
	t.after(() => {
		interaction.dispose();
		tui.stop({ preserveScreen: true });
	});
	assert.ok(interaction.attach(tui));
	tui.renderNow();
	terminal.input!("\x1b[<35;1;1M");
	t.mock.timers.tick(160);
	tui.renderNow();
	const preview = tui.getScreenLines().slice(1).join("");
	assert.doesNotMatch(preview, /\x1b\[31m_suffix/);
	assert.match(stripTerminalSequences(preview), /\[31m_suffix/);
	terminal.click(0, 0);
	assert.deepEqual(opened, [href]);
});
