import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BtwHost, card, f1, f2, screen, transport } from "./fixture.ts";

function fixture(t: TestContext) {
	const h = screen(t);
	const api = transport();
	const host = new BtwHost();
	const peers = h.peers();
	host.bind(h.ctx, api.services);
	t.after(() => host.dispose());

	// A real Pi capturing overlay with an inert input recorder. There is no
	// approval service, timer, command, callback or permission behind it.
	function modal() {
		const keys: string[] = [];
		const actions: string[] = [];
		const front = {
			focused: false,
			render: () => ["Synthetic review", "Mock action"],
			invalidate() {},
			handleInput(data: string) {
				keys.push(data);
				if (data === "\r") actions.push("enter");
			},
			handleMouse(event: { type: string; y: number }) {
				if (event.type === "click" && event.y === 1) actions.push("click");
				return { handled: true };
			},
		};
		const overlay = h.tui.showOverlay(front, { anchor: "center", width: "100%", margin: { left: 1, right: 1 } });
		assert.match(h.frame(), /Synthetic review/);
		return {
			keys, actions,
			check() {
				assert.equal(h.renderer.getFocusedComponent(), front);
				assert.deepEqual(actions, []);
				assert.deepEqual(h.answers, []);
				assert.equal(h.editor.getText(), "main-draft");
			},
			close: () => overlay.hide(),
		};
	}
	return { ...h, ...peers, ...api, host, modal };
}

test("BTW host: participating buttons and panels leave an unrelated modal focused", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input("q", "\r", "d");
	const active = h.renderer.getFocusedComponent();
	const modal = h.modal();
	h.add(card("new"));
	h.calls[0].request.onDelta("still answering");
	for (const label of ["ask", "list", "btw"] as const) {
		h.button(label);
		modal.check();
	}
	h.click("[ Send ]");
	h.click("× ╮");
	h.input(f1, f2, "k");
	h.list.toggle();
	await h.host.toggle();
	modal.check();
	assert.deepEqual(modal.keys, [f1, f2, "k"]);
	assert.equal(h.host.state.draft, "d");
	assert.equal(h.host.state.open, true);
	assert.equal(h.calls.length, 1);
	assert.equal(h.captures(), 1);
	h.click("Mock action");
	assert.deepEqual(modal.actions, ["click"], "the top overlay's own button remains usable");
	modal.close();
	assert.equal(h.renderer.getFocusedComponent(), active);
	assert.match(h.frame(), /still answering/);
	h.input("!");
	assert.equal(h.host.state.draft, "d!");
	h.button("btw");
	assert.doesNotMatch(h.frame(), /Question new/);
	assert.match(h.frame(), /ask 1/);
	assert.ok(h.editor.focused);
	assert.deepEqual(h.answers, []);
});

test("BTW host: the editor receives its own mouse input with a foreign overlay", t => {
	const h = fixture(t);
	const modal = h.modal();
	h.click("main-draft");
	assert.equal(h.renderer.getFocusedComponent(), h.editor);
	h.input(f1);
	assert.equal(h.captures(), 0);
	assert.deepEqual(modal.actions, []);
	modal.close();
});

test("BTW host: approval during refresh blocks both confirmation paths and stale clicks", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input("q", "\r", "d");
	h.click("[ Refresh ]");
	assert.match(await h.settle(), /Refresh context/);
	const release = h.press("[ Refresh ]");
	const modal = h.modal();
	h.input("\t");
	modal.check();
	modal.close();
	h.frame();
	release();
	assert.match(await h.settle(), /Refresh context/);
	assert.equal(h.calls[0].request.signal.aborted, false);
	assert.equal(h.host.state.draft, "d");
	assert.deepEqual(h.released, []);
	h.input("\x1b");
	await h.settle();
	assert.deepEqual(h.released, [2]);
});

test("BTW host: uncovered Ask choices and confirm cannot take focus or finish across a modal", async t => {
	const h = fixture(t);
	h.add({ ...card("options"), options: ["North", "South"] });
	await h.settle();
	h.click("B. South");
	const release = h.press("[ Confirm ]");
	const first = h.modal();
	first.check();
	first.close();
	h.frame();
	release();
	assert.deepEqual(h.answers, []);
	const next = h.modal();
	h.click("A. North");
	h.click("[ Confirm ]");
	h.button("btw");
	h.input(f2);
	next.check();
	next.close();
	assert.match(h.frame(), /● B\. South/);
	h.input("\r");
	assert.deepEqual(h.answers, [["options", "South"]]);
});

test("BTW host: a stale editor press cannot open a panel through a review, including after dismissal", async t => {
	const h = fixture(t);
	const release = h.press("btw");
	const modal = h.modal();
	modal.close();
	h.frame();
	release();
	assert.equal(h.captures(), 0);
	h.button("list");
	assert.match(h.frame(), /Checklist/);
	const second = h.modal();
	h.click("Step-02");
	h.button("ask");
	second.check();
	second.close();
	assert.doesNotMatch(h.frame(), /Details-2/);
});

test("BTW host: dismissing a fake modal by key cannot also send the focused BTW draft", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input(..."unsent");
	const previous = h.renderer.getFocusedComponent();
	const received: string[] = [];
	const overlay = h.tui.showOverlay({
		render: () => ["Fake modal"],
		invalidate() {},
		handleInput(data) {
			received.push(data);
			overlay.hide();
		},
	});
	assert.match(h.frame(), /Fake modal/);
	h.input("\r");
	assert.deepEqual(received, ["\r"]);
	assert.equal(h.renderer.getFocusedComponent(), previous);
	assert.equal(h.host.state.draft, "unsent");
	assert.equal(h.calls.length, 0);
	h.input("!");
	assert.equal(h.host.state.draft, "unsent!");
});

test("BTW host: retiring a covered panel never brings back a hidden target or steals modal input", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input("q", "\r");
	h.add(card("waiting"));
	const modal = h.modal();
	h.host.reset();
	h.calls[0].request.onDelta("obsolete");
	h.calls[0].reply.resolve({ kind: "done", text: "obsolete" });
	assert.doesNotMatch(await h.settle(), /Question waiting|obsolete|\[ Send \]/);
	modal.check();
	modal.close();
	assert.equal(h.renderer.getFocusedComponent(), h.editor);
	h.frame();
	assert.doesNotMatch(await h.settle(), /Question waiting/);
	h.button("ask");
	assert.match(h.frame(), /Question waiting/);
	assert.ok(h.editor.focused);
	assert.deepEqual(h.answers, []);
});
