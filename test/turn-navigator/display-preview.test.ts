import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Component } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

const target = "https://example.invalid/private";
const raw = `DEMO42 ${target}`;
const masked = `MASKED [notes.txt](${target}) <!-- internal -->`;

async function fixture(t: TestContext, bubble = false) {
	// Isolate Pi's profile before loading the agent or the plugins.
	const { theme, transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { getCapabilities, setCapabilities, stripTerminalSequences } = await import("@earendil-works/pi-tui");
	const { AssistantMessageComponent, UserMessageComponent, getMarkdownTheme } =
		await import("@earendil-works/pi-coding-agent");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { installNavigator } = await import("../../mpep/turn-navigator/viewport-adapter.ts");
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, images: null, hyperlinks: true });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = transcriptFixture();
	const release = bubble ? (await import("../../mpep/user-bubble/patcher.ts")).setupUserBubble() : undefined;
	const nav = installNavigator({ theme: () => theme, error: assert.fail });
	Reflect.set(f.tui, "openUrl", assert.fail);
	t.after(() => {
		nav.dispose();
		release?.();
		f.tui.stop({ preserveScreen: true });
		setCapabilities(capabilities);
	});

	const style = { ...getMarkdownTheme(), showLinkUrls: false, resolveLink: (href: string) => href };
	const reply = new AssistantMessageComponent();
	function stream(suffix: string) {
		reply.updateContent(fauxAssistantMessage("reply\n\n".repeat(24) + suffix), true);
	}
	stream("running");
	function paint() {
		f.tui.renderNow();
		return f.screen().join("\n");
	}
	function mount(prompt: Component) {
		f.document.clear();
		f.document.addChild(prompt);
		f.document.addChild(reply);
		assert.ok(nav.attach(f.tui));
		paint();
		paint();
		assert.ok(f.transcript.scrollTop > 0, "the prompt is offscreen");
	}
	function enter() {
		const y = f.screen().findIndex(line => line.endsWith("═"));
		assert.ok(y >= 0, "missing turn marker");
		f.terminal.mouse(35, f.terminal.columns - 1, y);
	}
	function hover() {
		f.terminal.mouse(35, 0, 0);
		enter();
		t.mock.timers.tick(160);
		return paint();
	}
	const transcript = () => Reflect.get(f.document, "childLines").joined.map(stripTerminalSequences).join("\n");
	return { ...f, UserMessageComponent, style, paint, mount, enter, hover, stream, transcript };
}

for (const bubble of [false, true]) {
	test(`preview uses only the painted label and mask (${bubble ? "bubble" : "native"})`, async t => {
		const f = await fixture(t, bubble);
		let calls = 0;
		const prompt = new f.UserMessageComponent(raw, f.style, 1, [() => {
			calls++;
			return masked;
		}]);
		const renders = t.mock.method(prompt, "render");
		f.mount(prompt);
		assert.match(f.transcript(), /MASKED notes\.txt/);
		assert.doesNotMatch(f.transcript(), /DEMO42|example\.invalid|internal/);
		const before = calls;
		const count = renders.mock.callCount();
		f.enter();
		t.mock.timers.tick(160);
		assert.equal(renders.mock.callCount(), count, "opening must not render the user message");
		assert.match(f.paint(), /MASKED notes\.txt/);
		// Pi emits an empty OSC 8 reset on every line, but the preview must not open a link.
		assert.doesNotMatch(f.tui.getScreenLines().join(""), /DEMO42|example\.invalid|internal|\x1b\]8;[^;]*;[^\x07\x1b]/);
		for (const suffix of ["more", "still streaming"]) {
			f.stream(suffix);
			assert.match(f.paint(), /MASKED notes\.txt/);
		}
		assert.equal(calls, before, "no replay of third-party transforms");
		assert.equal(Reflect.get(prompt, "text"), raw);
	});
}

test("a settings refresh removes an open URL on the very first masked frame", async t => {
	const f = await fixture(t);
	f.style.showLinkUrls = true;
	const prompt = new f.UserMessageComponent(`[notes.txt](${target})`, f.style);
	f.mount(prompt);
	assert.match(f.transcript(), /example\.invalid/);
	assert.match(f.hover(), /example\.invalid/);
	f.style.showLinkUrls = false;
	prompt.invalidate();
	assert.doesNotMatch(f.paint(), /example\.invalid/, "no one-frame flash from the old overlay");
	assert.doesNotMatch(f.transcript(), /example\.invalid/);
	const fresh = f.hover();
	assert.match(fresh, /notes\.txt/);
	assert.doesNotMatch(fresh, /example\.invalid/);
});

