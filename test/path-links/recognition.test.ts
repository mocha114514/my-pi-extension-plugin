import assert from "node:assert/strict";
import test from "node:test";
import {
	Editor,
	getOsc8LinkAtColumn,
	Markdown,
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	TuiAltScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { installEditorPathChips } from "../../mpep/path-links/editor.ts";
import { installPathLinkInteraction } from "../../mpep/path-links/interaction.ts";
import {
	collapseLineVisual,
	decodePathHref,
	encodePathHref,
	expandPathLinks,
	findCollapsibleTokens,
	looksLikePathToken,
	resolvePrivatePathTarget,
	transformPathMarkdown,
	type CollapseMode,
} from "../../mpep/path-links/paths.ts";
import { installMarkdownLinkColor } from "../../mpep/path-links/link-color.ts";
import { editorTheme, MemoryTerminal, pathTheme, plain } from "./terminal.ts";

const windows = process.platform === "win32";
const image = windows ? "D:\\项目\\图片.png" : "/项目/图片.png";
const shortImage = windows ? "C:\\图.png" : "/图/图.png";
const spaced = windows ? "C:\\My Project\\封面 图.png" : "/My Project/封面 图.png";
const source = "src/页面.ts";

const theme = {
	heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain,
	codeBlockBorder: plain, quote: plain, quoteBorder: plain, hr: plain, listBullet: plain,
	bold: plain, italic: plain, strikethrough: plain, underline: plain,
};

function spans(line: string, mode: CollapseMode = "all"): string[] {
	return findCollapsibleTokens(line, mode).map(({ start, end, text }) => {
		assert.equal(line.slice(start, end), text);
		return text;
	});
}

function unchanged(line: string): void {
	assert.deepEqual(spans(line), [], line);
	assert.deepEqual(spans(line, "absolute-images"), [], line);
	assert.equal(transformPathMarkdown(line), line);
}

test("recognition: exact punctuation and line boundaries, including short absolute images", () => {
	for (const raw of [image, shortImage, image.replace("图片", "图片(1)")]) {
		for (const [before, after] of [
			["", ""], ["", " 看这里"], ["文件 ", ""], ["请查看：", "，确认一下。"],
			["请查看:", "。"], ["（", "）"], ["见(", "), next"], ["【", "】"],
			["「请查看：", "，确认一下。」"],
		]) {
			const line = before + raw + after;
			assert.deepEqual(spans(line), [raw]);
			assert.deepEqual(spans(line, "absolute-images"), [raw]);
			assert.equal(transformPathMarkdown(line), before + transformPathMarkdown(raw) + after);
			assert.equal(decodePathHref(encodePathHref(raw, "fullscreen")), raw);
		}
		assert.match(transformPathMarkdown(raw, "regular"), /\]\(<file:/);
	}
	assert.deepEqual(spans(`${image}、${shortImage}；${source}.`), [image, shortImage, source]);
});

test("recognition: file evidence versus explicit and code-delimited directory chains", () => {
	for (const raw of [source, "项目/子目录/mix文件.d.ts", "src/.gitignore", "./项目/目录", "../文档", "./README"]) {
		assert.ok(looksLikePathToken(raw), raw);
		assert.deepEqual(spans(raw), [raw]);
		assert.match(transformPathMarkdown(raw), /mpep-path:/);
		assert.equal(transformPathMarkdown(raw, "regular"), raw);
		assert.deepEqual(spans(raw, "absolute-images"), []);
	}
	for (const raw of ["a/b/c", "前端/后端/测试", "foo/bar"]) {
		unchanged(raw);
		unchanged(`"${raw}"`);
		assert.deepEqual(spans(`\`${raw}\``), [raw]);
		assert.match(transformPathMarkdown(`\`${raw}\``), /mpep-path:/);
		assert.equal(transformPathMarkdown(`\`${raw}\``, "regular"), `\`${raw}\``);
	}
	assert.deepEqual(spans("./资源/图.png src/test.png https://example.org/a.png", "absolute-images"), []);
});

test("recognition: spaces require an entire absolute file, paired quotes, or one complete codespan", () => {
	assert.deepEqual(spans(spaced), [spaced]);
	assert.deepEqual(spans(spaced, "absolute-images"), [spaced]);
	for (const [left, right] of [['"', '"'], ["'", "'"], ["“", "”"], ["「", "」"]]) {
		const line = `看${left}${spaced}${right}。`;
		assert.deepEqual(spans(line), [spaced]);
		assert.deepEqual(spans(line, "absolute-images"), [spaced]);
		assert.equal(transformPathMarkdown(line), `看${left}${transformPathMarkdown(spaced)}${right}。`);
	}
	assert.deepEqual(spans('打开 "src/首页 组件.ts" 后'), ["src/首页 组件.ts"]);
	assert.equal(transformPathMarkdown(`看\`${spaced}\`。`), `看${transformPathMarkdown(spaced)}。`);
	assert.deepEqual(spans(`${image} ${shortImage}`), [image, shortImage]);
	for (const line of [
		`请查看 ${spaced} 然后继续`, `看 ${spaced.replace("封面 图", "封面")} 继续`,
		`打开${image}然后编译`, `${image}然后编译`, "打开C:\\项目\\入口.ts然后编译",
		"请查看 C:\\My Project\\封面 图.png 然后继续", "看 ./src/组件 名.ts 然后继续",
	]) unchanged(line);
});

test("recognition: commands, arithmetic and dates are not file targets", () => {
	for (const line of [
		"/reload", "--out=./dist/a.js", "--out=src/app.ts", `--out=${image}`, `--out=\"${image}\"`,
		"2026/12/25", "12/25/2026", "`12/25/2026`", "1/2/3", "a/b/c", "1/2+3/4", "a / b / c",
		"`cat ./src/app.ts`", "`npm run ./scripts/build.ts --help`", "vscode://file/src/页面.ts",
		"\\\\server\\share\\图.png", "//server/share/图.png", "src/\x01bad.ts",
	]) unchanged(line);
	assert.deepEqual(spans(`2026/12/25 ${source} --out=./dist/a.js`), [source]);
	unchanged(windows ? "/tmp/项目/图.png" : "D:\\项目\\图.png");
});

for (const directory of ["[id]", "(group)"]) {
	const root = windows ? "C:\\app" : "/app";
	const route = (base: string, leaf: string) => [base, directory, leaf].join(windows ? "\\" : "/");
	const file = route(root, "page.tsx");
	const after = "src/after.ts";

	test(`recognition: ${directory} keeps the existing file, prefix and quoting rules`, () => {
		const relative = route("src", "page.tsx");
		for (const path of [file, relative, `${relative}:12`, route(".", "README"), route("..", "README")]) {
			assert.deepEqual(spans(path), [path]);
		}
		assert.deepEqual(spans(`"${file}" then ${relative}`), [file, relative]);
		const picture = route(root + " files", "my image.png");
		assert.deepEqual(spans(picture, "absolute-images"), [picture]);
		for (const [left, right] of [['"', '"'], ["'", "'"], ["“", "”"]]) {
			const line = `see ${left}${picture}${right} then ${after}`;
			assert.deepEqual(spans(line), [picture, after]);
			assert.deepEqual(spans(line, "absolute-images"), [picture]);
		}
		unchanged(route("word", "branch"));
		unchanged(`"${route("word", "branch")}"`);
		unchanged(`--out="${file}"`);
	});

	test(`recognition: ${directory} cannot consume a later formula or expose its contents`, () => {
		const [open, close] = directory === "[id]" ? ["\\[", "\\]"] : ["\\(", "\\)"];
		const pending = `${open}x + src/hidden.ts`;
		const formula = pending + close;
		unchanged(`math ${pending}`);
		unchanged(`math ${formula}`);
		unchanged(`math ${open}${file}${close}`);
		unchanged(`math \\${directory}\\page.tsx ${after}`);
		assert.deepEqual(spans(`${file} ${pending}`), [file]);
		assert.deepEqual(spans(`${file} ${formula} then ${after}`), [file, after]);
		assert.deepEqual(spans(`${formula} then ${file}`), [file]);
	});

	test(`recognition: ${directory} preserves escapes, explicit links, code and forward slashes`, () => {
		unchanged(`word\\${directory} ${after}`);
		for (const literal of [`word\\\\${directory}`, `[user](<${file}>)`]) {
			assert.equal(transformPathMarkdown(`${literal} ${after}`), `${literal} ${transformPathMarkdown(after)}`);
		}
		const forward = `src/${directory}/page.tsx`;
		assert.deepEqual(spans(`${forward} \`${file}\` ${after}`), [forward, file, after]);
		const block = `\`\`\`ts\n${file}\n\`\`\``;
		assert.equal(transformPathMarkdown(block), block);
	});

	test(`recognition: Pi activates the whole ${directory} file and an independent following path`, t => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		t.after(installMarkdownLinkColor({ fullscreen: () => true }));
		// Pi handles OSC 8 hit testing. Both activation routes terminate in memory.
		const terminal = new MemoryTerminal(100, 4);
		const opened: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			openUrl: href => opened.push(decodePathHref(href) ?? href),
			copyOnSelect: false,
			copySelection: async () => false,
		});
		const interaction = installPathLinkInteraction({
			theme: pathTheme,
			cwd: () => windows ? "D:/synthetic" : "/synthetic",
			openPath: async path => { opened.push(path); },
		});
		t.after(() => {
			interaction.dispose();
			tui.stop({ preserveScreen: true });
		});
		tui.setLayoutRoot(new Markdown(`${file} then ${after}`, 0, 0, theme, undefined, {
			transform: text => transformPathMarkdown(text),
		}));
		assert.ok(interaction.attach(tui));
		tui.start();
		tui.renderNow();
		const row = tui.getScreenLines()[0]!;
		const second = stripTerminalSequences(row).indexOf("after.ts");
		assert.ok(second > 0);
		terminal.click(0, 0);
		terminal.click(second, 0);
		assert.deepEqual(opened, [file, windows ? "D:\\synthetic\\src\\after.ts" : "/synthetic/src/after.ts"]);
		assert.equal(decodePathHref(getOsc8LinkAtColumn(row, 0)), file);
		assert.equal(decodePathHref(getOsc8LinkAtColumn(row, second)), after);
	});
}

