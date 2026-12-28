import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Editor,
	getCapabilities,
	hyperlink,
	Markdown,
	ScrollView,
	setCapabilities,
	stripTerminalSequences,
	Text,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
} from "@earendil-works/pi-tui";
import { resolve } from "import-meta-resolve";
import { theme } from "../shared/transcript-fixture.ts";
import { readingProvider } from "../../mpep/shared/reading/targets.ts";
import { MemoryTerminal } from "./terminal.ts";

// Initialize Pi only after the transcript fixture has isolated its profile.
const agent = resolve("@earendil-works/pi-coding-agent", import.meta.url);
const { createEventBus, createExtensionRuntime, ExtensionRunner, InteractiveMode, UserMessageComponent } =
	await import("@earendil-works/pi-coding-agent");
const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", agent).href);
const { createInteractiveTuiReference } = await import(new URL("./modes/interactive/tui-renderer.js", agent).href);
const { default: navigator } = await import("../../mpep/turn-navigator/index.ts");
const { default: paths } = await import("../../mpep/path-links/index.ts");
const url = "https://example.invalid/lifecycle";
const source = "./path-links/paths.ts:12:4";

type RunnerArgs = ConstructorParameters<typeof ExtensionRunner>;

async function sdk(t: TestContext, reuse?: RunnerArgs[0]) {
	const bus = createEventBus();
	const runtime = createExtensionRuntime();
	const extensions = reuse ?? await Promise.all(
		[navigator, paths].map(factory => loadExtensionFromFactory(factory, ".", bus, runtime)),
	);
	// Pi creates a fresh registry facade per runner, even with shared handlers.
	const runner = new ExtensionRunner(
		extensions,
		runtime,
		".",
		{ getCwd: () => "." } as RunnerArgs[3],
		{} as RunnerArgs[4],
	);
	const errors: string[] = [];
	runner.onError(error => errors.push(error.stack ?? error.error));
	const [transform] = runner.getMarkdownTransformers();
	assert.ok(transform);
	let closed = false;
	async function close(reason: "reload" | "quit" = "quit") {
		if (closed) return;
		closed = true;
		await runner.emit({ type: "session_shutdown", reason });
		runner.invalidate();
		assert.deepEqual(errors, []);
	}
	t.after(() => close());
	return {
		close,
		extensions,
		async start(ui?: ExtensionUIContext, reason: "reload" | "startup" = "startup") {
			runner.setUIContext(ui, ui ? "tui" : "print");
			await runner.emit({ type: "session_start", reason });
			assert.deepEqual(errors, []);
		},
		markdown(text = source, messageType: "user" | "assistant" | "assistant-thinking" = "assistant") {
			return transform(text, { messageType, availableWidth: 72, isStreaming: false });
		},
	};
}

