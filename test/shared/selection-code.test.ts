import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Markdown, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { applyCodeBlockPatch } from "../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts";
import { parseSelectionMarkers } from "../../mpep/shared/selection/markers.ts";
import { planSelection, planSelectionHighlight, type ColumnFn } from "../../mpep/shared/selection/plan.ts";

const plain = (text: string) => text;
const columns: ColumnFn = Reflect.get(TuiAltScreen.prototype, "getSelectionColumns");
const head = "0123456789abcdef";

function codeFrame(t: TestContext, source: string) {
	t.after(applyCodeBlockPatch());
	const markdown = new Markdown("```\n" + source + "\n```", 0, 0, {
		heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
		quote: plain, quoteBorder: plain, hr: plain, listBullet: plain, bold: plain, italic: plain,
		underline: plain, strikethrough: plain,
		highlightCode: text => text.split("\n").map(line => `\x1b[36m${line}\x1b[0m`),
	});
	const lines = markdown.render(20); // Sixteen cells of code, two cells of chrome on each side.
	const body = lines.flatMap((line, row) => parseSelectionMarkers(line).frame?.role === "body" ? [row] : []);
	assert.ok(body.length >= 2);
	const first = body[0];
	const last = body.at(-1)!;
	assert.ok((parseSelectionMarkers(lines[last]).frame?.part ?? 0) > 0, "expected a soft-wrapped tail");

	function select(endCol: number, startCol = 2) {
		const selection = { start: { row: first, col: startCol }, end: { row: last, col: endCol } };
		const plan = planSelection(lines, selection, columns);
		assert.ok(plan);
		const highlight = planSelectionHighlight(lines, selection, columns);
		assert.deepEqual(highlight, plan.highlight);
		assert.deepEqual(highlight?.get(first), { kind: "span", start: startCol, end: 18 });
		const end = columns(lines[last], last, selection).end;
		assert.deepEqual(highlight?.get(last), { kind: "span", start: 2, end });
		return plan.lines;
	}
	return select;
}

test("code: the last character completes a wrapped line without selecting frame padding", (t) => {
	const select = codeFrame(t, head + "Z");
	assert.deepEqual(select(2), [head + "Z"]);
	assert.deepEqual(select(17), [head + "Z"]);
});

test("code: indentation, soft-break spaces and real trailing spaces survive a complete selection", (t) => {
	const source = "  abcdefghijklm   Z  ";
	const select = codeFrame(t, source);
	assert.deepEqual(select(4), [source]);
	assert.deepEqual(select(17), [source]);
});

test("code: a partial selection neither adds nor drops selected trailing spaces", (t) => {
	const select = codeFrame(t, head + "Z  ");
	assert.deepEqual(select(2), [head, "Z"]);
	assert.deepEqual(select(3), [head, "Z "]);
});

test("code: a missing prefix or suffix keeps the selected slices instead of restoring the source", (t) => {
	const select = codeFrame(t, head + "XYZ");
	assert.deepEqual(select(3), [head, "XY"]);
	assert.deepEqual(select(4, 3), [head.slice(1), "XYZ"]);
});

test("code: a wide final grapheme completes only its source line and preserves hard breaks", (t) => {
	const tail = "界👩‍💻";
	const source = ["  head  ", "", head + tail];
	const select = codeFrame(t, source.join("\n"));
	const lastCell = 2 + visibleWidth(tail) - 1;
	assert.deepEqual(select(lastCell), source);
	assert.deepEqual(select(lastCell - 1), source);
});
