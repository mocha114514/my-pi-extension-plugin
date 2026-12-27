import assert from "node:assert/strict";
import test from "node:test";
import {
	getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth,
} from "@earendil-works/pi-tui";
import { fixture } from "./fixture.ts";

const paste = (value: string) => `\x1b[200~${value}\x1b[201~`;

test("BTW3: centered overlay, literal slash input, host newlines and independent second question", async t => {
	const h = await fixture(t);
	const lines = h.lines();
	const top = lines.findIndex(row => row.includes("╭"));
	const bottom = lines.findIndex(row => row.includes("╰"));
	assert.ok(top > 0 && bottom - top > 18);
	assert.match(lines[top], /╭ title ─+\[ refresh \]─ × ╮/);
	assert.match(lines[bottom], /╰─+\[ copy \]─\[ send \]╯/);
	assert.doesNotMatch(lines.join("\n"), /\[ close \]/);
	assert.ok(Math.abs(top - (lines.length - bottom - 1)) <= 1);
	const left = lines[top].indexOf("╭");
	assert.ok(left > 0 && Math.abs(left - (h.terminal.columns - lines[top].indexOf("╮") - 1)) <= 1);
	assert.equal(h.tui.getFocusedComponent(), h.panel);
	h.input(..."/compact", "\n", ..."  literal  ");
	assert.equal(h.calls.length, 0);
	h.input("\r");
	const first = h.calls[0];
	assert.equal(first.request.question, "/compact\n  literal  ");
	first.request.onDelta("answer-1");
	h.input(..."next", "\r");
	h.click("send");
	assert.equal(h.panel.state.draft, "next");
	assert.equal(h.calls.length, 1);
	h.click("close");
	assert.equal(h.tui.getFocusedComponent(), h.main);
	assert.equal(first.request.signal.aborted, false);
	first.request.onDelta("-hidden");
	first.result.resolve({ kind: "done", text: "final reply" });
	await h.settle();
	assert.equal(h.calls.length, 1);
	await h.panel.toggle();
	assert.equal(h.captures(), 1);
	assert.match(await h.settle(), /final reply/);
	h.click("send");
	assert.equal(h.calls[1].request.question, "next");
	assert.deepEqual(h.calls[1].request.history, [{ question: first.request.question, answer: "final reply" }]);
	h.calls[1].request.onDelta("keep this text");
	h.input(..."later", "\x1b");
	assert.ok(h.calls[1].request.signal.aborted);
	assert.match(await h.settle(), /keep this text/);
	assert.equal(h.panel.state.draft, "later");
	assert.equal(h.tui.getFocusedComponent(), h.panel);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	h.input("\x1b");
	t.mock.timers.tick(499);
	assert.equal(h.tui.getFocusedComponent(), h.panel);
	t.mock.timers.tick(1);
	assert.equal(h.tui.getFocusedComponent(), h.main);
});

test("BTW3: double Escape previews only questions and rewinds the chosen turn into the editor", async t => {
	const h = await fixture(t);
	const original = "  question B\n中文 😀  ";
	for (const question of ["question A", original, "question C"]) {
		h.input(paste(question), "\r");
		h.calls.at(-1)!.result.resolve({ kind: "done", text: "reply " + h.calls.length });
		await h.settle();
	}

	const before = h.panel.state;
	h.input("\x1b", "\x1b");
	const choices = await h.settle();
	assert.match(choices, /› 3\. question C/);
	assert.doesNotMatch(choices, /reply|\[ send \]|\[ refresh \]/);
	h.input("\x1b[A", "\x1b[A", "\x1b[B");
	assert.match(await h.settle(), /› 2\. question B 中文 😀/);
	h.input("\x1b");
	assert.match(await h.settle(), /reply 3/);
	assert.equal(h.panel.state, before);

	h.input("\x1b\x1b", "\x1b[A", "\r");
	assert.deepEqual(h.panel.state.turns, before.turns.slice(0, 1));
	assert.equal(h.panel.state.draft, original);
	assert.equal(h.calls.length, 3);
	const frame = await h.settle();
	assert.match(frame, /reply 1/);
	assert.doesNotMatch(frame, /reply [23]|question C|rewindHint/);
	h.input("!", "\r");
	assert.equal(h.calls[3].request.question, original + "!");
	assert.deepEqual(h.calls[3].request.history, [{ question: "question A", answer: "reply 1" }]);
	assert.equal(h.captures(), 1);
	assert.deepEqual(h.released, []);
});