function screen(t: TestContext) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, hyperlinks: true, images: null });
	const terminal = new MemoryTerminal(72, 12);
	const opened: string[] = [];
	const copied: string[] = [];
	const openUrl = (href: string) => opened.push(href);
	const fullscreen = () => new TuiAltScreen(terminal, false, undefined, {
		openUrl,
		copyOnSelect: false,
		copySelection: async value => { copied.push(value); return true; },
	});
	const document = new Container();
	document.addChild(new UserMessageComponent("first"));
	// Only this synthetic web link can receive clicks. Private targets are tested as strings.
	document.addChild(new Text(hyperlink("example", url), 0, 0));
	const scroll = new ScrollView(document, { primary: true, scrollbar: "hidden" });
	const root = new VStack([{ component: scroll, basis: 0, grow: 1 }]);
	let tui = fullscreen();
	let renderer: TUI = tui;
	tui.setLayoutRoot(root);
	tui.start();
	t.after(() => {
		renderer.stop({ preserveScreen: true });
		setCapabilities(capabilities);
	});

	function bridge(reference = createInteractiveTuiReference(() => renderer)) {
		const host = {
			ui: reference,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			renderWidgets() {},
		};
		const setWidget = Reflect.get(InteractiveMode.prototype, "setExtensionWidget").bind(host);
		return { theme, notify: assert.fail, setWidget } as unknown as ExtensionUIContext;
	}
	function paint() {
		tui.renderNow();
		tui.renderNow(); // The rail follows the transcript frame.
		return tui.getScreenLines().map(stripTerminalSequences);
	}
	function hooks() {
		return {
			rail: root.children[0],
			opener: Reflect.get(tui, "openUrl"),
			editor: Editor.prototype.render,
			markdown: Reflect.get(Markdown.prototype, "renderInlineTokens"),
			layout: TuiAltScreen.prototype.setLayoutRoot,
		};
	}
	function unchanged(expected: ReturnType<typeof hooks>) {
		const actual = hooks();
		const changed = Object.entries(expected).filter(([key, value]) => Reflect.get(actual, key) !== value);
		assert.deepEqual(changed.map(([key]) => key), [], "unexpected hook replacement");
	}
	const original = hooks();
	function attached() {
		assert.equal(paint().filter(line => line.endsWith("═")).length, 1, "one painted rail");
		assert.notEqual(Reflect.get(tui, "openUrl"), openUrl);
		return hooks();
	}
	async function interact() {
		const y = paint().findIndex(line => line.startsWith("example"));
		assert.ok(y >= 0);
		const preview = t.mock.method(tui, "showOverlay");
		terminal.input!(`\x1b[<35;2;${y + 1}M`);
		t.mock.timers.tick(160);
		assert.equal(preview.mock.callCount(), 1, "one hover listener");
		assert.equal(paint().filter(line => line.includes(url)).length, 1);
		terminal.input!("\x1b[<35;12;1M");
		assert.equal(tui.hasOverlay(), false);
		terminal.click(1, y);
		terminal.drag(0, y, 4);
		await tui.copyActiveSelectionToClipboard();
		assert.deepEqual(copied, [url]);
		assert.deepEqual(opened, [url]);
	}
	return {
		bridge, unchanged, attached, interact,
		reference: (): TUI => createInteractiveTuiReference(() => renderer),
		invokeLate(factory: (tui: TUI) => void) { factory(renderer); },
		released() { unchanged(original); },
		regular() {
			tui.stop({ preserveScreen: true });
			tui.setLayoutRoot(undefined);
			assert.equal(root.children[0], scroll);
			assert.equal(Reflect.get(tui, "openUrl"), openUrl);
			renderer = new TuiMainScreen(terminal);
		},
		fullscreen() {
			renderer = tui = fullscreen();
			tui.setLayoutRoot(root);
			tui.start();
		},
	};
}

for (const shared of [false, true]) {
	const kind = shared ? "shared handlers" : "independent factories";
	test(`a headless SDK cannot retire a live rail or path hooks (${kind})`, async t => {
		const view = screen(t);
		const live = await sdk(t);
		await live.start(view.bridge());
		const hooks = view.attached();
		const other = await sdk(t, shared ? live.extensions : undefined);
		view.unchanged(hooks);
		await other.start();
		view.unchanged(hooks);
		await other.close();
		view.unchanged(hooks);
		view.attached();
		assert.match(live.markdown(), /mpep-path:/);
		await view.interact();
		await live.close();
		view.released();
	});

	test(`a late shutdown cannot remove a replacement on the same renderer (${kind})`, async t => {
		const view = screen(t);
		const old = await sdk(t);
		await old.start(view.bridge());
		view.attached();
		const next = await sdk(t, shared ? old.extensions : undefined);
		await next.start(view.bridge(), "reload");
		const hooks = view.attached();
		await old.close("reload");
		view.unchanged(hooks);
		view.attached();
		if (!shared) assert.equal(old.markdown(url), url);
		assert.match(next.markdown(), /mpep-path:/);
		await view.interact();
		await next.close();
		view.released();
	});
}

test("a missing or delayed widget mount is not a terminal handoff", async t => {
	const view = screen(t);
	const live = await sdk(t);
	await live.start(view.bridge());
	const hooks = view.attached();
	const delayed: ((tui: TUI) => void)[] = [];
	const other = await sdk(t);
	await other.start({
		...view.bridge(),
		setWidget(_id: string, factory?: (tui: TUI) => void) {
			if (factory) delayed.push(factory);
		},
	} as ExtensionUIContext);
	assert.equal(delayed.length, 2);
	for (const factory of delayed) view.invokeLate(factory);
	assert.equal(other.markdown(), source);
	await other.close();
	view.unchanged(hooks);
	await view.interact();
	await live.close();
	view.released();
});

