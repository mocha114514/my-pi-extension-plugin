import assert from "node:assert/strict";
import test from "node:test";

const plain = (value: string) => value;
const theme = {
	heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
	quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: plain, italic: plain,
	underline: plain, strikethrough: plain,
};

test("plain one-cell columns stay aligned while copying the original wide graphemes", async (t) => {
	const { Markdown, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { applyTablePatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	const { parseSelectionMarkers } = await import("../../mpep/shared/selection/markers.ts");
	const { planSelection } = await import("../../mpep/shared/selection/plan.ts");

	t.after(applyTablePatch());
	const table = new Markdown("|A|B|C|\n|---|---|---|\n|中|🙂|x|", 0, 0, theme);
	const narrow = table.render(11);
	assert.ok(narrow.every((line) => visibleWidth(line) <= 11));
	const row = narrow.findIndex((line) => parseSelectionMarkers(line).table?.logicalRow === 1);
	assert.ok(row >= 0);
	assert.equal(stripTerminalSequences(narrow[row]!).trimEnd(), " …  …  x");
	const selection = { start: { row, col: 1 }, end: { row, col: 7 } };
	const plan = planSelection(narrow, selection, () => ({ start: 1, end: 8 }));
	assert.deepEqual(plan?.lines, ["中\t🙂\tx"]);
	assert.match(stripTerminalSequences(table.render(32).join("")), /中 +🙂 +x/);
});

test("a breakable ASCII column yields a cell to a wide grapheme at the exact fit boundary", async (t) => {
	const { Markdown, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { applyTablePatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	const { parseSelectionMarkers } = await import("../../mpep/shared/selection/markers.ts");
	t.after(applyTablePatch());
	const table = new Markdown("|A|B|\n|---|---|\n|ab|中|", 0, 0, theme);
	for (const [width, firstLine] of [[8, " a  …"], [9, " a  中"], [10, " ab  中"]] as const) {
		const lines = table.render(width);
		const cells = parseSelectionMarkers(lines[0]).table!.cells;
		const body = lines.filter(line => parseSelectionMarkers(line).table?.logicalRow === 1);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		assert.equal(cells[1].end - cells[1].start, width === 8 ? 1 : 2);
		assert.equal(body.length, width === 10 ? 1 : 2);
		assert.equal(stripTerminalSequences(body[0]).trimEnd(), firstLine);
	}
});

test("wide headers and styled emoji survive compression while narrower layouts still degrade", async (t) => {
	const { Markdown, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { applyTablePatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	const { parseSelectionMarkers } = await import("../../mpep/shared/selection/markers.ts");
	const source = "|A|名|C|\n|---|---|---|\n|abcdefghijk|x|**👩‍💻**|\n|q|y|r|";
	const styled = { ...theme, bold: (value: string) => `\x1b[1m${value}\x1b[22m` };
	const native = new Markdown(source, 0, 0, styled).render(10);
	t.after(applyTablePatch());
	const table = new Markdown(source, 0, 0, styled);
	assert.deepEqual(table.render(10), native);
	for (const width of [11, 12]) {
		assert.match(stripTerminalSequences(table.render(width).join("")), /…/);
	}
	for (const width of [13, 14, 18, 32, 13]) {
		const lines = table.render(width);
		const text = lines.map(stripTerminalSequences).join("\n");
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		assert.match(text, /名/);
		assert.match(text, /👩‍💻/);
		assert.doesNotMatch(text, /…/);
		const cells = parseSelectionMarkers(lines[0]).table!.cells;
		assert.ok(cells[1].start - cells[0].end === 2 && cells[2].start - cells[1].end === 2);
		assert.equal(lines.filter(line => parseSelectionMarkers(line).table?.logicalRow === -1).length, 4);
	}
});