test("recognition: retain each location spelling and strip it only from the open target", (t) => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	t.after(resetCapabilitiesCache);
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	// No filesystem resolver: production must provide its own private transport.
	const cwd = windows ? "D:\\fixture" : "/fixture";
	for (const suffix of [":12", ":12:7", "#L12", "#L12-L20", "#L12-20"]) {
		const raw = source + suffix;
		const line = `见：${raw}，继续。`;
		assert.deepEqual(spans(line), [raw]);
		const href = `mpep-path:${encodeURIComponent(raw)}`;
		assert.equal(transformPathMarkdown(line), `见：[页面.ts${suffix}](${href})，继续。`);
		assert.equal(decodePathHref(href), raw);
		assert.equal(resolvePrivatePathTarget(raw, cwd), resolvePrivatePathTarget(source, cwd));
		const rendered = new Markdown(transformPathMarkdown(line), 0, 0, theme).render(96)[0]!;
		assert.equal(stripTerminalSequences(rendered).trim(), `见：页面.ts${suffix}，继续。`);
		assert.equal(getOsc8LinkAtColumn(rendered, visibleWidth("见：")), href);
		assert.equal(getOsc8LinkAtColumn(rendered, visibleWidth(`见：页面.ts${suffix}`)), undefined);
		assert.equal(expandPathLinks(rendered, stripTerminalSequences).trimEnd(), line);
	}
});

