import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { BtwHost, card, f6, screen, transport } from "./fixture.ts";

function fixture(t: TestContext, first = false, locale = "en") {
	const h = screen(t, undefined, locale);
	const host = new BtwHost();
	const api = transport();
	if (first) host.bind(h.ctx, api.services);
	const peers = h.peers();
	if (!first) host.bind(h.ctx, api.services);
	t.after(() => host.dispose());
	return { ...h, ...api, ...peers, host };
}

for (const first of [true, false]) {
	test(`BTW host: actual border switches keep all three views exclusive, BTW first=${first}`, async t => {
		const h = fixture(t, first);
		function assertBtwColor(color: "muted" | "accent") {
			const { y } = h.point("── btw");
			const border = h.renderer.getScreenLines()[y];
			assert.ok(border.includes(h.ctx.ui.theme.fg(color, "btw")), `Expected ${color} BTW label`);
		}
		h.add(card("one"));
		assert.match(await h.settle(), /─ btw ── ask 1 ── list ──/);
		assertBtwColor("muted");
		h.input(f6, ..."east", "\x1b[D");
		assert.match(h.frame(), /east/);
		h.button("btw");
		const open = await h.settle();
		assert.match(open, /Ask a side question/);
		assert.doesNotMatch(open, /Question one|Checklist|east/);
		assert.match(open, /─ btw ── ask 1 ── list ──/);
		assertBtwColor("accent");
		h.input(..."side", "\r", ..."draft");
		const { request } = h.calls[0];
		request.onDelta("live answer");
		h.add(card("two"));
		h.input("!");
		assert.equal(h.host.state.draft, "draft!");
		assert.doesNotMatch(h.frame(), /Question one|Question two/);
		h.button("list");
		assert.match(h.frame(), /Checklist/);
		assert.doesNotMatch(h.frame(), /Question one|live answer|\[ Send \]/);
		assert.equal(h.renderer.getFocusedComponent(), h.editor);
		h.click("Step-02");
		assert.match(h.frame(), /Details-2/);
		h.wheel("Step-04");
		const reading = h.frame().match(/Step-\d+/g);
		assert.ok(reading?.length && !reading.includes("Step-01"));
		request.onDelta(" hidden");
		assertBtwColor("muted");
		h.button("btw");
		assert.match(h.frame(), /live answer hidden/);
		assertBtwColor("accent");
		assert.doesNotMatch(h.frame(), /Checklist|Question one/);
		assert.equal(request.signal.aborted, false);
		assert.equal(h.host.state.draft, "draft!");
		h.button("ask");
		assert.match(h.frame(), /east/);
		assert.doesNotMatch(h.frame(), /live answer|Checklist/);
		assertBtwColor("muted");
		assert.ok(h.editor.focused);
		h.button("list");
		assert.deepEqual(h.frame().match(/Step-\d+/g), reading);
		h.button("list");
		assert.doesNotMatch(await h.settle(), /Question one|Checklist|live answer/);
		assert.equal(h.tui.hasOverlay(), false, "closing List must not restore Ask or BTW");
		assert.ok(h.editor.focused);
		assert.deepEqual(h.answers, []);
		h.input(f6, "X", "\r");
		assert.deepEqual(h.answers, [["one", "easXt"]]);
		assert.match(h.frame(), /Question two/);
		h.button("btw");
		h.click("× ╮");
		assertBtwColor("muted");
		assert.ok(h.editor.focused);
		assert.doesNotMatch(h.frame(), /Question two|live answer/);
		assert.equal(request.signal.aborted, false);
		assert.equal(h.captures(), 1);
		assert.equal(h.editor.getText(), "main-draft");
	});
}

test("BTW host: a new batch behind BTW updates the counter but never auto-opens after hide", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input("q", "\r");
	const { request, reply } = h.calls[0];
	request.onDelta(Array.from({ length: 70 }, (_, i) => `row-${i}`).join("  \n"));
	h.wheel("row-69", false);
	const visible = h.frame().match(/row-\d+/g);
	assert.ok(visible?.length && !visible.includes("row-69"));
	h.add(card("first"));
	h.input("d");
	assert.equal(h.host.state.draft, "d");
	assert.doesNotMatch(h.frame(), /Question first/);
	h.button("btw");
	assert.doesNotMatch(await h.settle(), /Question first/);
	assert.match(h.frame(), /ask 1/);
	assert.deepEqual(h.answers, []);
	assert.ok(h.editor.focused);
	h.button("ask");
	assert.match(h.frame(), /Question first/);
	request.onDelta("  \ncontinued");
	h.button("btw");
	assert.deepEqual(h.frame().match(/row-\d+/g), visible);
	h.input("\x1b");
	assert.ok(request.signal.aborted);
	assert.equal(h.host.state.open, true);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	h.input("\x1b");
	t.mock.timers.tick(500);
	reply.resolve({ kind: "done", text: "obsolete" });
	assert.doesNotMatch(await h.settle(), /Question first|obsolete/);
	assert.ok(h.editor.focused);
	assert.equal(h.host.state.draft, "d");
	h.button("btw");
	h.input(f6, "a");
	assert.match(h.frame(), /Question first/);
	assert.equal(h.host.state.open, false);
	assert.deepEqual(h.answers, []);
	assert.equal(h.captures(), 1);
});

