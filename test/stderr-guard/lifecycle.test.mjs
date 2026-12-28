import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import * as decoder from "node:string_decoder";
import test from "node:test";
import { createContext, Script } from "node:vm";
import { createJiti } from "jiti";

process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const pi = await import("@earendil-works/pi-coding-agent");
const ai = await import("@earendil-works/pi-ai");
const { Agent } = await import("@earendil-works/pi-agent-core");
const tuiLib = await import("@earendil-works/pi-tui");
const { createInteractiveTuiReference } = await import(new URL(
	"./modes/interactive/tui-renderer.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
).href);

// Cache only compiled code. Each test gets its own global patch slot, modules,
// fake clock and writer. Never replace the host process's write method.
const jiti = createJiti(import.meta.url, { fsCache: false });
const scripts = new Map();
function fixture({ sdkCleanup = true } = {}) {
	// Observe registrations without replacing Pi's real disposal broadcast.
	// An empty module exercises the original passive paths on older hosts.
	const cleanups = new Set();
	const resources = sdkCleanup ? {
		registerSessionResourceCleanup(callback) {
			const unregister = ai.registerSessionResourceCleanup(callback);
			cleanups.add(callback);
			return () => {
				cleanups.delete(callback);
				unregister();
			};
		},
	} : {};
	const forwarded = [];
	function original(...args) {
		forwarded.push({ receiver: this, args });
		const callback = args.at(-1);
		if (typeof callback === "function") callback(null);
		return false;
	}
	const stderr = { isTTY: true, write: original };
	const timers = new Set();
	const context = createContext({
		process: { stderr, nextTick: (callback, result) => queueMicrotask(() => callback(result)) },
		Uint8Array,
		setInterval(callback) {
			const timer = { callback, unref() {} };
			timers.add(timer);
			return timer;
		},
		clearInterval: timer => timers.delete(timer),
	});
	let enabled = true;
	const modules = new Map([
		["node:string_decoder", decoder],
		["@earendil-works/pi-ai", resources],
		["@earendil-works/pi-tui", tuiLib],
		["@earendil-works/pi-coding-agent", { CustomEditor: pi.CustomEditor, copyToClipboard: assert.fail }],
		["../manager/preferences.ts", { isPluginEnabled: () => enabled }],
		["../shared/i18n/index.ts", { t: key => key, getLocale: () => "en-US" }],
	]);
	// Resolve relative imports from the requesting module, so the bridge and the
	// tests exercise the same isolated popup registry, hint setting and router.
	function load(id, directory = "stderr-guard") {
		if (modules.has(id)) return modules.get(id);
		const file = posix.join(directory, id);
		if (modules.has(file)) return modules.get(file);
		if (file.startsWith("shared/")) {
			assert.match(file, /^shared\/(?:editor\/border|exclusive-popup|interaction\/[a-z-]+|panel-frame|rendered-child-layout)\.ts$/);
		} else {
			assert.match(file, /^stderr-guard\/[a-z-]+\.ts$/);
		}
		if (!scripts.has(file)) {
			const source = readFileSync(new URL(`../../mpep/${file}`, import.meta.url), "utf8");
			const code = jiti.transform({ source, filename: file, ts: true });
			scripts.set(file, new Script(`(function (exports, require) {${code}\n})`, { filename: file }));
		}
		const exports = {};
		modules.set(file, exports);
		scripts.get(file).runInContext(context)(exports, child => load(child, posix.dirname(file)));
		return exports;
	}
	const register = load("./index.ts").default;
	function factory(active = true) {
		enabled = active;
		const handlers = new Map();
		const commands = new Map();
		register({
			on: (type, handler) => handlers.set(type, [handler]),
			registerCommand: (name, command) => commands.set(name, command),
		});
		return { path: "<synthetic>", handlers, commands, tools: new Map(), flags: new Map(), shortcuts: new Map() };
	}
	return {
		factory, stderr, original, forwarded, timers, cleanups,
		popups: load("../shared/exclusive-popup.ts"),
		hints: load("../shared/interaction/hints.ts"),
		shortcuts: load("../shared/interaction/shortcuts.ts"),
	};
}

