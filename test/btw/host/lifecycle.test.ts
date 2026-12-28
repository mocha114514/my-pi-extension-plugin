import assert from "node:assert/strict";
import test from "node:test";
import type { BtwSnapshot } from "../../../mpep/btw/core/contracts.ts";
import { BtwHost, card, f1, f2, screen, session, transport } from "./fixture.ts";

const key = "mpep-btw-bridge";

test("BTW host: ordinary rebind preserves the same session, draft, reading position and live lease", async t => {
	const manager = session();
	const first = screen(t, manager);
	const host = new BtwHost();
	const api = transport();
	const next = transport();
	t.after(() => host.dispose());
	first.peers();
	host.bind(first.ctx, api.services);
	first.button("btw");
	await first.settle();
	first.input("q", "\r", ..."draft", "\x1b[D");
	const { request } = api.calls[0];
	request.onDelta(Array.from({ length: 65 }, (_, i) => `line-${i}`).join("  \n"));
	first.wheel("line-64", false);
	const previous = first.frame().match(/line-\d+/g);
	assert.ok(previous?.length && !previous.includes("line-64"));
	const widget = first.mounted.get(key)!;
	const state = host.state;
	host.bind(first.ctx, next.services);
	assert.equal(host.state, state);
	assert.equal(first.mounted.get(key), widget);
	assert.deepEqual(first.frame().match(/line-\d+/g), previous);
	const second = screen(t, manager);
	second.peers();
	second.frame();
	host.bind(second.ctx, next.services);
	assert.ok(first.editor.focused);
	first.input(f1);
	assert.doesNotMatch(first.frame(), / btw |\[ Send \]/);
	assert.deepEqual((await second.settle()).match(/line-\d+/g), previous);
	widget.dispose?.();
	assert.deepEqual(widget.render(76), []);
	second.input("X");
	assert.equal(host.state.draft, "drafXt");
	request.onDelta("  \ncontinued");
	second.input("\x1b[1;5F");
	assert.match(second.frame(), /continued/);
	second.click("[ Copy ]");
	assert.equal(api.copies.length, 0);
	assert.ok(next.copies[0].endsWith("continued"));
	assert.equal(request.signal.aborted, false);
	assert.equal(api.captures(), 1);
	assert.equal(next.captures(), 0);
	assert.deepEqual(api.released, []);
	second.input(f1);
	assert.equal(host.state.open, false);
	host.bind(first.ctx, next.services);
	assert.ok(first.editor.focused);
	assert.equal(host.state.open, false);
	first.input(f1);
	assert.match(first.frame(), /continued/);
	assert.equal(host.state.draft, "drafXt");
	assert.equal(next.captures(), 0);
});

test("BTW host: rebinding never claims an occupied dock until an explicit request", async t => {
	const manager = session();
	const first = screen(t, manager);
	const next = screen(t, manager);
	const host = new BtwHost();
	const api = transport();
	t.after(() => host.dispose());
	host.bind(first.ctx, api.services);
	first.input(f1);
	await first.settle();
	first.input("d");
	next.peers();
	next.button("list");
	host.bind(next.ctx, api.services);
	assert.match(next.frame(), /Checklist/);
	assert.equal(first.subscriptions(), 0);
	assert.equal(host.state.open, false);
	next.button("list");
	next.input(f1);
	assert.equal(host.state.open, true);
	assert.equal(host.state.draft, "d");
	assert.equal(api.captures(), 1);
});

for (const boundary of ["tree", "same ID, new manager", "same ID, new header", "new session"] as const) {
	test(`BTW host: ${boundary} retires the old answer without admitting old clicks or late results`, async t => {
		const manager = session();
		const h = screen(t, manager);
		const host = new BtwHost();
		const api = transport();
		t.after(() => host.dispose());
		host.bind(h.ctx, api.services);
		h.button("btw");
		await h.settle();
		h.input("q", "\r", "x");
		api.calls[0].request.onDelta("prior");
		const release = h.press("[ Send ]");
		if (boundary === "tree") host.reset();
		else if (boundary === "same ID, new manager") host.bind({ ...h.ctx, sessionManager: session() }, api.services);
		else {
			manager.newSession({ id: boundary === "new session" ? "other" : "fixture" });
			host.bind(h.ctx, api.services);
		}
		assert.ok(h.editor.focused);
		assert.equal(host.state.background, "empty");
		assert.equal(host.state.draft, "");
		assert.ok(api.calls[0].request.signal.aborted);
		assert.deepEqual(api.released, [1]);
		await host.toggle();
		h.input("z");
		h.frame();
		release();
		api.calls[0].request.onDelta("obsolete");
		api.calls[0].reply.resolve({ kind: "done", text: "obsolete" });
		assert.doesNotMatch(await h.settle(), /prior|obsolete/);
		assert.equal(host.state.draft, "z");
		assert.equal(api.calls.length, 1);
		h.input("\r");
		assert.deepEqual(api.calls[1].request.history, []);
		assert.equal(api.captures(), 2);
	});
}

