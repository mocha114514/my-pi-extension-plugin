import assert from "node:assert/strict";
import test from "node:test";

const plain = (value: string) => value;

test("plain one-cell columns stay aligned while copying the original wide graphemes", async (t) => {
	const { Markdown, stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { applyTablePatch } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	const { parseSelectionMarkers } = await import("../../mpep/shared/selection/markers.ts");
	const { planSelection } = await import("../../mpep/shared/selection/plan.ts");

	t.after(applyTablePatch());
	const table = new Markdown("|A|B|C|\n|---|---|---|\n|中|🙂|x|", 0, 0, {
		heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
		quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: plain, italic: plain,
		underline: plain, strikethrough: plain,
	});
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
