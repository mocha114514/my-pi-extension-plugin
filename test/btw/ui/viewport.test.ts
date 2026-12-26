import assert from "node:assert/strict";
import test from "node:test";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { BtwViewport } from "../../../mpep/btw/ui/viewport.ts";
import { fixture } from "./fixture.ts";

const document = Array.from({ length: 70 }, (_, i) => `row-${String(i).padStart(2, "0")}`).join("  \n");

test("BTW3: wheel, paging, top and bottom move only the panel; reading above a live tail stays anchored", async t => {
	const h = await fixture(t);
	const top = h.tui.viewportTop;
	h.input("q", "\r", "d");
	const { request } = h.calls[0];
	request.onDelta(document);
	const { x, y } = h.point("row-69");
	h.input(`\x1b[<64;${x + 1};${y + 1}M`);
	assert.doesNotMatch(await h.settle(), /row-69/);
	h.input("\x1b[5~");
	const visible = () => h.lines().join("\n").match(/row-\d+/g);
	const history = visible();
	assert.ok(history?.length && !history.includes("row-69"));
	request.onDelta("  \nlast row");
	assert.deepEqual(visible(), history);
	h.input("\x1b[1;5H");
	assert.match(await h.settle(), /row-00/);
	h.input("\x1b[6~");
	assert.doesNotMatch(await h.settle(), /row-00/);
	h.input("\x1b[1;5F");
	assert.match(await h.settle(), /last row/);
	request.onDelta("  \nfollowing");
	assert.match(await h.settle(), /following/);
	assert.equal(h.tui.viewportTop, top);
	assert.equal(h.panel.state.draft, "d");
});

test("BTW3: reverse multiline drag copies only visible side text, including wide and combining characters", async t => {
	const h = await fixture(t);
	h.input("q", "\r");
	const { request } = h.calls[0];
	request.onDelta("first **中文**  \nsecond e\u0301🙂 end  \ntrailing");
	const a = h.point("中文");
	const b = h.point("🙂");
	h.terminal.drag(b.x + 1, b.y, a.x + 1, a.y);
	await h.settle();
	assert.equal(h.tui.hasActiveSelection(), false);
	assert.deepEqual(h.copies, []);
	request.onDelta(" delta");
	h.input("\x03");
	await h.settle();
	assert.deepEqual(h.copies, ["中文\nsecond e\u0301🙂"]);
	h.click("copy");
	assert.equal(h.copies[1], h.copies[0]);
	assert.ok(!request.signal.aborted);
	assert.equal(h.tui.getFocusedComponent(), h.panel);
});

test("BTW3: a local copy sink receives the drag once, errors never leak, and links cannot trigger host actions", async t => {
	const copied: string[] = [];
	const h = await fixture(t, {
		copyOnSelect: true,
		copy: async text => {
			copied.push(text);
			throw new Error("clipboard-private");
		},
	});
	h.input("q", "\r");
	h.calls[0].request.onDelta("[link-label](https://example.invalid/a)  \n/synthetic");
	const link = h.point("link-label");
	h.terminal.click(link.x, link.y);
	h.input(`\x1b[<2;${link.x + 1};${link.y + 1}M`, `\x1b[<2;${link.x + 1};${link.y + 1}m`);
	h.terminal.drag(link.x, link.y, link.x + 9);
	const failed = await h.settle();
	assert.deepEqual(copied, ["link-label"]);
	assert.match(failed, /copyFailed/);
	assert.doesNotMatch(failed, /clipboard-private/);
	assert.deepEqual(h.notices, []);
	assert.equal(h.calls.length, 1);
	assert.equal(h.tui.getFocusedComponent(), h.panel);
});

test("BTW3: copy feedback expires locally and late completions cannot cross operations or visits", async t => {
	const pending: PromiseWithResolvers<boolean>[] = [];
	const h = await fixture(t, {
		copy() {
			const sink = Promise.withResolvers<boolean>();
			pending.push(sink);
			return sink.promise;
		},
	});
	h.input("q", "\r");
	h.calls[0].request.onDelta("visible answer");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	h.click("copy");
	h.click("copy");
	pending[1].resolve(true);
	assert.match(await h.settle(), /copied/);
	pending[0].resolve(false);
	assert.match(await h.settle(), /copied/);
	t.mock.timers.tick(3000);
	assert.doesNotMatch(await h.settle(), /copied|copyFailed/);

	h.click("copy");
	h.availability(false);
	h.click("refresh");
	assert.match(await h.settle(), /refreshFailed/);
	pending[2].resolve(true);
	const failed = await h.settle();
	assert.match(failed, /refreshFailed/);
	assert.doesNotMatch(failed, /copied/);

	h.click("copy");
	h.click("close");
	await h.panel.toggle();
	pending[3].resolve(false);
	const reopened = await h.settle();
	assert.match(reopened, /visible answer/);
	assert.doesNotMatch(reopened, /refreshFailed|copied|copyFailed/);
	assert.deepEqual(h.notices, []);
});

for (const copyOnSelect of [false, true]) {
	test(`BTW3: closing a streamed Markdown link cancels a press on its vanished URL (auto-copy=${copyOnSelect})`, async t => {
		const capabilities = getCapabilities();
		setCapabilities({ ...capabilities, hyperlinks: true });
		t.after(() => setCapabilities(capabilities));

		const h = await fixture(t, { copyOnSelect });
		h.input("q", "\r");
		const { request } = h.calls[0];
		request.onDelta("[label](https://example.invalid/" + "a".repeat(280) + "tail");
		const press = h.point("tail");
		assert.ok(press.y > h.point("label").y);
		h.input(`\x1b[<0;${press.x + 1};${press.y + 1}M`);

		// Let Pi reflow the URL into a single link label before the first drag.
		request.onDelta(")");
		const label = h.point("label");
		assert.doesNotMatch(h.lines().join("\n"), /example\.invalid|tail/);
		h.input(`\x1b[<32;${label.x + 1};${label.y + 1}M`);
		h.lines();
		h.input(`\x1b[<0;${label.x + 1};${label.y + 1}m`);
		await h.settle();
		assert.deepEqual(h.copies, []);

		// A fresh gesture still selects the label, never the hidden destination.
		h.terminal.drag(label.x, label.y, label.x + 4);
		if (!copyOnSelect) h.input("\x03");
		await h.settle();
		assert.deepEqual(h.copies, ["label"]);
	});
}

test("BTW3: a press survives a stable append but not replacement of either selected row", () => {
	const view = new BtwViewport();
	view.render(["first", "second"], 20, 4);
	view.start(0, 0);
	view.render(["first", "second", "third"], 20, 4);
	view.drag(5, 1);
	assert.equal(view.selection(), "first\nsecond");

	view.render(["first", "replacement", "third"], 20, 4);
	assert.equal(view.selection(), "");
	view.start(0, 0);
	view.render(["changed", "replacement", "third"], 20, 4);
	view.drag(2, 1);
	assert.equal(view.selection(), "");
});

test("BTW3: reset between press and release cannot activate a new panel's send button", async t => {
	const h = await fixture(t);
	h.input("a");
	const { x, y } = h.point("[ send ]");
	h.input(`\x1b[<0;${x + 2};${y + 1}M`);
	h.panel.reset();
	await h.panel.toggle();
	h.input("b");
	h.lines();
	h.input(`\x1b[<0;${x + 2};${y + 1}m`);
	assert.equal(h.calls.length, 0);
	assert.equal(h.panel.state.draft, "b");
	assert.equal(h.tui.getFocusedComponent(), h.panel);
});
