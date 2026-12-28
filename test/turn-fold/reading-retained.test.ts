import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ReadingContent } from "../../mpep/turn-navigator/reading-content.ts" with { "resolution-mode": "import" };
import { fold, setup } from "./reading-fixture.ts";

async function retained(t: TestContext, expanded: boolean, mode: "fullscreen" | "regular" = "regular", link?: string) {
	const f = await setup(t, mode, !!link);
	const { installRetainedRegion } = await import("../../mpep/turn-fold/compaction/retained-region.ts");
	const { Spacer } = await import("@earendil-works/pi-tui");
	const first = new f.pi.UserMessageComponent("raw-question", { ...f.pi.getMarkdownTheme(), showLinkUrls: false }, 1, [
		() => link ? `first-filtered [Guide](${link})` : "first-filtered",
	]);
	const second = new f.pi.UserMessageComponent("second-question");
	const suppressed = new f.pi.UserMessageComponent("suppressed");
	suppressed.render = () => [];
	let calls = 0;
	const opaque = { render() { calls++; return ["safe-card"]; }, invalidate() {} };
	f.chat.addChild(first);
	const work = f.work();
	for (const child of [opaque, suppressed, second]) f.chat.addChild(child);
	const members = f.chat.children.slice();
	const banner = new f.pi.CompactionSummaryMessageComponent({
		role: "compactionSummary", summary: "raw-summary", tokensBefore: 95, timestamp: 1,
	}, undefined, 1, [() => "masked-summary"], "cut");
	f.chat.addChild(new Spacer(1));
	f.chat.addChild(banner);
	const after = new f.pi.UserMessageComponent("after-cut");
	f.chat.addChild(after);
	installRetainedRegion({ chatContainer: f.chat }, "cut", expanded, 0);
	const header = f.chat.children[0];
	f.paint();
	return { ...f, ...work, first, second, after, members, suppressed, opaque, calls: () => calls, banner, header };
}

test("F8 regular: a real retained prompt feeds both the rail and path-links, then retires together", async t => {
	const url = "https://example.invalid/retained";
	const f = await retained(t, false, "regular", url);
	const { getCapabilities, setCapabilities } = await import("@earendil-works/pi-tui");
	const saved = getCapabilities();
	setCapabilities({ ...saved, images: null, hyperlinks: true });
	t.after(() => setCapabilities(saved));
	const { installPathReading } = await import("../../mpep/path-links/reading.ts");
	const opened: string[] = [];
	t.after(installPathReading(f.tui, { cwd: () => ".", open: async value => { opened.push(value); } }));
	const { RegularPanel } = await import("../../mpep/turn-navigator/regular-panel.ts");
	const original = f.chat.children.slice();
	f.send("\x1b[19~", "\t");
	assert.doesNotMatch(f.paint(), /first-filtered|Guide|raw-question/);
	const panel = f.renderer.getFocusedComponent();
	assert.ok(panel instanceof RegularPanel);
	const page = () => Reflect.get(panel, "content") as ReadingContent;
	const rail = () => Reflect.get(panel, "anchors").map((item: { component: object }) => item.component);
	assert.deepEqual(rail(), [f.after]);
	f.send("\x1b[C", "\r");
	const body = f.paint();
	assert.match(body, /first-filtered Guide/);
	assert.doesNotMatch(body, /raw-question|example\.invalid/);
	assert.deepEqual(rail(), [f.first, f.second, f.after]);
	const visible = page();
	assert.match(visible.byComponent.get(f.first)!.prompt!, /first-filtered Guide/);
	const link = visible.targets.find(item => item.component === f.first && item.target.kind === "link");
	assert.ok(link && link.retained && link.retained.current());
	assert.equal(link.target.kind, "link");
	assert.equal(link.target.detail, url);
	f.send("\x1b[C", "\r");
	assert.ok(f.paint().includes(url), "the real Reader displays the selected OSC destination");
	f.send("\x1b", "\x1b[D", "\r");
	assert.doesNotMatch(f.paint(), /first-filtered|Guide|example\.invalid/);
	assert.equal(visible.current(), false);
	assert.equal(link.retained.current(), false);
	assert.equal(Reflect.get(panel, "reader").valid(link), false, "the host rejects the previous occurrence");
	assert.deepEqual(rail(), [f.after]);
	assert.equal(page().byComponent.has(f.first), false);
	assert.equal(page().targets.some(item => item.component === f.first), false);
	f.send("\x1b[C", "\r");
	assert.doesNotMatch(f.paint(), /Guide|example\.invalid/);
	assert.deepEqual(opened, []);
	f.send("\x1b");
	assert.doesNotMatch(f.paint(), /first-filtered|Guide|masked-summary/);
	assert.equal(f.renderer.getFocusedComponent(), f.editor);
	assert.deepEqual(f.chat.children, original);
	assert.equal(f.process.expanded, false);
});