test("BTW host: a border press before a committed tree change cannot capture the new branch", async t => {
	const h = screen(t);
	const api = transport();
	const host = new BtwHost();
	t.after(() => host.dispose());
	host.bind(h.ctx, api.services);
	const release = h.press("btw");
	host.reset();
	h.frame();
	release();
	assert.equal(api.captures(), 0);
	assert.ok(h.editor.focused);
	h.button("btw");
	assert.match(await h.settle(), /Ask a side question/);
	assert.equal(api.captures(), 1);
});

test("BTW host: stale widget cleanup cannot unmount the new owner; pending capture releases on reload", async t => {
	const h = screen(t);
	const pending = Promise.withResolvers<BtwSnapshot>();
	const old = new BtwHost();
	const fresh = new BtwHost();
	const api = transport();
	let released = 0;
	let signal: AbortSignal | undefined;
	t.after(() => { old.dispose(); fresh.dispose(); });
	old.bind(h.ctx, {
		...api.services,
		capture: current => { signal = current; return pending.promise; },
	});
	h.button("btw");
	const stale = h.mounted.get(key)!;
	assert.match(h.frame(), /Loading context/);
	fresh.bind(h.ctx, api.services);
	old.dispose();
	assert.ok(signal?.aborted);
	h.button("btw");
	await h.settle();
	h.input("a", "\r");
	const focus = h.renderer.getFocusedComponent();
	stale.dispose?.();
	old.bind(h.ctx, api.services);
	await old.toggle();
	pending.resolve({ respond: async () => assert.fail("stale"), release() { released++; } });
	assert.match(await h.settle(), /\[ Send \]/);
	assert.equal(released, 1);
	assert.equal(h.renderer.getFocusedComponent(), focus);
	assert.equal(api.captures(), 1);
	fresh.dispose();
	fresh.dispose();
	assert.ok(api.calls[0].request.signal.aborted);
	assert.deepEqual(api.released, [1]);
	assert.ok(h.editor.focused);
	assert.equal(h.mounted.has(key), false);
	assert.doesNotMatch(h.frame(), / btw |\[ Send \]/);
	assert.equal(h.tui.hasOverlay(), false);
});

test("BTW host: a hidden editor slot and delayed callbacks never receive the wrong focus", async t => {
	const h = screen(t);
	const api = transport();
	const host = new BtwHost();
	t.after(() => host.dispose());
	h.peers();
	host.bind(h.ctx, api.services);
	h.button("btw");
	await h.settle();
	h.input("q", "\r", "d");
	h.add(card("deferred"));
	const inputs: string[] = [];
	const dialog = {
		render: () => ["selector"], invalidate() {},
		handleInput: (data: string) => inputs.push(data),
	};
	h.slot.clear();
	h.slot.addChild(dialog);
	h.tui.setFocus(dialog);
	assert.match(h.frame(), /selector/);
	api.calls[0].request.onDelta("waiting");
	h.input(f1, f2, "k");
	assert.doesNotMatch(await h.settle(), /Question deferred|\[ Send \]| btw /);
	assert.equal(h.renderer.getFocusedComponent(), dialog);
	assert.deepEqual(inputs, [f1, f2, "k"]);
	assert.equal(api.calls[0].request.signal.aborted, false);
	assert.equal(host.state.draft, "d");
	h.slot.clear();
	h.slot.addChild(h.editor);
	h.tui.setFocus(h.editor);
	h.frame();
	assert.doesNotMatch(await h.settle(), /Question deferred/);
	assert.match(h.frame(), /ask 1/);
	assert.ok(h.editor.focused);
	h.button("btw");
	assert.match(h.frame(), /waiting/);
	assert.equal(api.captures(), 1);
});

test("BTW host: no local UI is a no-op; unmounting leaves Ask/List usable", async t => {
	const h = screen(t);
	const api = transport();
	const host = new BtwHost();
	t.after(() => host.dispose());
	h.peers();
	host.bind({ ...h.ctx, mode: "rpc" }, api.services);
	await host.toggle();
	assert.equal(api.captures(), 0);
	assert.doesNotMatch(h.frame(), / btw /);
	host.bind(h.ctx, api.services);
	h.button("list");
	h.click("Step-02");
	assert.match(h.frame(), /Details-2/);
	host.dispose();
	h.button("list");
	h.button("list");
	assert.doesNotMatch(h.frame(), /Details-2| btw /);
	h.add(card("only"));
	h.input(f2, "y", "\r");
	assert.deepEqual(h.answers, [["only", "y"]]);
	assert.ok(h.editor.focused);
});
