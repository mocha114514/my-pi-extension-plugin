import assert from "node:assert/strict";
import test from "node:test";
import { getShortcutHintMode, setShortcutHintMode } from "../../../mpep/shared/interaction/hints.ts";
import { BtwHost, card, f1, f2, screen, transport } from "./fixture.ts";

const esc = "\x1b";
const backTab = "\x1b[Z";

for (const mode of ["regular", "fullscreen"] as const) {
	test(`BTW keyboard: ${mode} thinking changes apply to the next question only`, async t => {
		const h = screen(t, undefined, "en", mode);
		const host = new BtwHost();
		let main: "high" | "minimal" = "high";
		const api = transport(() => ({ level: main, levels: ["minimal", "high", "xhigh"] }));
		t.after(() => host.dispose());
		host.bind(h.ctx, api.services);
		h.input(f1);
		assert.match(await h.settle(), /\[ high \]─\[ Refresh \]/);
		h.input("a", "\r", "\t", "\r");
		assert.match(h.frame(), /\[ xhigh \]/);
		assert.equal(api.calls[0].request.thinkingLevel, "high");
		assert.equal(api.calls[0].request.signal.aborted, false);
		api.calls[0].reply.resolve({ kind: "done", text: "first answer" });
		await h.settle();

		h.input(f1);
		main = "minimal";
		h.input(f1);
		assert.match(await h.settle(), /\[ xhigh \]/);
		h.input("b", "\r");
		assert.equal(api.calls[1].request.thinkingLevel, "xhigh");
		assert.deepEqual(api.calls[1].request.history, [{ question: "a", answer: "first answer" }]);
		api.calls[1].reply.resolve({ kind: "done", text: "second answer" });
		await h.settle();

		h.input("\t", "\t", "\r");
		assert.match(await h.settle(), /Refresh context/);
		h.input("\t", "\r");
		assert.match(await h.settle(), /\[ minimal \]/);
		assert.equal(host.state.turns.length, 0);
		assert.match(await h.resize(32, 24), /\[minimal\]─\[Refresh\]/);
		h.input("\t", " ");
		assert.equal(host.state.thinking?.level, "high");
	});

	test(`BTW keyboard: ${mode} live hints, independent editing, controls and teardown`, async t => {
		const previous = getShortcutHintMode();
		setShortcutHintMode("auto");
		t.after(() => setShortcutHintMode(previous));
		const h = screen(t, undefined, "en", mode);
		const host = new BtwHost();
		const api = transport();
		t.after(() => host.dispose());
		host.bind(h.ctx, api.services);
		assert.equal(h.subscriptions(), 1);
		assert.match(h.frame(), mode === "regular" ? /── btw F1 ──/ : /── btw ──/);
		setShortcutHintMode("always");
		assert.match(h.frame(), /── btw F1 ──/);
		setShortcutHintMode("never");
		assert.match(h.frame(), /── btw ──/);

		h.input(f1);
		assert.match(await h.settle(), /Ask a side question/);
		assert.equal(h.editor.focused, false);
		h.input(..."side", "\x1b[D", "!");
		assert.equal(host.state.draft, "sid!e");
		h.input(esc);
		assert.equal(h.renderer.getFocusedComponent(), h.editor);
		h.input(f1, backTab, "\r"); // Send from the last control.
		assert.equal(api.calls[0].request.question, "sid!e");
		api.calls[0].request.onDelta("partial");
		h.input(backTab, backTab, " "); // Copy without submitting again.
		assert.deepEqual(api.copies, ["partial"]);
		h.input("d", f1);
		assert.equal(h.renderer.getFocusedComponent(), h.editor);
		assert.equal(api.calls[0].request.signal.aborted, false);
		h.input(f1, esc);
		assert.ok(api.calls[0].request.signal.aborted);
		assert.equal(host.state.open, true);
		assert.equal(host.state.draft, "d");
		h.input("\x1b[200~before", f1, "after\x1b[201~");
		assert.equal(host.state.open, true, "a split paste must not toggle BTW");
		assert.match(host.state.draft, /^dbefore.*after$/);
		h.input("\t", "\t", "\r"); // Close via the top edge.
		assert.equal(h.renderer.getFocusedComponent(), h.editor);
		assert.equal(h.editor.getText(), "main-draft");
		assert.equal(api.captures(), 1);
		assert.equal(api.calls.length, 1);

		const main = t.mock.method(h.editor, "handleInput", () => {});
		await h.resize(24, 9);
		h.input(f1);
		assert.deepEqual(main.mock.calls[0].arguments, [f1]);
		assert.deepEqual(h.notices, []);

		await h.resize(92, 28);
		host.dispose();
		assert.equal(h.subscriptions(), 0);
		assert.doesNotMatch(h.frame(), /── btw/);
		h.input(f1);
		assert.deepEqual(main.mock.calls[1].arguments, [f1]);
	});
}

test("BTW keyboard: loading can be toggled without waiting, duplicating capture or reopening on completion", async t => {
	const h = screen(t);
	const host = new BtwHost();
	const api = transport();
	const pending = Promise.withResolvers<undefined>();
	const capture = t.mock.fn(() => pending.promise);
	t.after(() => host.dispose());
	host.bind(h.ctx, { ...api.services, capture });
	h.input(f1);
	assert.match(h.frame(), /Loading context/);
	h.input(f1, f1, f1);
	assert.equal(capture.mock.callCount(), 1);
	assert.equal(host.state.open, false);
	pending.resolve(undefined);
	await h.settle();
	assert.equal(h.tui.hasOverlay(), false);
	assert.equal(h.renderer.getFocusedComponent(), h.editor);
});

test("BTW keyboard: mouse refocus, refresh consent and rewind keep their input until dismissed", async t => {
	const h = screen(t);
	const api = transport();
	const host = new BtwHost();
	t.after(() => host.dispose());
	h.peers();
	host.bind(h.ctx, api.services);
	h.button("btw");
	await h.settle();
	const root = h.renderer.getFocusedComponent();
	h.input("q", "\r");
	api.calls[0].reply.resolve({ kind: "done", text: "answer" });
	await h.settle();
	h.click("main-draft");
	assert.ok(h.editor.focused);
	h.input(f1);
	assert.equal(h.renderer.getFocusedComponent(), root);
	h.add(card("waiting"));
	h.input("\t", "\r");
	assert.match(await h.settle(), /Refresh context/);
	h.input(f1, f2);
	assert.match(h.frame(), /Refresh context/);
	assert.deepEqual(api.released, []);
	h.input(esc);
	await h.settle();
	assert.deepEqual(api.released, [2]);
	h.input(esc, esc, f1, f2);
	assert.match(h.frame(), /› 1\. q/);
	h.input(esc);
	assert.equal(h.renderer.getFocusedComponent(), root);
	h.input(f2);
	assert.match(h.frame(), /Question waiting/);
	assert.equal(host.state.open, false);
	assert.deepEqual(h.answers, []);
	assert.equal(h.editor.getText(), "main-draft");
});
