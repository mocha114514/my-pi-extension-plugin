import assert from "node:assert/strict";
import test from "node:test";
import { Container } from "@earendil-works/pi-tui";
import { theme, transcriptFixture } from "./transcript-fixture.ts";
import { readRenderedChildLayout } from "../../mpep/shared/rendered-child-layout.ts";

const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");
const { collectTurns } = await import("../../mpep/cooking-timer/history.ts");
const { selectViewportTurn } = await import("../../mpep/cooking-timer/viewport.ts");

test("painted layout rejects stale, inconsistent and unknown child caches without measuring", () => {
	let renders = 0;
	const root = new Container();
	const nested = new Container();
	const prefix = { render: () => ["first"], invalidate() {} };
	const body = { render() { renders++; return ["one", "two"]; }, invalidate() {} };
	root.addChild(prefix);
	root.addChild(nested);
	nested.addChild({ render: () => [], invalidate() {} });
	nested.addChild(body);
	assert.equal(readRenderedChildLayout(root, 40, 3), undefined);
	const lines = root.render(40);
	assert.deepEqual(readRenderedChildLayout(root, 40, lines.length), [
		{ component: prefix, row: 0, height: 1 },
		{ component: body, row: 1, height: 2 },
	]);
	assert.equal(readRenderedChildLayout(root, 39, 3), undefined);
	assert.equal(readRenderedChildLayout(root, 40, 2), undefined);
	nested.children[1] = prefix;
	assert.equal(readRenderedChildLayout(root, 40, 3), undefined);
	nested.children[1] = body;
	const cache = Reflect.get(root, "childLines");
	for (const entries of [
		undefined,
		[],
		[cache.entries[0], null],
		[cache.entries[0], { kind: "other" }],
		[{ kind: "lines", lines: [] }, cache.entries[1]],
		[cache.entries[0], { kind: "nested" }],
	]) {
		Reflect.set(root, "childLines", { ...cache, entries });
		assert.equal(readRenderedChildLayout(root, 40, 3), undefined);
	}
	assert.equal(renders, 1);
});

test("painted layout aligns clickable rail anchors and history with nested Pi messages", t => {
	const f = transcriptFixture();
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	try {
		assert.ok(nav.attach(f.tui));
		f.tui.renderNow();
		const measure = t.mock.method(f.prefix, "render");
		f.flushFrame();
		const turns = collectTurns(f.entries);
		const selected = () => selectViewportTurn(f.tui, f.entries, turns);
		assert.equal(selected(), turns[1]);
		const first = f.screen().findIndex(line => line.endsWith("─"));
		assert.ok(first >= 0 && first < f.transcript.viewportHeight);
		const x = f.terminal.columns - 1;
		f.terminal.mouse(0, x, first);
		f.terminal.mouse(0, x, first, true);
		f.flushFrame();
		assert.equal(f.transcript.scrollTop, 2, "the nested header takes exactly two rows");
		assert.equal(selected(), turns[0]);
		f.flushFrame();
		assert.ok(f.screen()[first]!.endsWith("═"));
		assert.equal(measure.mock.callCount(), 0);
		assert.equal(Reflect.get(f.tui, "renderRequested"), false);

		// Keep the same transcript height, but move two rows from the header
		// to the tail. Both consumers must drop the old row coordinates.
		const header = f.document.children[0] as Container;
		header.removeChild(f.prefix);
		f.document.addChild(f.prefix);
		f.tui.renderNow();
		f.terminal.mouse(0, x, first);
		f.terminal.mouse(0, x, first, true);
		f.flushFrame();
		assert.equal(f.transcript.scrollTop, 0);
		assert.equal(selected(), turns[0]);
	} finally {
		nav.dispose();
		f.tui.stop();
	}
});

test("painted layout yields the rail to Pi when the transcript has too little space", () => {
	const f = transcriptFixture();
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	try {
		assert.ok(nav.attach(f.tui));
		f.terminal.rows = 5;
		f.tui.renderNow();
		f.flushFrame();
		assert.ok(f.transcript.viewportHeight < 3);
		assert.equal(f.transcript.scrollbar, "always");
		assert.doesNotMatch(f.screen().join("\n"), /▲|▼|═/);
		f.terminal.rows = 14;
		f.tui.renderNow();
		f.flushFrame();
		f.flushFrame();
		assert.equal(f.transcript.scrollbar, "hidden");
		assert.match(f.screen().join("\n"), /═/);
		nav.dispose();
		assert.equal(f.root.children[0], f.transcript);
		assert.equal(f.transcript.scrollbar, "always");
	} finally {
		nav.dispose();
		f.tui.stop();
	}
});
