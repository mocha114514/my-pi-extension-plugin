import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as decoder from "node:string_decoder";
import test from "node:test";
import { createContext, Script } from "node:vm";
import { createJiti } from "jiti";

process.env.PI_CODING_AGENT_DIR = join(import.meta.dirname, randomUUID());
process.env.PI_OFFLINE = "1";
const pi = await import("@earendil-works/pi-coding-agent");
const { Agent } = await import("@earendil-works/pi-agent-core");
const tuiLib = await import("@earendil-works/pi-tui");

// Cache only compiled code. Each test gets its own global patch slot, modules,
// fake clock and writer. Never replace the host process's write method.
const jiti = createJiti(import.meta.url, { fsCache: false });
const scripts = new Map();
function fixture() {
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
		["@earendil-works/pi-tui", tuiLib],
		["@earendil-works/pi-coding-agent", { copyToClipboard: assert.fail }],
		["../manager/preferences.ts", { isPluginEnabled: () => enabled }],
		["../shared/i18n/index.ts", { t: key => key, getLocale: () => "en-US" }],
	]);
	function load(id) {
		if (modules.has(id)) return modules.get(id);
		assert.match(id, /^(?:\.\/[a-z-]+|\.\.\/shared\/panel-frame)\.ts$/);
		if (!scripts.has(id)) {
			const source = readFileSync(new URL(`../../mpep/stderr-guard/${id}`, import.meta.url), "utf8");
			const code = jiti.transform({ source, filename: id, ts: true });
			scripts.set(id, new Script(`(function (exports, require) {${code}\n})`, { filename: id }));
		}
		const exports = {};
		modules.set(id, exports);
		scripts.get(id).runInContext(context)(exports, load);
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
	return { factory, stderr, original, forwarded, timers };
}

// Exercise Pi's widget replacement and disposal without starting a terminal.
function screen() {
	const calls = [];
	const visible = new Map();
	const tui = {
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
	const ui = {
		theme: { fg: (_, text) => text },
		notify: text => calls.push(text),
		setWidget: (...args) => pi.InteractiveMode.prototype.setExtensionWidget.apply(widgets, args),
	};
	const find = anchor => [...visible].find(([, position]) => position === anchor)?.[0];
	return {
		ui, tui, calls,
		toast: () => find("top-right"),
		modal: () => find("center"),
		widget: () => widgets.extensionWidgetsBelow.values().next().value,
		clear: () => pi.InteractiveMode.prototype.clearExtensionWidgets.call(widgets),
	};
}

async function start(t, extension, view = screen()) {
	const cwd = "/synthetic";
	const runtime = pi.createExtensionRuntime();
	const modelRuntime = { settleCredentialWrites: async () => {} };
	const session = new pi.AgentSession({
		cwd,
		agent: new Agent({ initialState: { model: undefined, tools: [] } }),
		sessionManager: pi.SessionManager.inMemory(cwd),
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
	const host = new pi.AgentSessionRuntime(session, { cwd, modelRuntime }, assert.fail);
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await host.dispose();
	};
	t.after(close);
	const bind = (target, mode = "tui") => session.bindExtensions({ mode, uiContext: target.ui });
	await bind(view);
	return {
		view, bind, close,
		direct() { closed = true; session.dispose(); },
		open: () => extension.commands.get("m-stderr").handler("", session.extensionRunner.createContext()),
	};
}

const click = { type: "click", button: "left", x: 1, y: 0 };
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
	await a.open();
	stderr.write("only-b\n");
	assert.ok(b.view.toast());
	await b.open();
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

test("disabled loads leave live owners alone; direct dispose forwards the first write once", async t => {
	const { factory, stderr, original, forwarded, timers } = fixture();
	const a = await start(t, factory());
	const disabled = await start(t, factory(false));
	assert.equal(disabled.view.widget(), undefined);
	await disabled.close();
	assert.equal(stderr.write("active\n"), true);
	await a.open();
	a.direct();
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
		const { factory, stderr, original, timers } = fixture();
		const a = await start(t, factory());
		stderr.write("fixture\n");
		const toast = a.view.toast();
		toast.render(80);
		const [timer] = timers;
		await a.open();
		const modal = a.view.modal();
		a.direct();
		a.view.calls.length = 0;
		if (trigger === "timer") timer.callback();
		if (trigger === "click") toast.handleMouse(click);
		if (trigger === "render") assert.equal(modal.render(80).length, 0);
		assert.equal(stderr.write, original);
		assert.equal(timers.size, 0);
		timer.callback();
		assert.equal(modal.handleInput("x"), false);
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
	const { factory, stderr, forwarded } = fixture();
	const a = await start(t, factory());
	const guarded = stderr.write;
	const later = function (...args) { return guarded.apply(this, args); };
	stderr.write = later;
	a.direct();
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
