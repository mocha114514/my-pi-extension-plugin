import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

// Keep Pi isolated without creating a directory. Use its real diff and syntax highlighter.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `mpep-code-preview-${randomUUID()}`);
const { highlightCode, initTheme } = await import("@earendil-works/pi-coding-agent");
const { createFullFileDiff } = await import("../../../mpep/shared/git/file-diff.ts");
const { GitCodePreviewPanel } = await import("../../../mpep/statusline/git/code-preview.ts");
initTheme("dark");

function preview(t: TestContext, before: string, after: string, height = 10) {
	const highlight = t.mock.fn(highlightCode);
	const paint = (_color: string, text: string) => text;
	let theme = { fg: paint, bg: paint, getBgAnsi: () => "" };
	const panel = new GitCodePreviewPanel({
		path: "src/total.ts",
		source: { kind: "workspace" },
		theme: () => theme,
		maxHeight: () => height,
		requestRender() {},
		onClose() {},
		highlight,
	});
	panel.setData(createFullFileDiff(before, after));
	return {
		panel,
		render: () => panel.render(80).map(line => stripTerminalSequences(line)),
		calls: () => highlight.mock.calls.map(call => call.arguments),
		changeTheme() {
			initTheme("light");
			t.after(() => initTheme("dark"));
			theme = { ...theme };
		},
	};
}

const before = "export function total(n: number) {\n    return n;\n}";

test("inserting a block into existing source highlights only the complete new version", t => {
	const after = [
		"export function total(n: number) {",
		"    /* Keep totals",
		"       nonnegative. */",
		"    if (n < 0) return 0;",
		"    return n;",
		"}",
	].join("\n");
	const view = preview(t, before, after);
	const lines = view.render();
	assert.ok(lines.some(line => line.includes("+     if (n < 0) return 0;")));
	assert.ok(lines.some(line => line.includes("    return n;")));
	assert.deepEqual(view.calls(), [[after, "typescript"]]);
});

test("removing every line highlights only the complete old version", t => {
	const view = preview(t, before, "");
	assert.ok(view.render().some(line => line.includes("-     return n;")));
	assert.deepEqual(view.calls(), [[before, "typescript"]]);
});

test("a deletion with surviving context still needs the new version", t => {
	const after = before.replace("    return n;\n", "");
	const view = preview(t, before, after);
	view.render();
	assert.deepEqual(view.calls(), [[before, "typescript"], [after, "typescript"]]);
});

test("a replacement highlights both full versions once per theme even in a one-row viewport", t => {
	const after = before.replace("return n;", "return n * 2;");
	const view = preview(t, before, after, 3);
	const pair = [[before, "typescript"], [after, "typescript"]];
	assert.match(view.render()[1], /-     return n;/);
	assert.deepEqual(view.calls(), pair);

	view.panel.handleInput("\x1b[B");
	assert.match(view.render()[1], /\+     return n \* 2;/);
	assert.deepEqual(view.calls(), pair);

	view.changeTheme();
	assert.match(view.render()[1], /\+     return n \* 2;/);
	assert.deepEqual(view.calls(), [...pair, ...pair]);
});