// Exercise Pi's widget replacement and disposal without starting a terminal.
function screen(reference) {
	const calls = [];
	const visible = new Map();
	const tui = reference ?? {
		get terminal() { calls.push("terminal"); return { rows: 18, columns: 80 }; },
		get ownsTerminal() { calls.push("ownsTerminal"); return true; },
		stopped: false,
		requestRender() { calls.push("render"); },
		showOverlay(component, { anchor }) {
			calls.push(anchor);
			visible.set(component, anchor);
			return { hide() { calls.push("hide"); visible.delete(component); } };
		},
	};
	const widgets = { ui: tui, extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(), renderWidgets() {} };
	const listeners = new Set();
	const ui = {
		theme: { fg: (_, text) => text },
		onTerminalInput(listener) {
			listeners.add(listener);
			const off = tui.addInputListener?.(listener);
			return () => {
				listeners.delete(listener);
				off?.();
			};
		},
		notify: text => calls.push(text),
		setWidget: (...args) => pi.InteractiveMode.prototype.setExtensionWidget.apply(widgets, args),
	};
	const find = anchor => [...visible].find(([, position]) => position === anchor)?.[0];
	return {
		ui, tui, calls, listeners,
		toast: () => find("top-right"),
		modal: () => find("center"),
		widget: () => widgets.extensionWidgetsBelow.values().next().value,
		clear: () => pi.InteractiveMode.prototype.clearExtensionWidgets.call(widgets),
	};
}

