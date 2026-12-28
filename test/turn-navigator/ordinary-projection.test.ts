import assert from "node:assert/strict";
import test from "node:test";
import type { ReadingContent } from "../../mpep/turn-navigator/reading-content.ts" with { "resolution-mode": "import" };
import { setup } from "../turn-fold/reading-fixture.ts";

const F8 = "\x1b[19~";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const ENTER = "\r";

test("F8 regular: revoke a private thought while the native process stays folded", async t => {
	const f = await setup(t, "regular", true);
	f.chat.addChild(new f.pi.UserMessageComponent("question"));
	const { message, process } = f.work();
	f.paint();
	f.send(F8, ENTER);
	f.paint();
	for (let step = 0; step < 3; step++) {
		f.send(RIGHT, ENTER); // Process, group, thought.
		f.paint();
	}
	const panel = f.renderer.getFocusedComponent()!;
	const content = () => Reflect.get(panel, "content") as ReadingContent;
	const documentPaint = Reflect.get(f.document, "childLines");
	const previous = content();
	assert.match(f.paint(), /filtered-thought/);
	assert.equal(content(), previous, "unchanged frames keep the cached private projection");

	const thought = message.content[0];
	assert.equal(thought.type, "thinking");
	thought.redacted = true;
	assert.equal(previous.current(), false, "the provider revoked the old display before repaint");
	assert.doesNotMatch(f.paint(), /filtered-thought|private-source/);
	assert.equal(Reflect.get(f.document, "childLines"), documentPaint);
	assert.equal(f.renderer.getFocusedComponent(), panel);
	assert.equal(process.expanded, false);
	f.send(RIGHT, ENTER);
	assert.doesNotMatch(f.paint(), /visible\.txt/);
	f.send(ENTER);
	assert.match(f.paint(), /visible\.txt/, "the refreshed process can still be toggled");
});

test("F8 regular: tool replacement retires a pending link before Enter and after repaint", async t => {
	const f = await setup(t, "regular", true);
	const { Text } = await import("@earendil-works/pi-tui");
	const { installPathReading } = await import("../../mpep/path-links/reading.ts");
	const url = "https://example.invalid/tool";
	let display = `\x1b]8;;${url}\x07authorized-label\x1b]8;;\x07`;
	const opens: string[] = [];
	f.chat.addChild(new f.pi.UserMessageComponent("question"));
	const { tool } = f.work(false, {
		renderCall: () => new Text("display-call", 0, 0),
		renderResult: () => new Text(display, 0, 0),
	});
	f.paint();
	f.send(F8, ENTER);
	f.paint();
	for (let step = 0; step < 4; step++) {
		f.send(RIGHT, ENTER); // Process, group, thought, tool.
		f.paint();
	}
	t.after(installPathReading(f.tui, { cwd: () => ".", open: async value => { opens.push(value); } }));
	assert.match(f.paint(), /authorized-label/);
	f.send(RIGHT, ENTER);
	assert.ok(f.paint().includes(url));
	const native = Reflect.get(f.document, "childLines");
	const panel = f.renderer.getFocusedComponent();
	const replace = () => tool.updateResult({ content: [{ type: "text", text: "raw-result" }], isError: false });

	// Neither a temporary focus change nor a new result with the same URL
	// is permission to transfer confirmation to the replacement occurrence.
	const modal = f.tui.showOverlay(new Text("dialog", 0, 0));
	replace();
	modal.hide();
	assert.equal(f.renderer.getFocusedComponent(), panel);
	f.send(ENTER);
	assert.deepEqual(opens, []);
	assert.ok(!f.paint().includes(url));
	f.send(ENTER);
	assert.deepEqual(opens, []);

	f.send(LEFT, ENTER);
	assert.ok(f.paint().includes(url));
	display = "replacement-output";
	replace();
	f.send(ENTER);
	assert.deepEqual(opens, []);
	const refreshed = f.paint();
	assert.match(refreshed, /replacement-output/);
	assert.doesNotMatch(refreshed, /authorized-label|example\.invalid|raw-result/);
	assert.equal(Reflect.get(f.document, "childLines"), native);
	assert.equal(f.renderer.getFocusedComponent(), panel);
});