test("a pending hover cannot use invalidated output or recover the original from an empty transform", async t => {
	const f = await fixture(t, true);
	let result = "safe";
	const prompt = new f.UserMessageComponent(raw, f.style, 1, [() => result]);
	f.mount(prompt);
	f.enter();
	result = "";
	prompt.invalidate();
	t.mock.timers.tick(160);
	assert.equal(f.tui.hasOverlay(), false);
	assert.doesNotMatch(f.paint(), /DEMO42|example\.invalid|safe/);
	assert.doesNotMatch(f.hover(), /DEMO42|example\.invalid|safe/);
	assert.equal(f.tui.hasOverlay(), false);
	result = "visible-again";
	prompt.invalidate();
	f.paint();
	assert.match(f.hover(), /visible-again/);
});

test("same-row replacement does not inherit a previously visible preview", async t => {
	const f = await fixture(t);
	f.mount(new f.UserMessageComponent("before"));
	assert.match(f.hover(), /before/);
	f.document.children[0] = new f.UserMessageComponent("before", f.style, 1, [() => "after"]);
	assert.doesNotMatch(f.paint(), /before/);
	f.paint();
	assert.match(f.hover(), /after/);
});

test("terminal graphics, concealed text and selection metadata cannot become plain text", async t => {
	const f = await fixture(t);
	const { markWrapLines } = await import("../../mpep/shared/selection/markers.ts");
	const [marked] = markWrapLines(["label"], "hidden-copy");
	const style = {
		...f.style,
		link: () => marked + "\x1b[8mhidden-style\x1b[28m" + "\x1b_Ga=T;hidden-image\x1b\\",
	};
	f.mount(new f.UserMessageComponent(raw, style, 1, [() => masked]));
	assert.match(f.transcript(), /label/);
	const preview = f.hover();
	assert.match(preview, /MASKED label/);
	assert.doesNotMatch(preview, /DEMO42|hidden-|internal|example\.invalid/);
});

test("only the mounted paint is usable, even when Markdown was rendered separately", async t => {
	const f = await fixture(t);
	let result = "before";
	const prompt = new f.UserMessageComponent(raw, f.style, 1, [() => result]);
	f.mount(prompt);
	f.enter();
	result = "after";
	prompt.invalidate();
	// Measuring a Markdown child is not a committed user message.
	prompt.children[0].render(40);
	t.mock.timers.tick(160);
	assert.equal(f.tui.hasOverlay(), false);
	f.paint();
	Reflect.set(prompt.children[0], "cachedTokens", undefined);
	assert.match(f.hover(), /after/);
	assert.doesNotMatch(f.screen().join(""), /before|DEMO42|example\.invalid/);
});

test("measuring the entire prompt separately cannot revalidate its previous screen rows", async t => {
	const f = await fixture(t);
	let result = "previous-mask";
	const prompt = new f.UserMessageComponent(raw, f.style, 1, [() => result]);
	f.mount(prompt);
	f.enter();
	result = "current-mask";
	prompt.invalidate();
	prompt.render(40);
	t.mock.timers.tick(160);
	assert.equal(f.tui.hasOverlay(), false);
	f.paint();
	assert.match(f.hover(), /current-mask/);
});

test("skill-only turns keep the visible header but never preview the skill body", async t => {
	const f = await fixture(t);
	const { SkillInvocationMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const skill = new SkillInvocationMessageComponent({
		name: "demo-skill-with-a-long-title",
		location: "hidden-location",
		content: "hidden-body",
		userMessage: undefined,
	});
	f.mount(skill);
	for (const [columns, expanded] of [[72, false], [72, true], [22, false], [22, true]] as const) {
		f.terminal.columns = columns;
		skill.setExpanded(expanded);
		f.paint();
		f.paint();
		const preview = f.hover();
		assert.match(preview, /\[skill\]/);
		assert.match(preview, /demo-skill/);
		assert.match(preview, /title/);
		assert.doesNotMatch(preview, /hidden-|to expand|ctrl\+o/i);
	}
});

test("a stale Markdown token cache cannot supply missing display text", async t => {
	const f = await fixture(t);
	const prompt = new f.UserMessageComponent(raw, f.style, 1, [() => "shown"]);
	f.mount(prompt);
	const markdown = prompt.children[0];
	Reflect.set(markdown, "cachedTokens", new WeakRef({ source: "hidden-token" }));
	const text = f.hover();
	assert.match(text, /shown/);
	assert.doesNotMatch(text, /DEMO42|example\.invalid|hidden-token/);
	Reflect.set(markdown, "cachedLines", undefined);
	assert.doesNotMatch(f.paint(), /DEMO42|example\.invalid|hidden-token/);
});

test("ordinary long prompts keep preview-width wrapping and the eight-row cutoff", async t => {
	const f = await fixture(t);
	const line = "123456789".repeat(6);
	f.mount(new f.UserMessageComponent(line.repeat(9)));
	const screen = f.hover();
	assert.equal(screen.split(line).length - 1, 7);
	assert.ok(screen.includes(line.slice(0, -3) + "..."));
});