test("recognition: URL queries and punctuation stay separate from files and protected Markdown", () => {
	const url = "https://example.org/中文?q=a/b&v=2#片段";
	const line = `网址：${url}，文件：${source}。`;
	assert.deepEqual(findCollapsibleTokens(line).map(({ kind, text }) => [kind, text]), [
		["url", url], ["file", source],
	]);
	assert.equal(transformPathMarkdown(line), `网址：[中文](<${url}>)，文件：${transformPathMarkdown(source)}。`);
	assert.equal(transformPathMarkdown("www.example.org/说明"), "[说明](<https://www.example.org/说明>)");
	assert.equal(transformPathMarkdown("ftp://example.org/a"), "ftp://example.org/a");
	assert.equal(transformPathMarkdown("[站点](www.example.org)"), "[站点](<https://www.example.org>)");
	unchanged(`[ref]: ${source}`);
	for (const token of [
		`[页面](${source})`, `[${source}][ref]`, `![图](<${spaced}>)`, `<${url}>`,
		`$x+${source}$`, `\\(${source}\\)`,
	]) {
		unchanged(token);
		assert.equal(transformPathMarkdown(`${token} ${source}`), `${token} ${transformPathMarkdown(source)}`);
	}
	for (const block of [`\`\`\`ts\n${source}\n\`\`\``, `    ${source}`, `$$\n${source}\n$$`]) {
		assert.equal(transformPathMarkdown(block), block);
	}
});