test("a headless runner that started first cannot close a later shared-handler UI", async t => {
	const view = screen(t);
	const first = await sdk(t);
	await first.start();
	const live = await sdk(t, first.extensions);
	await live.start(view.bridge());
	const hooks = view.attached();
	await first.close();
	view.unchanged(hooks);
	assert.match(live.markdown(), /mpep-path:/);
	await view.interact();
	await live.close();
	view.released();
});

test("a regular-mode mount follows its terminal through repeated fullscreen switches", async t => {
	const view = screen(t);
	view.regular();
	const live = await sdk(t);
	await live.start(view.bridge());
	const message = new UserMessageComponent(`${url} [Guide](${url})`, undefined, 0, [
		text => live.markdown(text, "user"),
	]);
	function visible() {
		// Pi reuses the message tree and invalidates it on renderer changes.
		message.invalidate();
		return message.render(72).map(stripTerminalSequences).join("").trim();
	}
	assert.equal(live.markdown(), source);
	assert.equal(visible(), `${url} Guide`);
	view.fullscreen();
	view.attached();
	assert.equal(visible(), "lifecycle Guide");
	await live.start(view.bridge());
	view.attached();
	view.regular();
	assert.equal(live.markdown(), source);
	assert.equal(visible(), `${url} Guide`);
	view.fullscreen();
	view.attached();
	assert.equal(visible(), "lifecycle Guide");
	await view.interact();
	await live.close();
	view.released();
});

test("reading provider belongs to the stable widget reference, not a retired renderer or runner", async t => {
	const view = screen(t);
	const tui = view.reference();
	const live = await sdk(t);
	await live.start(view.bridge(tui));
	const provider = readingProvider(tui, "path-links");
	assert.ok(provider);
	assert.equal(readingProvider(tui.valueOf() as TUI, "path-links"), undefined);
	const block = {
		component: new Text("guide"), document: new Container(), visit: {}, width: 71,
		lines: [hyperlink("Guide", url)],
	};
	const old = provider({ ...block, mode: "fullscreen" })?.targets?.[0];
	assert.ok(old && old.current());
	view.regular();
	assert.equal(old.current(), false);
	assert.equal(readingProvider(tui, "path-links"), provider);
	const regular = provider({ ...block, mode: "regular" })?.targets?.[0];
	assert.ok(regular && regular.current());
	const next = await sdk(t);
	await next.start(view.bridge(tui), "reload");
	const replacement = readingProvider(tui, "path-links");
	assert.ok(replacement && replacement !== provider);
	assert.equal(regular.current(), false);
	await live.close("reload");
	assert.equal(readingProvider(tui, "path-links"), replacement);
	await next.close();
	assert.equal(readingProvider(tui, "path-links"), undefined);
});

test("headless first, ordinary rebind, renderer switch and orderly reload", async t => {
	const view = screen(t);
	const other = await sdk(t);
	await other.start();
	view.released();
	assert.equal(other.markdown(), source);
	assert.match(other.markdown(url), /\[lifecycle\]/);
	const live = await sdk(t);
	await live.start(view.bridge());
	await other.close();
	view.attached();
	setCapabilities({ ...getCapabilities(), hyperlinks: false });
	assert.equal(live.markdown(), source);
	setCapabilities({ ...getCapabilities(), hyperlinks: true });
	assert.equal(live.markdown(source, "assistant-thinking"), source);
	assert.match(live.markdown(source, "user"), /mpep-path:/);
	await live.start();
	view.released();
	await live.start(view.bridge());
	view.attached();
	view.regular();
	assert.equal(live.markdown(), source);
	view.fullscreen();
	view.attached();
	assert.match(live.markdown(), /mpep-path:/);
	await live.close("reload");
	view.released();
	assert.equal(live.markdown(url), url);
	const next = await sdk(t);
	await next.start(view.bridge(), "reload");
	view.attached();
	await view.interact();
	await next.close();
	view.released();
});
