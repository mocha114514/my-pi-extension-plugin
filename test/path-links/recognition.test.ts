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

test("recognition: retain each location spelling and strip it only from the open target", (t) => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	t.after(resetCapabilitiesCache);
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	// No filesystem resolver: production must provide its own private transport.
	const theme = {
		heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain,
		codeBlockBorder: plain, quote: plain, quoteBorder: plain, hr: plain, listBullet: plain,
		bold: plain, italic: plain, strikethrough: plain, underline: plain,
	};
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