// Inspect Pi's actual inline tokens: images can render as plain alt text and
// a broken destination can look identical to a good link. No file resolver.
function firstInline(text: string, transform?: (source: string) => string) {
	const md = new Markdown(text, 0, 0, theme, undefined, { transform });
	md.render(180);
	const inline = Reflect.get(md, "cachedTokens").deref().tokens[0]?.tokens?.[0];
	assert.ok(inline, "expected an inline token from Pi");
	return { type: inline.type, raw: inline.raw, href: inline.href, title: inline.title };
}

for (const [name, raw] of [
	["brackets inside the label", "[指南 [src/页面.ts]](docs/readme.md)"],
	["single-quoted title", "[src/页面.ts](docs/file.md 'src/title.ts')"],
	["angle destination and parenthesized title", "[图](<assets/My File.png> (src/title.ts))"],
	["balanced destination and title", '[图](https://example.org/v(2)/intro.md "src/title.ts")'],
	["escaped double quotes", String.raw`[src/页面.ts](docs/file.md "say \"hello\" src/title.ts")`],
	["escaped label, parenthesis and single quote", String.raw`[文\] src/页面.ts](docs/a\)/b.md 'it\'s src/title.ts')`],
	["image with nested alt text", "![预览 [src/icon.ts]](img/pic(1).png 'src/title.ts')"],
	["image inside a link", '[![图](img/banner.png "src/thumb.ts")](docs/guide.md)'],
	["whitespace around destination", '[src/页面.ts](  docs/file.md  "ok"  )'],
	["escaped opening bracket", String.raw`[文\[ src/页面.ts](docs/file.md)`],
	["quoted title after balanced www destination", '[web](www.example.org/a(b)/c "src/title.ts")'],
	["closing bracket inside code label", "[`]` src/页面.ts](docs/page.md)"],
	["one escaped quote cannot swallow prose", String.raw`[文](docs/file.md "a\" src/title.ts")`],
] as const) {
	test("recognition: Pi inline protection — " + name, t => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		t.after(resetCapabilitiesCache);
		const tail = " 后文：src/after.ts 以及 https://example.org/after";
		const input = raw + tail;
		const original = firstInline(input);
		assert.equal(original.type, raw.startsWith("!") ? "image" : "link", "native Pi must recognize the example");
		assert.equal(original.raw, raw, "native Pi must consume the complete link");
		for (const mode of ["fullscreen", "regular"] as const) {
			const transform = (line: string) => transformPathMarkdown(line, mode);
			assert.equal(transform(input), raw + transform(tail));
			assert.deepEqual(firstInline(input, transform), original);
		}
		assert.deepEqual(spans(input), ["src/after.ts", "https://example.org/after"]);
	});
}

