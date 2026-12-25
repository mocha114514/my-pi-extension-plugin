import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, MarkdownTransformer } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const plain = (value: string) => value;

async function renderer(t: TestContext) {
	const { Markdown, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { setupMarkdownEnhancements } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	const { parseSelectionMarkers } = await import("../../mpep/shared/selection/markers.ts");
	const { planSelection } = await import("../../mpep/shared/selection/plan.ts");

	let transform: MarkdownTransformer;
	t.after(setupMarkdownEnhancements({
		registerMarkdownTransformer(fn) { transform = fn; },
	} as ExtensionAPI));
	let transformed = "";
	let streaming = false;
	const markdown = new Markdown("", 0, 0, {
		heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
		quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: plain, italic: plain,
		underline: plain, strikethrough: plain,
	}, undefined, {
		transform(text, availableWidth) {
			transformed = transform(text, { messageType: "assistant", isStreaming: streaming, availableWidth });
			return transformed;
		},
	});

	return (source: string, isStreaming = false, width = 60) => {
		streaming = isStreaming;
		markdown.setText(source);
		const lines = markdown.render(width);
		const text = lines.map(line => stripTerminalSequences(line).trimEnd()).join("\n");
		// Select the rendered frame including its borders, without using a clipboard.
		const start = lines.findIndex(line => parseSelectionMarkers(line).frame?.role === "top");
		const end = lines.findIndex(line => parseSelectionMarkers(line).frame?.role === "bottom");
		const copied = start < 0 ? undefined : planSelection(lines, {
			start: { row: start, col: 0 }, end: { row: end, col: width - 1 },
		}, line => ({ start: 0, end: visibleWidth(line) }))?.lines;
		return { transformed, text, copied };
	};
}

test("tab-indented fences protect code and copy without disabling adjacent prose enhancements", async (t) => {
	const render = await renderer(t);
	const code = ["const f = x => x != 0;", "// a -> b <= c"];
	const block = ["\t```js", ...code, "\t```"].join("\r\n");
	const result = render(`a -> b\r\n\r\n${block}\r\n\r\nc != d`, false, 23);
	assert.deepEqual(result.copied, code);
	assert.equal(result.transformed, `a → b\r\n\r\n${block}\r\n\r\nc ≠ d`);
	assert.match(result.text, /a → b/);
	assert.match(result.text, /c ≠ d/);
});

test("streaming protects an open tilde fence until Pi recognizes its tab-indented closer", async (t) => {
	const render = await renderer(t);
	const open = "\t~~~~\nvalue >= limit\n~~~\nx => y";
	const partial = render(open, true);
	assert.equal(partial.transformed, open);
	assert.deepEqual(partial.copied, ["value >= limit", "~~~", "x => y"]);
	const closed = open + "\n\t~~~~\n\n";
	const done = render(closed + "x => y");
	assert.equal(done.transformed, closed + "x ⇒ y");
	assert.deepEqual(done.copied, partial.copied);
});

test("a tab on a closing fence does not hide following prose or expand tabs in transformer output", async (t) => {
	const render = await renderer(t);
	const block = "```\nleft\t-> right\n\t```\n";
	const result = render(block + "left -> right");
	assert.equal(result.transformed, block + "left → right");
	// Pi expands tabs after the transformer runs, including in the code token.
	assert.deepEqual(result.copied, ["left   -> right"]);
});

test("inline math keeps an unresolved reference and its operands as source", async (t) => {
	const render = await renderer(t);
	const formula = String.raw`$x + \ref{eq:count}$`;
	const result = render(`see ${formula} -> next`);
	assert.equal(result.text.trim(), `see ${formula} → next`);
});

test("display math retains a reference through streaming, closing and reflow", async (t) => {
	const render = await renderer(t);
	const open = String.raw`\[
y = \ref{eq:a} + 1`;
	assert.equal(render(open, true).text.trim(), open);
	const closed = open + "\n\\]";
	for (const width of [60, 20]) {
		const result = render(closed, false, width);
		assert.equal(result.text.trim(), closed);
		assert.equal(result.copied, undefined);
	}
});

test("a label alone does not prevent normal formula rendering", async (t) => {
	const render = await renderer(t);
	const result = render(String.raw`$$x+1\label{eq:a}$$`);
	assert.match(result.text, /∑ math/);
	assert.ok(result.copied?.join("").includes("x"));
	assert.doesNotMatch(result.text, /label|eq:a/);
});
