import assert from "node:assert/strict";
import test from "node:test";

test("bubble: reuse frame, not child rendering; invalidate on content, theme, geometry and unload", async () => {
	const { stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
	const { markWrapLines, SELECTION_MARKER_PREFIX } = await import("../../mpep/shared/selection/markers.ts");
	const { UserBubbleBox } = await import("../../mpep/user-bubble/bubble-component.ts");

	let active = true;
	let color = 31;
	let borders = 0;
	let paints = 0;
	let child = markWrapLines(["中文"], "中文");
	const box = new UserBubbleBox(1, (text) => {
		borders++;
		return "\x1b[" + color + "m" + text + "\x1b[39m";
	}, () => active, () => color);
	box.addChild({ render() { paints++; return child; }, invalidate() {} });
	const first = box.render(24);
	assert.equal(borders, 4);
	for (let frame = 0; frame < 10; frame++) assert.equal(box.render(24), first);
	assert.equal(paints, 11);
	assert.equal(borders, 4, "ten unchanged paints must perform no additional border formatting");
	child = markWrapLines(["updated"], "updated");
	assert.match(stripTerminalSequences(box.render(24).join("")), /updated/);
	assert.equal(borders, 8);
	color = 32;
	assert.match(box.render(24)[0]!, /\x1b\[32m/);
	assert.equal(borders, 12);
	box.invalidate();
	box.render(24);
	assert.equal(borders, 16);
	box.setOutputPad(2);
	assert.ok(stripTerminalSequences(box.render(24)[0]!).startsWith("  ╭"));
	assert.ok(box.render(16).every((line) => visibleWidth(line) === 16));
	assert.ok(box.render(16).join("").includes(SELECTION_MARKER_PREFIX));
	active = false;
	assert.ok(!box.render(16).join("").includes(SELECTION_MARKER_PREFIX));
	assert.ok(child[0]!.includes(SELECTION_MARKER_PREFIX));
	box.clear();
	assert.deepEqual(box.render(16), []);
});