for (const [name, raw, type] of [
	["destination", "[manual](\n  https://example.org/docs/file.md\n)", "link"],
	["label and title", '[see src/first.ts\nthen src/second.ts](docs/a(b).md\n  "see src/title.ts")', "link"],
	["image", "![preview](\n  assets/pic.png\n)", "image"],
	["code", "`read\nsrc/example.ts\nnow`", "codespan"],
	["longer code delimiter", "``show `src/sample.ts`\nhttps://example.org/raw.txt``", "codespan"],
] as const) {
	test(`recognition: preserve Pi's multiline ${name} but rewrite adjacent prose`, () => {
		const before = "src/before.ts ";
		const after = " src/after.ts https://example.org/after";
		const original = firstInline(raw + after);
		assert.equal(original.type, type);
		assert.equal(original.raw, raw);
		for (const mode of ["fullscreen", "regular"] as const) {
			const transform = (text: string) => transformPathMarkdown(text, mode);
			assert.equal(transform(before + raw + after), transform(before) + raw + transform(after));
			assert.deepEqual(firstInline(raw + after, transform), original);
		}
	});
}

test("recognition: reference uses and definitions share Pi's document scope", () => {
	const href = "https://example.org/docs/guide.md";
	const definition = `[guide]:\n  ${href}\n  "see src/title.ts"`;
	for (const use of ["[manual][guide]", "[see\nsrc/label.ts][guide]", "[guide]"]) {
		const input = `${use} src/out.ts\n\n${definition}\n\nsrc/end.ts`;
		const original = firstInline(input);
		assert.equal(original.href, href);
		assert.equal(original.title, "see src/title.ts");
		assert.equal(transformPathMarkdown(input),
			`${use} ${transformPathMarkdown("src/out.ts")}\n\n${definition}\n\n${transformPathMarkdown("src/end.ts")}`);
		assert.deepEqual(firstInline(input, text => transformPathMarkdown(text)), original);
	}
});

test("recognition: later reference definitions keep their source but not precedence", () => {
	const first = "[manual]:\n  https://example.org/one";
	const second = "[MANUAL]:\n  https://example.org/two";
	const text = `[manual]\n\n${first}\n\n${second}\n\nsrc/out.ts`;
	assert.equal(firstInline(text).href, "https://example.org/one");
	assert.equal(transformPathMarkdown(text), text.replace("src/out.ts", transformPathMarkdown("src/out.ts")));
});

test("recognition: a multiline link does not join through display math or fences", () => {
	const path = "src/out.ts";
	const prose = `outside ${path}`;
	const linked = transformPathMarkdown(prose);
	const manual = "[manual](\n  docs/guide.md\n)";
	for (const fence of ["$$", "```", "~~~"]) {
		const block = `${fence}\n[unfinished](\n${path}\n${fence}`;
		assert.equal(transformPathMarkdown(`${manual}\n\n${block}\n${prose}\n)`), `${manual}\n\n${block}\n${linked}\n)`);
	}
});

test("recognition: container prefixes, tabs and CRLF survive a multiline span", () => {
	const raw = "> before\t[guide](\r\n>   docs/guide.md\r\n> )";
	const code = "- sample `literal\n  src/example.ts`";
	for (const block of [raw, code]) {
		assert.equal(transformPathMarkdown(`${block} src/out.ts`), `${block} ${transformPathMarkdown("src/out.ts")}`);
	}
});

test("recognition: pending delimiters and separate blocks leave ordinary paths available", () => {
	const tail = "src/out.ts";
	const linked = transformPathMarkdown(tail);
	assert.match(linked, /mpep-path:/);
	for (const prefix of ["[pending](\n", "[pending\n", "`unfinished\n", "[ref]:\n\n", "[x](\n".repeat(2000)]) {
		assert.equal(transformPathMarkdown(prefix + tail), prefix + linked);
	}
	assert.equal(transformPathMarkdown("`open\nsrc/out.ts\n\nclose`"), "`open\n" + linked + "\n\nclose`");
	assert.equal(transformPathMarkdown("`src/out.ts`"), linked);
});