test("BTW host: a scrolled Ask draft stays at the reading position through both peers", async t => {
	const h = fixture(t);
	h.add(card("long"));
	await h.settle();
	const draft = Array.from({ length: 240 }, (_, i) => "part-" + String(i).padStart(3, "0")).join(" ");
	h.input(f6, "\x1b[200~" + draft + "\x1b[201~");
	assert.match(h.frame(), /part-239/);
	h.wheel("part-239", false);
	const before = h.frame().match(/part-\d{3}/g);
	assert.ok(before?.length && !before.includes("part-239"));
	h.button("btw");
	await h.settle();
	h.button("list");
	h.button("ask");
	assert.deepEqual(h.frame().match(/part-\d{3}/g), before);
	assert.deepEqual(h.answers, []);
	h.input(f6, "\r");
	assert.deepEqual(h.answers, [["long", draft]]);
});

test("BTW host: J03 real painted targets yield to the exit warning, Ask and List", async t => {
	const h = fixture(t, true, "zh-CN");
	h.add(...Array.from({ length: 12 }, (_, i) => card(String(i))));
	const top = () => h.lines().find(row => row.includes("── list ──"))!;
	await h.resize(56, 24);
	assert.match(top(), / btw ── ask 12 ── list ──/);
	const old = h.point("btw");
	h.input("fixture:warn");
	assert.match(top(), /退出.*ESC.* ask 12 ── list ──/);
	assert.doesNotMatch(top(), /btw/);
	h.terminal.click(old.x, old.y);
	assert.equal(h.captures(), 0);
	await h.resize(29, 24);
	assert.match(top(), /─ ask 12 ── list ──/);
	assert.doesNotMatch(top(), /btw/);
	h.button("list");
	assert.match(h.frame(), /Checklist/);
	await h.resize(52, 24);
	h.click("btw", 3);
	assert.equal(h.captures(), 0, "separator is not a button");
	h.click("btw", 2);
	assert.match(await h.settle(), /在这里单独提问/);
	h.input("x");
	h.click("[ 刷新 ]");
	assert.match(await h.settle(), /清空旁聊记录[\s\S]*和草稿/);
	h.input("\x1b");
	await h.settle();
	assert.equal(h.host.state.draft, "x");
	assert.equal(h.captures(), 2);
	assert.deepEqual(h.released, [2]);
	assert.equal(visibleWidth(top()), 52);
});

for (const [locale, refresh, warning, copy, copied] of [
	["en", "Refresh", "Refresh failed: context kept", "Copy", "Copied."],
	["zh-CN", "刷新", "刷新失败，仍使用原背景", "复制", "已复制。"],
]) {
	test(`BTW host: local feedback fits the narrow panel without moving its controls (${locale})`, async t => {
		const h = fixture(t, false, locale);
		h.button("btw");
		await h.settle();
		h.input("q", "\r", "d");
		h.calls[0].request.onDelta("streaming");
		h.host.bind(h.ctx, { ...h.services, capture: () => undefined });
		await h.resize(32, 24);
		const before = h.lines();
		const button = h.point(`[ ${copy} ]`);
		h.click(`[ ${refresh} ]`);
		assert.ok((await h.settle()).includes(warning));
		h.terminal.click(button.x, button.y);
		assert.ok((await h.settle()).includes(copied));
		assert.deepEqual(h.copies, ["streaming"]);
		const after = h.lines();
		assert.ok(after.every(row => visibleWidth(row) <= 32));
		const top = before.findIndex(row => row.includes("╭"));
		const bottom = before.findLastIndex(row => row.includes("╰"));
		assert.ok(top >= 0 && bottom > top);
		assert.ok(after[top].includes(`[ ${refresh} ]─ × ╮`));
		assert.equal(after[top], before[top]);
		assert.ok(after[bottom].includes(copied) && after[bottom].includes(`[ ${copy} ]`));
		assert.deepEqual(h.point(`[ ${copy} ]`), button);
		// The warning needs more cells than the top edge has beside Refresh and ×.
		const divider = after.findIndex(row => row.includes(warning));
		assert.ok(divider > top && divider < bottom && after[divider].includes("├"));
		assert.deepEqual(after.slice(top + 1, divider), before.slice(top + 1, divider));
		assert.deepEqual(after.slice(divider + 1, bottom), before.slice(divider + 1, bottom));
		assert.equal(h.host.state.draft, "d");
		assert.equal(h.calls[0].request.signal.aborted, false);
		assert.deepEqual(h.notices, []);
	});
}

test("BTW host: tiny resize yields focus and keeps the stream; growing the terminal never reopens BTW", async t => {
	const h = fixture(t);
	h.button("btw");
	await h.settle();
	h.input("q", "\r", "z");
	h.add(card("pending"));
	await h.resize(24, 9);
	assert.ok(h.editor.focused);
	assert.equal(h.host.state.open, false);
	assert.equal(h.notices.length, 1);
	h.calls[0].request.onDelta("continued");
	assert.doesNotMatch(await h.resize(86, 25), /Question pending/);
	assert.match(h.frame(), /ask 1/);
	assert.ok(h.editor.focused);
	assert.doesNotMatch(h.frame(), /continued/);
	h.button("btw");
	assert.match(h.frame(), /continued/);
	assert.equal(h.host.state.draft, "z");
	assert.equal(h.captures(), 1);
});
