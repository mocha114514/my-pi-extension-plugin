import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { transcriptFixture } from "./transcript-fixture.ts";

const { createEditorBorder } = await import("../../mpep/shared/editor/border.ts");

test("embedded status yields to the scroll hint without moving or retaining invisible click targets", t => {
	const { tui } = transcriptFixture(true);
	const clicks: string[] = [];
	const idle = createEditorBorder(tui, { position: "idle-left", label: () => "cooking" });
	const labels = ["ask", "list"].map(label => createEditorBorder(tui, {
		position: "right",
		label: () => label,
		onClick: () => clicks.push(label),
	}));
	t.after(() => {
		for (const border of [idle, ...labels]) border.dispose();
		tui.stop({ preserveScreen: true });
	});
	for (const border of [idle, ...labels]) assert.ok(border.sync());
	const editor = idle.getEditor();
	assert.ok(editor);
	// A 14-row terminal shows five input lines. Both labels leave just 13 cells.
	editor.setText("1\n2\n3\n4\n5\n6");
	const top = (width: number) => stripTerminalSequences(editor.render(width)[0]!);
	const click = (x: number) => editor.handleMouse({
		type: "click", button: "left", x, y: 0, screenX: x, screenY: 0,
		width: 28, height: 7, shift: false, alt: false, ctrl: false,
	});
	const narrow = top(28);
	assert.equal(visibleWidth(narrow), 28);
	assert.match(narrow, /↑ 1 more.* ask ── list ──$/);
	click(narrow.indexOf("ask"));
	click(narrow.indexOf("ask") + 3);
	click(narrow.indexOf("list") + 3);
	assert.deepEqual(clicks, ["ask", "list"]);
	assert.match(top(72), /cooking.*↑ 1 more.* ask ── list ──$/);

	const working = { renderInBorder: () => "working", renderSpinnerInBorder: () => "*" };
	Reflect.set(editor, "workingStatusIndicator", working);
	assert.match(top(28), /↑ 1 more/);
	click(narrow.indexOf("ask"));
	assert.deepEqual(clicks, ["ask", "list"], "the old ask hit box was removed");
	assert.match(top(18), /↑ 1 more/);
	assert.match(top(72), /working.*↑ 1 more/);
});