test("BTW3: stopping a reply is not the first Escape; draft and later visits are protected", async t => {
	const h = await fixture(t);
	h.input("q", "\r");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	h.input("\x1b", "\x1b");
	assert.ok(h.calls[0].request.signal.aborted);
	assert.doesNotMatch(await h.settle(), /rewindHint/);
	h.input("d");
	t.mock.timers.tick(500);
	assert.equal(h.panel.state.draft, "d");
	h.input("\x1b", "\x1b");
	assert.match(await h.settle(), /rewindDraft/);
	assert.equal(h.panel.state.draft, "d");
	assert.equal(h.panel.state.turns.length, 1);

	h.input("\x7f", "\x1b");
	h.click("close");
	await h.panel.toggle();
	t.mock.timers.tick(500);
	assert.equal(h.tui.getFocusedComponent(), h.panel);
	h.input("\x1b");
	t.mock.timers.tick(400);
	h.input("\x1b");
	t.mock.timers.tick(500);
	assert.match(await h.settle(), /› 1\. q/);
	h.click("rewind");
	assert.equal(h.panel.state.draft, "q");
	assert.deepEqual(h.panel.state.turns, []);
	h.calls[0].result.resolve({ kind: "done", text: "late reply" });
	assert.doesNotMatch(await h.settle(), /late reply|cancelled|rewindDraft/);
});

test("BTW3: custom Pi submit binding and bracketed paste bypass commands and preserve whitespace", async t => {
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
		"tui.input.newLine": "enter", "tui.input.submit": "shift+enter",
	}));
	t.after(() => setKeybindings(previous));
	const h = await fixture(t);
	h.input(paste("  /new"), "\r", paste("line 2  "));
	assert.equal(h.calls.length, 0);
	h.input("\x1b[13;2u");
	assert.equal(h.calls[0].request.question, "  /new\nline 2  ");
});

for (const count of [0, 1, 4]) {
	test(`BTW3: real confirmation survives ${count} live increments and clears only the old generation`, async t => {
		const h = await fixture(t);
		h.input("q", "\r", "z");
		const old = h.calls[0];
		old.request.onDelta("active");
		h.click("refresh");
		assert.match(await h.settle(), /confirmRefresh/);
		for (let i = 0; i < count; i++) {
			old.request.onDelta(String(i));
			const frame = await h.settle();
			assert.match(frame, /confirmRefresh/);
			assert.ok(frame.includes("active" + "0123".slice(0, i + 1)));
		}
		assert.equal(old.request.signal.aborted, false);
		if (count === 1) h.click("confirm");
		else h.input("\t", "\r");
		await h.settle();
		assert.ok(old.request.signal.aborted);
		assert.deepEqual(h.released, [1]);
		assert.equal(h.panel.state.draft, "");
		assert.equal(h.panel.state.generating, undefined);
		h.input("b", "\r");
		assert.equal(h.calls[1].id, 2);
		assert.deepEqual(h.calls[1].request.history, []);
		old.request.onDelta("stale");
		old.result.reject(new Error("private failure"));
		h.calls[1].request.onDelta("new answer");
		const frame = await h.settle();
		assert.match(frame, /new answer/);
		assert.doesNotMatch(frame, /stale|private failure|confirmRefresh/);
	});
}

test("BTW3: no replacement, declined confirmation and a completed stream never discard the draft", async t => {
	const h = await fixture(t);
	h.input("a", "\r", ..."draft");
	const old = h.calls[0];
	h.availability(false);
	h.click("refresh");
	const failed = await h.settle();
	assert.match(failed, /refreshFailed/);
	assert.doesNotMatch(failed, /confirmRefresh/);
	assert.deepEqual(h.notices, []);
	h.availability(true);
	h.click("refresh");
	assert.doesNotMatch(await h.settle(), /refreshFailed/);
	old.request.onDelta("part");
	h.input("\x1b");
	await h.settle();
	assert.deepEqual(h.released, [3]);
	assert.equal(old.request.signal.aborted, false);
	old.request.onDelta(" two");
	assert.match(await h.settle(), /part two/);
	h.click("refresh");
	assert.match(await h.settle(), /confirmRefresh/);
	old.result.resolve({ kind: "done", text: "finished" });
	const done = await h.settle();
	assert.match(done, /finished/);
	assert.doesNotMatch(done, /confirmRefresh/);
	assert.deepEqual(h.released, [3, 4]);
	assert.equal(h.panel.state.draft, "draft");
});