test("recognition: a broken outer link cannot consume valid inner links or following prose", t => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	t.after(resetCapabilitiesCache);
	const inner = "[src/icon.ts](img/file.png)";
	for (const text of [
		"[lost [title]](docs/old(2.md",
		"[lost](docs/name.md bad-title)",
		"[lost](docs/name.md (name)",
		"[lost](<docs/file.md)",
	]) {
		const line = text + " 另见 src/out.ts";
		assert.notEqual(firstInline(line).type, "link");
		assert.ok(spans(line).includes("src/out.ts"));
	}
	const unfinished = "[see " + inner + "](bad( src/out.ts";
	assert.deepEqual(spans(unfinished), ["src/out.ts"]);
	assert.equal(transformPathMarkdown("`print(" + inner + ")`"), "`print(" + inner + ")`");
	for (const prose of [
		"[src/out.ts](bad destination)",
		"[outer [inner [src/out.ts]]](docs/file.md)",
		"[src/out.ts `unclosed](docs/file.md)",
	]) {
		assert.notEqual(firstInline(prose).type, "link", prose);
		assert.ok(spans(prose).includes("src/out.ts"), prose);
	}
});

test("recognition: retain a flat destination accepted by Pi even with a literal opening parenthesis", t => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	t.after(resetCapabilitiesCache);
	const raw = "[src/out.ts](docs/part(1.md)";
	const parsed = firstInline(raw);
	assert.equal(parsed.type, "link");
	assert.equal(parsed.raw, raw);
	assert.equal(parsed.href, "docs/part(1.md");
	assert.equal(transformPathMarkdown(raw), raw);
});

test("recognition: repeated unclosed destinations do not consume subsequent paths", () => {
	// Stress only the protection pass, not the host Markdown lexer.
	const pending = "[x](".repeat(12000);
	const tail = " 另见 src/out.ts 和 www.example.org/docs";
	assert.equal(transformPathMarkdown(pending + tail), pending + transformPathMarkdown(tail));
});

test("recognition: wide editor labels map to the exact source and preserve copy, cursor and submission", (t) => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	t.after(resetCapabilitiesCache);
	t.after(installEditorPathChips(pathTheme));
	const editor = new Editor(new TuiAltScreen(new MemoryTerminal()), editorTheme, { paddingX: 0 });
	const before = "查看：“";
	const after = "”，好";
	const line = before + spaced + after;
	const map = collapseLineVisual(line, undefined, "absolute-images");
	const label = "封面 图.png";
	assert.equal(map.visual, before + label + after);
	assert.equal(map.toLogical[before.length + label.length], before.length + spaced.length);
	assert.equal(map.toVisual[before.length + spaced.length], before.length + label.length);
	assert.equal(collapseLineVisual(line, before.length, "absolute-images").visual, line);

	editor.setText(line);
	const row = () => editor.render(100)[1]!;
	const rendered = row();
	assert.equal(stripTerminalSequences(rendered).trim(), map.visual);
	assert.equal(decodePathHref(getOsc8LinkAtColumn(rendered, visibleWidth(before))), spaced);
	assert.equal(getOsc8LinkAtColumn(rendered, visibleWidth(before + label)), undefined);
	assert.equal(expandPathLinks(rendered, stripTerminalSequences).trimEnd(), line);
	for (let i = 0; i <= after.length; i++) editor.handleInput("\x1b[D");
	assert.equal(editor.getCursor().col, before.length + spaced.length - 1);
	assert.equal(stripTerminalSequences(row()).trim(), line);
	assert.equal(editor.getText(), line);
	let submitted: string | undefined;
	editor.onSubmit = (text) => { submitted = text; };
	editor.handleInput("\r");
	assert.equal(submitted, line);
});
