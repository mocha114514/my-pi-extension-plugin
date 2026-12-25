import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext, MarkdownTransformer } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

// Exercise only the presentation seam here. No extension factory, main
// request or side lease is needed to replace a renderer or rebuild a row.
test("BTW4: live Pi presentation follows row replacement, selection preferences and the host copy sink", async t => {
	const { transcriptFixture } = await import("../../shared/transcript-fixture.ts");
	const { getMarkdownTheme, InteractiveMode, UserMessageComponent } = await import("@earendil-works/pi-coding-agent");
	const { Container } = await import("@earendil-works/pi-tui");
	const { services } = await import("../../../mpep/btw/host/services.ts");
	const f = transcriptFixture();
	t.after(() => f.tui.stop());

	// Use Pi's actual named-widget registration and disposal, without starting
	// the interactive CLI. The only clipboard implementation is a local sink.
	const mode = Object.create(InteractiveMode.prototype);
	Object.assign(mode, {
		ui: f.tui,
		widgetContainerAbove: f.widgetsAbove,
		widgetContainerBelow: new Container(),
		extensionWidgetsAbove: new Map(),
		extensionWidgetsBelow: new Map(),
	});
	const copied: string[] = [];
	Reflect.set(f.tui, "copySelection", async (text: string) => {
		copied.push(text);
		return text === "selected" ? true : "synthetic failure";
	});
	const ui = mode.createExtensionUIContext();
	const display = services({ ui } as ExtensionContext);
	assert.equal(mode.extensionWidgetsAbove.size, 0);
	assert.equal(mode.extensionWidgetsBelow.size, 0);
	assert.equal(display.copyOnSelect, false);
	f.tui.setCopyOnSelect(true);
	assert.equal(display.copyOnSelect, true);
	assert.equal(await display.copy("selected"), true);
	assert.equal(await display.copy("other"), false);
	assert.deepEqual(copied, ["selected", "other"]);

	const theme = { ...getMarkdownTheme(), codeBlockIndent: "   ", showLinkUrls: false };
	const pipeline: MarkdownTransformer[] = [text => text.toUpperCase(), text => `${text}!`];
	const row = new UserMessageComponent("synthetic", theme, 1, pipeline);
	f.chat.addChild(row);
	assert.equal(display.markdownTheme?.(), theme);
	assert.equal(display.transformers, pipeline);
	f.chat.clear();
	assert.equal(display.transformers, undefined);
	assert.notEqual(display.markdownTheme?.(), theme);
	const next: MarkdownTransformer[] = [text => text];
	f.chat.addChild(new UserMessageComponent("replacement", getMarkdownTheme(), 1, next));
	assert.equal(display.transformers, next);
});