for (const initial of [false, true]) {
	test(`regular retained interval starts ${initial ? "open" : "closed"}: complete membership, real rail and previews`, async t => {
		const f = await retained(t, initial);
		const { ReadingContentSource } = await import("../../mpep/turn-navigator/reading-content.ts");
		const { TurnIndex } = await import("../../mpep/turn-navigator/turn-index.ts");
		const source = new ReadingContentSource(f.renderer);
		// The host must use the same stable reference that owns the widget.
		const reader = new ReadingContentSource(f.tui);
		const read = () => reader.read(f.document, f.renderer.terminal.columns - 1)!;
		const index = new TurnIndex();
		const original = f.chat.children.slice();
		const paints = f.calls();
		const region = f.read(f.header).retained!;
		assert.deepEqual(region.members.map(item => item.component), f.members);
		assert.deepEqual(region.members.find(item => item.component === f.suppressed)?.lines, []);
		assert.deepEqual(region.members.find(item => item.component === f.tool)?.lines, []);
		assert.equal(source.read(f.document, f.renderer.terminal.columns - 1)?.hasRetainedToggle, false);
		for (const open of [initial, !initial, initial]) {
			const page = read();
			assert.ok(page.current());
			const turns = index.collect(page.leaves).map(anchor => anchor.component);
			assert.deepEqual(turns, open ? [f.first, f.second, f.after] : [f.after]);
			assert.equal(page.targets.some(item => item.component === f.assistant), open);
			assert.equal(page.rows.join("\n").includes("safe-card"), initial && open);
			assert.doesNotMatch(page.rows.join("\n"), /raw-question|suppressed|raw-summary|never-disclose/);
			if (open) assert.match(page.byComponent.get(f.first)!.prompt!, /first-filtered/);
			else assert.equal(page.byComponent.has(f.first), false);
			fold(page.targets.find(item => item.component === f.header)?.target).toggle();
			assert.equal(page.current(), false);
		}
		assert.equal(f.calls(), paints, "the provider never paints an opaque card");
		assert.deepEqual(f.chat.children, original);
		assert.equal(f.process.expanded, false);
		assert.equal(f.paint().includes("first-filtered"), initial);
	});
}

test("regular retained member folds are local; stale permissions and changed siblings invalidate the entire scope", async t => {
	const f = await retained(t, false);
	const visit = {};
	const read = () => f.read(f.header, visit);
	const initial = read();
	assert.ok(initial.retained!.members.every(item => !item.lines.length && !item.targets?.length));
	fold(initial.targets[0]).toggle();
	assert.equal(initial.retained!.current(), false);
	const work = () => read().retained!.members.find(item => item.component === f.assistant)!;
	fold(work().targets![0]).toggle();
	fold(work().targets![1]).toggle();
	fold(work().targets![2]).toggle();
	assert.match(f.plain(work().lines), /filtered-thought/);
	const shown = read();
	const old = fold(work().targets![2]);
	f.assistant.setHideThinkingBlock(true);
	assert.equal(shown.retained!.current(), false);
	assert.equal(old.current(), false);
	old.toggle();
	assert.doesNotMatch(f.plain(work().lines), /filtered-thought|never-disclose|private-source/);
	assert.equal(f.process.expanded, false);
	const before = read();
	f.chat.children[1] = new f.pi.UserMessageComponent("replacement");
	assert.equal(before.retained!.current(), false);
});

for (const mode of ["fullscreen", "regular"] as const) {
	test(`${mode}: compaction keeps its transformer and only fullscreen changes retained visibility`, async t => {
		const f = await retained(t, false, mode);
		const visit = {};
		const read = () => f.read(f.banner, visit);
		fold(read().targets[0]).toggle();
		if (mode === "fullscreen") f.paint();
		assert.match(read().text, /masked-summary/);
		assert.doesNotMatch(read().text, /raw-summary/);
		assert.equal(Reflect.get(f.banner, "expanded"), mode === "fullscreen");
		fold(read().targets[0]).toggle();
		if (mode === "fullscreen") f.paint();
		assert.doesNotMatch(read().text, /masked-summary/);
		fold(f.read(f.header, visit).targets[0]).toggle();
		assert.equal(f.paint().includes("first-filtered"), mode === "fullscreen");
	});
}