function makeSession(extension, { cwd, modelRuntime }, options = {}) {
	const runtime = pi.createExtensionRuntime();
	return new pi.AgentSession({
		cwd,
		agent: new Agent({ initialState: { model: undefined, tools: [] } }),
		sessionManager: options.sessionManager ?? pi.SessionManager.inMemory(cwd),
		sessionStartEvent: options.sessionStartEvent,
		settingsManager: pi.SettingsManager.inMemory(),
		modelRuntime,
		baseToolsOverride: {},
		initialActiveToolNames: [],
		resourceLoader: {
			getExtensions: () => ({ extensions: [extension], runtime, errors: [] }),
			getSkills: () => ({ skills: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => "fixture",
			getAppendSystemPrompt: () => [],
			getPrompts: () => ({ prompts: [] }),
		},
	});
}

async function start(t, extension, view = screen(), sessionManager) {
	const services = { cwd: "/synthetic", modelRuntime: { settleCredentialWrites: async () => {} } };
	const session = makeSession(extension, services, { sessionManager });
	const host = new pi.AgentSessionRuntime(session, services, async options => ({
		session: makeSession(extension, services, options), services, diagnostics: [],
	}));
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await host.dispose();
	};
	t.after(close);
	const bind = (target, mode = "tui") => host.session.bindExtensions({ mode, uiContext: target.ui });
	await bind(view);
	return {
		view, bind, close, host,
		direct() { closed = true; host.session.dispose(); },
		open: () => extension.commands.get("m-stderr").handler("", host.session.extensionRunner.createContext()),
		next() {
			host.setBeforeSessionInvalidate(view.clear);
			host.setRebindSession(() => bind(view));
			return host.newSession();
		},
	};
}

// Drive Pi's actual overlay compositor and keyboard dispatch without starting a terminal.
function renderer(fullscreen) {
	const terminal = { columns: 84, rows: 18, hideCursor() {}, showCursor() {}, write: assert.fail };
	const tui = fullscreen
		? new tuiLib.TuiAltScreen(terminal, false, undefined, { copyOnSelect: false })
		: new tuiLib.TuiMainScreen(terminal, false);
	tui.requestRender = () => {};
	tui.requestImmediateRender = () => {};
	const keys = [];
	const makeEditor = () => {
		const editor = new pi.CustomEditor(tui, { borderColor: text => text }, { matches: () => false });
		editor.setText("draft");
		editor.handleInput = key => keys.push(key);
		return editor;
	};
	const editor = makeEditor();
	tui.addChild(editor);
	tui.setFocus(editor);
	function paint() {
		const { columns, rows } = terminal;
		tui.compositeOverlays(Array(rows).fill(" ".repeat(columns)), columns, rows);
		return tui.renderedOverlayLayouts.map(layout => layout.height);
	}
	return { tui, editor, makeEditor, keys, paint };
}

const F7 = "\x1b[18~";
const ESC = "\x1b";
const click = { type: "click", button: "left", x: 1, y: 0 };

for (const fullscreen of [false, true]) {
	const mode = fullscreen ? "fullscreen" : "regular";

	test(`${mode}: F7 works before a write and after toast expiry, with one focused log reader`, async t => {
		const { factory, stderr, timers, popups } = fixture();
		const { tui, editor, makeEditor, keys, paint } = renderer(fullscreen);
		tui.ownsTerminal = true;
		const view = screen(tui);
		const active = await start(t, factory(), view);
		const send = key => tui.handleTerminalInput(key);
		assert.equal(view.widget().render(84).length, 0);
		assert.equal(view.listeners.size, 1);
		send(F7);
		assert.match(tui.getFocusedComponent().render(80).join("\n"), /No stderr output/);
		send(ESC);
		assert.equal(tui.getFocusedComponent(), editor);
		assert.equal(popups.hasPopup(tui), false);

		stderr.write(Array.from({ length: 36 }, (_, i) => `row-${i + 1}\n`).join(""));
		assert.deepEqual(paint(), [1]);
		const [timer] = timers;
		for (let second = 0; second < 10; second++) timer.callback();
		assert.deepEqual(paint(), []);
		assert.equal(timers.size, 0);
		send(F7);
		assert.deepEqual(paint(), [14]);
		const modal = tui.getFocusedComponent();
		assert.ok(popups.isPopupRoot(tui, modal));
		const first = () => Number(modal.render(80).join("\n").match(/row-(\d+)/)[1]);
		assert.equal(first(), 26);
		for (const [key, row] of [
			["\x1b[A", 25], ["\x1b[B", 26], ["\x1b[5~", 15],
			["\x1b[H", 1], ["\x1b[6~", 12], ["\x1b[F", 26],
		]) {
			send(key);
			assert.equal(first(), row);
		}
		const wheel = tui.dispatchMouseToOverlay({ type: "wheel", screenX: 40, screenY: 9, wheelDelta: -3 });
		assert.ok(wheel.result?.handled);
		assert.equal(first(), 23);
		tui.setFocus(editor);
		send(F7);
		assert.equal(tui.getFocusedComponent(), modal);
		assert.equal(first(), 23);

		const replacement = makeEditor();
		tui.removeChild(editor);
		tui.addChild(replacement);
		send(F7);
		assert.equal(tui.getFocusedComponent(), replacement);
		assert.deepEqual(paint(), []);
		assert.deepEqual(keys, []);
		send(F7);
		assert.ok(popups.isPopupRoot(tui, tui.getFocusedComponent()));
		await active.close();
		assert.equal(tui.getFocusedComponent(), replacement);
		assert.equal(view.listeners.size, 0);
		assert.equal(popups.hasPopup(tui), false);
		send(F7);
		assert.deepEqual(keys, [F7]);
	});

	test(`${mode}: the live badge follows preference and availability without changing its click target`, async t => {
		const { factory, stderr, hints, popups } = fixture();
		const { tui, editor, paint } = renderer(fullscreen);
		tui.ownsTerminal = true;
		await start(t, factory(), screen(tui));
		stderr.write("badge\n");
		const badge = show => {
			assert.deepEqual(paint(), [1]);
			const [{ entry, width }] = tui.renderedOverlayLayouts;
			const text = entry.component.render(84)[0];
			assert.equal(text.includes("F7"), show);
			assert.equal(tuiLib.visibleWidth(text), width);
			return entry.component;
		};
		const toast = badge(!fullscreen);
		hints.setShortcutHintMode("never");
		assert.equal(badge(false), toast);
		hints.setShortcutHintMode("always");
		assert.equal(badge(true), toast);
		editor.isShowingAutocomplete = () => true;
		tui.handleTerminalInput(F7);
		assert.equal(badge(false), toast);
		editor.isShowingAutocomplete = () => false;
		hints.setShortcutHintMode("auto");
		assert.equal(badge(!fullscreen), toast);

		const hit = (layout, offset) => tui.dispatchMouseToOverlay({
			type: "click", button: "left", screenX: layout.col + offset, screenY: layout.row,
		});
		const [label] = tui.renderedOverlayLayouts;
		assert.equal(hit(label, label.width).hit, false);
		assert.ok(hit(label, label.width - 1).result?.handled);
		assert.deepEqual(paint(), [14]);
		assert.ok(popups.isPopupRoot(tui, tui.getFocusedComponent()));
		const [panel] = tui.renderedOverlayLayouts;
		assert.ok(hit(panel, panel.width - 2).result?.handled);
		assert.equal(tui.getFocusedComponent(), editor);
		assert.equal(popups.hasPopup(tui), false);
	});

	test(`${mode}: F7 and a delayed toast click leave approvals and nested input alone`, async t => {
		const { factory, stderr, popups, hints, shortcuts } = fixture();
		const { tui, editor, paint } = renderer(fullscreen);
		tui.ownsTerminal = true;
		const view = screen(tui);
		const active = await start(t, factory(), view);
		hints.setShortcutHintMode("always");
		stderr.write("unread\n");
		paint();
		const toast = tui.renderedOverlayLayouts[0].entry.component;
		const received = [];
		const input = { render: () => ["dialog"], invalidate() {}, handleInput: key => received.push(key) };
		toast.handleMouse({ ...click, type: "press" });
		const approval = tui.showOverlay(input);
		tui.handleTerminalInput(F7);
		assert.doesNotMatch(toast.render(84)[0], /F7/);
		tui.setFocus(editor);
		await active.open();
		assert.doesNotMatch(toast.render(84)[0], /F7/);
		approval.hide();
		toast.handleMouse({ ...click, type: "release" });
		assert.deepEqual(paint(), [1]);

		const root = { render: () => ["peer"], invalidate() {} };
		const visit = popups.claimPopup(tui, root, () => {
			handle.hide();
			visit.release();
		});
		const handle = tui.showOverlay(root);
		const peer = shortcuts.registerInteraction(tui, view.ui, "list", {
			getEditor: () => editor,
			getPanel: () => root,
			allowSwitch: () => true,
			onKey: () => false,
		});
		t.after(() => peer.dispose());
		assert.equal(view.listeners.size, 1);
		visit.include(input);
		const child = tui.showOverlay(input);
		tui.handleTerminalInput(F7);
		toast.handleMouse({ ...click, type: "press" });
		toast.handleMouse(click);
		assert.equal(tui.getFocusedComponent(), input);
		assert.deepEqual(received, [F7, F7]);
		child.hide();
		tui.handleTerminalInput(F7);
		assert.deepEqual(paint(), [14]);
		assert.ok(popups.isPopupRoot(tui, tui.getFocusedComponent()));
		peer.dispose();
		view.clear();
		assert.equal(view.listeners.size, 0);
		assert.equal(popups.hasPopup(tui), false);
		assert.equal(tui.getFocusedComponent(), editor);
	});

	for (const via of ["command", "click"]) {
		test(`${mode}: opening logs by ${via} retires the badge and starts a fresh count after clear`, async t => {
			const { factory, stderr, timers } = fixture();
			const { tui, editor, paint } = renderer(fullscreen);
			tui.ownsTerminal = true;
			const active = await start(t, factory(), screen(tui));
			stderr.write("first\nsecond\n");
			assert.deepEqual(paint(), [1]);
			const [{ entry, col, row }] = tui.renderedOverlayLayouts;
			assert.match(entry.component.render(80)[0], /2 logs/);
			assert.equal(tui.getFocusedComponent(), editor);

			if (via === "command") await active.open();
			else {
				const hit = tui.dispatchMouseToOverlay({ type: "click", button: "left", screenX: col, screenY: row });
				assert.ok(hit.result?.handled);
			}
			assert.deepEqual(paint(), [14]);
			assert.equal(timers.size, 0);
			const modal = tui.getFocusedComponent();
			stderr.write("while-reading\n");
			const rows = modal.render(80).join("\n");
			assert.deepEqual(rows.match(/first|second|while-reading/g), ["first", "second", "while-reading"]);
			tui.handleTerminalInput("x");
			assert.doesNotMatch(modal.render(80).join("\n"), /first|second|while-reading/);
			tui.handleTerminalInput("q");
			assert.equal(tui.hasOverlayEntries, false);
			assert.equal(tui.getFocusedComponent(), editor);

			stderr.write("fresh\n");
			assert.deepEqual(paint(), [1]);
			const fresh = tui.renderedOverlayLayouts[0].entry.component;
			assert.doesNotMatch(fresh.render(80)[0], /logs/);
			stderr.write("another\n");
			assert.match(fresh.render(80)[0], /2 logs/);
		});
	}

	for (const path of ["new", "direct"]) {
		test(`${mode}: ${path} replacement restores input and leaves no zero-height log overlay`, async t => {
			const { factory, stderr, original } = fixture();
			const { tui, editor, keys, paint } = renderer(fullscreen);
			const view = screen(tui);
			let active = await start(t, factory(), view);
			await active.open();
			assert.deepEqual(paint(), [14]);
			assert.equal(tui.isOverlayFocused(), true);
			tui.handleTerminalInput("m");
			assert.deepEqual(keys, []);

			if (path === "direct") {
				active.direct();
				active = await start(t, factory(), view);
			} else {
				assert.equal((await active.next()).cancelled, false);
			}
			const heights = paint();
			tui.handleTerminalInput("z");
			assert.deepEqual({ heights, depth: tui.overlayStack.length, keys }, { heights: [], depth: 0, keys: ["z"] });
			assert.equal(tui.getFocusedComponent(), editor);

			await active.open();
			assert.deepEqual(paint(), [14]);
			tui.handleTerminalInput("q");
			tui.handleTerminalInput("y");
			assert.deepEqual(keys, ["z", "y"]);
			assert.equal(tui.overlayStack.length, 0);
			assert.equal(view.listeners.size, 1);
			tui.handleTerminalInput(F7);
			assert.deepEqual(paint(), [14]);
			await active.close();
			assert.equal(view.listeners.size, 0);
			assert.equal(tui.overlayStack.length, 0);
			assert.equal(tui.getFocusedComponent(), editor);
			assert.equal(stderr.write, original);
		});
	}

	test(`${mode}: fresh bridges on one renderer preserve other live modals and their focus chain`, async t => {
		const { factory, stderr } = fixture();
		const { tui, editor, keys, paint } = renderer(fullscreen);
		// Separate widget maps and Pi proxies, but one real overlay stack.
		const attach = () => start(t, factory(), screen(createInteractiveTuiReference(() => tui)));
		const a = await attach();
		await a.open();
		const b = await attach();
		await b.open();
		assert.deepEqual(paint(), [14, 14]);
		const later = tui.getFocusedComponent();
		const foreignKeys = [];
		const foreign = tui.showOverlay({
			render: () => ["other"], invalidate() {}, handleInput: key => foreignKeys.push(key),
		});
		a.direct();
		const c = await attach();
		const patch = stderr.write;
		a.view.clear();
		assert.equal(stderr.write, patch);
		assert.deepEqual(paint(), [14, 1]);
		assert.equal(tui.overlayStack.length, 2);
		tui.handleTerminalInput("z");
		assert.deepEqual(foreignKeys, ["z"]);
		foreign.hide();
		assert.equal(tui.getFocusedComponent(), later);
		tui.handleTerminalInput("q");
		assert.equal(tui.getFocusedComponent(), editor);
		tui.handleTerminalInput("y");
		assert.deepEqual(keys, ["y"]);
		await c.close();
	});
}

test("F7 declines a conflict or failed mount without losing the badge, focus or the next attempt", async t => {
	const { factory, stderr, popups, timers } = fixture();
	const { tui, editor, keys, paint } = renderer(false);
	tui.ownsTerminal = true;
	const view = screen(tui);
	const active = await start(t, factory(), view);
	stderr.write("pending\n");
	const before = tuiLib.getKeybindings();
	const bindings = new tuiLib.KeybindingsManager(tuiLib.TUI_KEYBINDINGS);
	tuiLib.setKeybindings(bindings);
	t.after(() => tuiLib.setKeybindings(before));
	bindings.setUserBindings({ "tui.select.down": "f7" });
	assert.deepEqual(paint(), [1]);
	const toast = tui.renderedOverlayLayouts[0].entry.component;
	assert.doesNotMatch(toast.render(84)[0], /F7/);
	tui.handleTerminalInput(F7);
	bindings.setUserBindings({});
	assert.match(toast.render(84)[0], /F7/);

	const show = tui.showOverlay;
	tui.showOverlay = () => { throw new Error("mount failed"); };
	tui.handleTerminalInput(F7);
	tui.showOverlay = show;
	assert.deepEqual(keys, [F7, F7]);
	assert.equal(popups.hasPopup(tui), false);
	assert.equal(tui.getFocusedComponent(), editor);
	assert.deepEqual(paint(), [1]);
	assert.equal(timers.size, 1);
	tui.handleTerminalInput(F7);
	assert.deepEqual(paint(), [14]);
	assert.equal(timers.size, 0);
	active.direct();
	assert.equal(view.listeners.size, 0);
	assert.equal(popups.hasPopup(tui), false);
});

test("a shared Pi reference is not proof of renderer identity", async t => {
	const { factory } = fixture();
	const first = renderer(false);
	const second = renderer(true);
	let current = first.tui;
	const view = screen(createInteractiveTuiReference(() => current));
	const a = await start(t, factory(), view);
	await a.open();
	const old = first.tui.getFocusedComponent();
	a.direct();
	assert.deepEqual(first.paint(), [0]); // The stale component has already detached locally.
	current = second.tui;
	const b = await start(t, factory(), view);
	await b.open();
	assert.deepEqual(second.paint(), [14]);
	assert.equal(first.tui.overlayStack.length, 1);
	assert.equal(first.tui.getFocusedComponent(), old);
	await b.close();
	const c = await start(t, factory(), screen(first.tui));
	assert.equal(first.tui.overlayStack.length, 0);
	assert.equal(first.tui.getFocusedComponent(), first.editor);
	await c.close();
});

const content = view => view.modal().render(80).join("\n");

for (const shared of [false, true]) {
	test(`older shutdown preserves the new patch and modal (${shared ? "shared" : "distinct"} factory)`, async t => {
		const { factory, stderr, original } = fixture();
		const extension = factory();
		const a = await start(t, extension);
		const b = await start(t, shared ? extension : factory());
		await b.open();
		const modal = b.view.modal();
		assert.ok(modal);
		await a.close();
		assert.equal(stderr.write("new\n"), true);
		assert.equal(b.view.modal(), modal);
		assert.match(content(b.view), /new/);
		await b.close();
		assert.equal(stderr.write, original);
	});
}

test("shared entry keeps each runner's history and never resumes the older patch", async t => {
	const { factory, stderr, original } = fixture();
	const extension = factory();
	const a = await start(t, extension);
	stderr.write("only-a\n");
	const b = await start(t, extension);
	stderr.write("only-b\n");
	const unread = b.view.toast();
	assert.ok(unread);
	await a.open();
	stderr.write("second-b\n");
	assert.equal(b.view.toast(), unread);
	assert.match(unread.render(80)[0], /2 logs/);
	await b.open();
	assert.equal(b.view.toast(), undefined);
	assert.match(content(a.view), /only-a/);
	assert.doesNotMatch(content(a.view), /only-b/);
	assert.match(content(b.view), /only-b/);
	assert.doesNotMatch(content(b.view), /only-a/);
	await b.close();
	assert.equal(stderr.write, original);
	assert.equal(stderr.write("unclaimed"), false);
	assert.match(content(a.view), /only-a/);
});

test("rebind resets history and ignores delayed widget factories and disposal", async t => {
	const { factory, stderr, original } = fixture();
	const first = screen();
	let oldFactory;
	const mount = first.ui.setWidget;
	first.ui.setWidget = (key, create, opts) => {
		oldFactory = create;
		mount(key, create, opts);
	};
	const a = await start(t, factory(), first);
	stderr.write("before-rebind\n");
	await a.open();
	const next = screen();
	await a.bind(next);
	assert.equal(first.modal(), undefined);
	assert.equal(first.toast(), undefined);
	await a.open();
	const patch = stderr.write;
	first.clear();
	oldFactory(first.tui).dispose?.();
	assert.equal(stderr.write, patch);
	assert.equal(stderr.write("after-rebind\n"), true);
	assert.match(content(next), /after-rebind/);
	assert.doesNotMatch(content(next), /before-rebind/);
	await a.bind(screen(), "rpc");
	assert.equal(stderr.write, original);
	assert.equal(next.modal(), undefined);
});

test("silent SDK disposal restores stderr synchronously without another write or UI event", async t => {
	const { factory, stderr, original, cleanups, forwarded } = fixture();
	const a = await start(t, factory());
	assert.notEqual(stderr.write, original);
	a.view.calls.length = 0;
	a.direct();
	assert.equal(stderr.write, original);
	assert.equal(cleanups.size, 0);
	assert.deepEqual(a.view.calls, []);
	assert.deepEqual(forwarded, []);
});

test("CLI shutdown unregisters before invalidation and restores the preceding wrapper", async t => {
	const { factory, stderr, original, cleanups } = fixture();
	const earlier = function (...args) { return original.apply(this, args); };
	stderr.write = earlier;
	const a = await start(t, factory());
	assert.notEqual(stderr.write, earlier);
	assert.equal(cleanups.size, 1);
	let checked = false;
	a.host.setBeforeSessionInvalidate(() => {
		assert.equal(stderr.write, earlier);
		assert.equal(cleanups.size, 0);
		checked = true;
	});
	await a.close();
	assert.ok(checked);
});

test("disposing a namesake cannot release the live owner or its replacement binding", async t => {
	const { factory, stderr, original, cleanups, timers } = fixture();
	const extension = factory();
	const id = randomUUID();
	const create = () => start(t, extension, screen(), pi.SessionManager.inMemory("/synthetic", { id }));
	const a = await create();
	const b = await create();
	const patch = stderr.write;
	stderr.write("live\n");
	const toast = b.view.toast();
	assert.ok(toast);
	a.direct();
	assert.equal(stderr.write, patch);
	assert.equal(b.view.toast(), toast);
	assert.equal(cleanups.size, 1);

	const next = screen();
	await b.bind(next);
	assert.equal(cleanups.size, 1);
	const rebound = stderr.write;
	b.view.clear();
	for (const cleanup of cleanups) cleanup();
	assert.equal(stderr.write, rebound);
	assert.equal(timers.size, 0);
	stderr.write("rebound\n");
	assert.ok(next.toast());
	// Pi broadcasts the manager's current ID, even if it changed after binding.
	b.host.session.sessionManager.newSession({ id: randomUUID() });
	next.calls.length = 0;
	b.direct();
	assert.equal(stderr.write, original);
	assert.equal(cleanups.size, 0);
	assert.equal(timers.size, 0);
	assert.deepEqual(next.calls, []);
});

test("disabled loads leave live owners alone; direct dispose forwards the first write once", async t => {
	const { factory, stderr, original, forwarded, timers } = fixture({ sdkCleanup: false });
	const a = await start(t, factory());
	const disabled = await start(t, factory(false));
	assert.equal(disabled.view.widget(), undefined);
	await disabled.close();
	assert.equal(stderr.write("active\n"), true);
	await a.open();
	a.direct();
	assert.notEqual(stderr.write, original);
	a.view.calls.length = 0;
	await start(t, factory(false));
	let count = 0;
	const callback = () => count++;
	const receiver = {};
	const bytes = new Uint8Array([65]);
	assert.equal(stderr.write.call(receiver, bytes, "utf8", callback), false);
	await Promise.resolve();
	assert.equal(count, 1);
	assert.equal(forwarded.length, 1);
	assert.equal(forwarded[0].receiver, receiver);
	assert.deepEqual(forwarded[0].args, [bytes, "utf8", callback]);
	assert.equal(stderr.write, original);
	assert.equal(timers.size, 0);
	a.view.clear();
	assert.deepEqual(a.view.calls, []);
});

for (const trigger of ["timer", "click", "render"]) {
	test(`direct disposal detected by ${trigger} without touching the stale UI`, async t => {
		const { factory, stderr, original, timers } = fixture({ sdkCleanup: false });
		const a = await start(t, factory());
		stderr.write("fixture\n");
		const toast = a.view.toast();
		toast.render(80);
		const [timer] = timers;
		// Only the render case needs a modal. Opening it would retire the live
		// toast needed to detect disposal from a timer or mouse event.
		if (trigger === "render") await a.open();
		const modal = a.view.modal();
		a.direct();
		assert.notEqual(stderr.write, original);
		a.view.calls.length = 0;
		if (trigger === "timer") timer.callback();
		if (trigger === "click") toast.handleMouse(click);
		if (trigger === "render") assert.equal(modal.render(80).length, 0);
		assert.equal(stderr.write, original);
		assert.equal(timers.size, 0);
		timer.callback();
		if (trigger === "render") assert.equal(modal.handleInput("x"), false);
		assert.equal(toast.render(80).length, 0);
		assert.deepEqual(a.view.calls, []);
	});
}

test("takeover after direct disposal does not touch the old UI or let its widgets close the new modal", async t => {
	const { factory, stderr, timers } = fixture();
	const extension = factory();
	const a = await start(t, extension);
	stderr.write("old-owner\n");
	await a.open();
	const oldModal = a.view.modal();
	a.direct();
	a.view.calls.length = 0;

	const b = await start(t, extension);
	await b.open();
	assert.equal(timers.size, 0);
	assert.equal(oldModal.render(80).length, 0);
	a.view.clear();
	assert.deepEqual(a.view.calls, []);
	assert.equal(stderr.write("new-owner\n"), true);
	assert.match(content(b.view), /new-owner/);
	assert.doesNotMatch(content(b.view), /old-owner/);
});

test("a retained wrapper preserves backpressure and never retries a throwing writer callback", async t => {
	const { factory, stderr, forwarded, timers, cleanups } = fixture();
	const a = await start(t, factory());
	stderr.write("unread\n");
	assert.equal(timers.size, 1);
	const guarded = stderr.write;
	const later = function (...args) { return guarded.apply(this, args); };
	stderr.write = later;
	a.view.calls.length = 0;
	a.direct();
	assert.equal(stderr.write, later);
	assert.equal(timers.size, 0);
	assert.equal(cleanups.size, 0);
	assert.equal(stderr.write("\x07"), false);
	assert.equal(stderr.write, later);
	assert.equal(stderr.write("pass"), false);
	assert.throws(() => stderr.write("consumer-test", () => { throw new Error("consumer"); }), /consumer/);
	assert.equal(forwarded.length, 3);
	assert.deepEqual(a.view.calls, []);
});

test("overlay creation and render failures cannot replay captured writes or lose callbacks", async t => {
	const { factory, stderr, forwarded, timers } = fixture();
	const a = await start(t, factory());
	const { tui } = a.view;
	const { showOverlay, requestRender } = tui;
	const fail = () => { throw new Error("overlay unavailable"); };
	const callbacks = [];
	tui.showOverlay = fail;
	assert.equal(stderr.write("first-row\n", error => callbacks.push(error)), true);
	await a.open();
	tui.showOverlay = showOverlay;
	tui.requestRender = fail;
	assert.equal(stderr.write("next-row\n", "utf8", error => callbacks.push(error)), true);
	assert.equal(timers.size, 0);
	tui.requestRender = requestRender;
	await a.open();
	assert.deepEqual(callbacks, [null, null]);
	assert.equal(forwarded.length, 0);
	assert.deepEqual(content(a.view).match(/first-row|next-row/g), ["first-row", "next-row"]);
});

test("a failed command mount keeps the unread badge and its countdown until retry", async t => {
	const { factory, stderr, timers } = fixture();
	const a = await start(t, factory());
	const { tui } = a.view;
	const show = tui.showOverlay;
	stderr.write("pending\n");
	const toast = a.view.toast();
	const [timer] = timers;
	timer.callback();

	tui.showOverlay = () => { throw new Error("opening"); };
	await a.open();
	assert.equal(a.view.modal(), undefined);
	assert.equal(a.view.toast(), toast);
	assert.ok(timers.has(timer));
	assert.match(toast.render(80)[0], /\[9s\]/);

	tui.showOverlay = show;
	await a.open();
	assert.match(content(a.view), /pending/);
	assert.equal(a.view.toast(), undefined);
	assert.equal(timers.size, 0);
});

test("failed click and hide callbacks release overlay ownership for the next modal", async t => {
	const { factory, stderr, original, timers } = fixture();
	const a = await start(t, factory());
	const { tui } = a.view;
	const show = tui.showOverlay;
	tui.showOverlay = (component, options) => {
		const handle = show(component, options);
		return { hide() { handle.hide(); throw new Error("closing"); } };
	};
	stderr.write("fixture\n");
	const toast = a.view.toast();
	toast.render(80);
	tui.showOverlay = () => { throw new Error("opening"); };
	toast.handleMouse(click);
	assert.equal(timers.size, 0);
	tui.showOverlay = show;
	await a.open();
	assert.match(content(a.view), /fixture/);
	await a.close();
	assert.equal(stderr.write, original);
});