test("BTW3: a delayed refresh failure belongs to the visit that requested it", async t => {
	const pending = Promise.withResolvers<undefined>();
	let initial = true;
	const h = await fixture(t, {
		capture() {
			if (!initial) return pending.promise;
			initial = false;
			return { respond: async () => ({ kind: "failed" }), release() {} };
		},
	});
	h.input(..."draft");
	h.click("refresh");
	h.click("close");
	await h.panel.toggle();
	pending.resolve(undefined);
	const reopened = await h.settle();
	assert.match(reopened, /draft/);
	assert.doesNotMatch(reopened, /refreshFailed|loading/);
	assert.deepEqual(h.notices, []);
});

test("BTW3: a key for an obsolete confirmation must not submit the newly exposed draft", async t => {
	const h = await fixture(t);
	h.input("q", "\r", "z");
	h.click("refresh");
	await h.settle();
	h.input("\t");
	assert.ok(h.lines().some(line => line.includes("confirmRefresh")));
	h.calls[0].result.resolve({ kind: "done", text: "finished" });
	// Deliver Enter after invalidation but before the replacement frame is painted.
	await Promise.resolve();
	h.input("\r");
	assert.equal(h.calls.length, 1);
	assert.equal(h.panel.state.draft, "z");
	assert.doesNotMatch(await h.settle(), /confirmRefresh/);
	h.input("\r");
	assert.equal(h.calls[1].request.question, "z");
});

test("BTW3: unavailable background blocks Send, explicit refresh can recover without a dialog", async t => {
	let available = false;
	const h = await fixture(t, {
		capture: () => available ? { respond: async () => ({ kind: "done", text: "ready" }), release() {} } : undefined,
	});
	assert.match(await h.settle(), /unavailable/);
	h.click("refresh");
	const failed = await h.settle();
	assert.match(failed, /unavailable/);
	assert.doesNotMatch(failed, /refreshFailed/);
	assert.deepEqual(h.notices, []);
	h.input("a", "\r");
	assert.equal(h.panel.state.draft, "");
	available = true;
	h.click("refresh");
	assert.doesNotMatch(await h.settle(), /confirmRefresh/);
	h.input("a", "\r");
	assert.match(await h.settle(), /ready/);
});

for (const next of ["", "still editing"]) {
	test(`BTW3: oversize input keeps expanded paste and next draft (next=${!!next})`, async t => {
		const h = await fixture(t);
		const original = "  /tool 中文😀\n".repeat(90);
		h.input(paste(original), "\r", ...next);
		assert.equal(h.calls[0].request.question, original);
		h.calls[0].result.resolve({ kind: "too-long" });
		const screen = await h.settle();
		assert.match(screen, /too-long/);
		assert.equal(h.calls.length, 1);
		assert.equal(h.panel.state.turns[0].question, original);
		assert.equal(h.panel.state.draft, next || original);
		h.resize(33, 14);
		assert.ok(h.lines().every(line => visibleWidth(line) <= 33));
		h.input("\r");
		assert.equal(h.calls[1].request.question, next || original);
	});
}

test("BTW3: tiny resize explicitly closes; neither resize-back nor late text takes the main focus", async t => {
	const h = await fixture(t);
	h.input("q", "\r", "d");
	h.resize(24, 9);
	assert.equal(h.tui.hasOverlay(), false);
	assert.equal(h.panel.state.open, false);
	assert.equal(h.tui.getFocusedComponent(), h.main);
	assert.deepEqual(h.notices, ["tooSmall"]);
	h.calls[0].request.onDelta("still alive");
	h.resize(88, 27);
	await h.settle();
	assert.equal(h.tui.getFocusedComponent(), h.main);
	assert.equal(h.tui.hasOverlay(), false);
	await h.panel.toggle();
	assert.match(await h.settle(), /still alive/);
	assert.equal(h.panel.state.draft, "d");
	assert.equal(h.captures(), 1);
	// Resize and input can arrive before the next render. Consume that key.
	h.terminal.rows = 8;
	h.input("x");
	assert.equal(h.panel.state.open, false);
	assert.equal(h.tui.getFocusedComponent(), h.main);
});
