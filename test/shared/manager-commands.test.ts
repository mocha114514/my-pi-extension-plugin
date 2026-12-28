import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Script } from "node:vm";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionError, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ShortcutHintMode } from "../../mpep/shared/interaction/hints.ts";
import { resolve } from "import-meta-resolve";
import { createJiti } from "jiti";

const cwd = join(process.cwd(), "vb-test", "manager", randomUUID());
process.env.PI_CODING_AGENT_DIR = cwd;
process.env.PI_OFFLINE = "1";
const sdk = await import("@earendil-works/pi-coding-agent");
const ai = await import("@earendil-works/pi-ai");
const i18n = await import("../../mpep/shared/i18n/index.ts");
const panel = await import("../../mpep/manager/panel.ts");
const hints = await import("../../mpep/shared/interaction/hints.ts");
const { t: translate } = i18n;
const entry = resolve("@earendil-works/pi-coding-agent", import.meta.url);
const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);

// Run the real command with a private preferences module. No filesystem writes,
// module cache changes or patches to the host's process streams are required.
const source = readFileSync(new URL("../../mpep/manager/index.ts", import.meta.url), "utf8");
const code = createJiti(import.meta.url, { fsCache: false }).transform({ source, filename: "index.ts", ts: true });
const script = new Script(`(function (exports, require) {${code}\n})`);
const privateDetail = "/synthetic/private/plugins.json: secret configuration fragment";

function manager() {
	const store = { enabled: true, fail: "", writes: 0, hintMode: "auto" as ShortcutHintMode, hintReads: 0 };
	const preferences = {
		readShortcutHintMode() {
			store.hintReads++;
			return store.hintMode;
		},
		writeShortcutHintMode(mode: ShortcutHintMode) {
			if (store.fail === "write") throw new Error(privateDetail);
			store.hintMode = mode;
		},
		loadRegistry() {
			if (store.fail === "read") throw new SyntaxError(privateDetail);
			return [{ id: "tps", name: "fixture", desc: "fixture", enabled: store.enabled }];
		},
		writePluginStates(changes: Record<string, boolean>) {
			if (store.fail === "write") throw new Error(privateDetail);
			assert.deepEqual(Object.keys(changes), ["tps"]);
			store.enabled = changes.tps;
			store.writes++;
		},
	};
	const exports = {} as { default: (pi: ExtensionAPI) => void };
	script.runInNewContext({ Error, SyntaxError })(exports, (id: string) => {
		if (id === "./preferences.ts") return preferences;
		if (id === "./panel.ts") return panel;
		if (id === "../shared/i18n/index.ts") return i18n;
		if (id === "../shared/interaction/hints.ts") return hints;
		assert.fail(`Unexpected manager import: ${id}`);
	});
	return { store, factory: exports.default };
}

type Mode = "rpc" | "print" | "json" | "tui";

test("manager restores TUI hints and publishes only saved keyboard and mouse choices without a reload", async t => {
	const previous = hints.getShortcutHintMode();
	t.after(() => hints.setShortcutHintMode(previous));
	const { store, factory } = manager();
	let start!: (event: object, ctx: { mode: Mode; hasUI: boolean }) => void;
	let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	factory({
		on(event: string, listener: typeof start) {
			if (event === "session_start") start = listener;
		},
		registerCommand(_name: string, command: { handler: typeof run }) { run = command.handler; },
	} as unknown as ExtensionAPI);

	store.hintMode = "never";
	start({}, { mode: "rpc", hasUI: true });
	start({}, { mode: "tui", hasUI: false });
	assert.equal(store.hintReads, 0);
	start({}, { mode: "tui", hasUI: true });
	assert.equal(hints.getShortcutHintMode(), "never");

	const renders: ShortcutHintMode[] = [];
	const notices: [string, string][] = [];
	const tui = {
		mode: "regular", terminal: { rows: 20 },
		requestRender: () => renders.push(hints.getShortcutHintMode()),
	};
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	const keys = { matches: (data: string, action: string) => data === action };
	let active!: InstanceType<typeof panel.ManagerPanel>;
	type BuildPanel = (host: typeof tui, colors: typeof theme, bindings: typeof keys, done: () => void) => typeof active;
	const ui = {
		custom: (build: BuildPanel) => new Promise<void>(done => { active = build(tui, theme, keys, done); }),
		notify: (text: string, level: string) => notices.push([level, text]),
	};
	const pending = run("", { mode: "tui", hasUI: true, ui } as unknown as ExtensionCommandContext);
	const view = () => active.render(90).join("\n");
	const visible = () => view().includes(translate("manager.navigationHint"));
	const click = (label: string) => {
		const y = active.render(90).findIndex(line => line.includes(label));
		assert.ok(y >= 0, label);
		active.handleMouse({
			type: "click", button: "left", x: 3, y, screenX: 3, screenY: y,
			width: 90, height: 20, shift: false, alt: false, ctrl: false,
		});
	};

	assert.equal(visible(), false);
	for (const key of ["tui.altScreen.bottom", "j", "j", "j", "tui.select.confirm"]) active.handleInput(key);
	assert.ok(view().includes(`[✓] ${translate("manager.hints.never")}`));
	active.handleInput("k");
	active.handleInput("k");
	assert.equal(store.hintMode, "never");
	active.handleInput(" ");
	assert.equal(store.hintMode, "auto");
	assert.equal(visible(), true);
	tui.mode = "fullscreen";
	assert.equal(visible(), false);

	click(translate("manager.shortcutHints", { mode: translate("manager.hints.auto") }));
	click(`[ ] ${translate("manager.hints.always")}`);
	assert.equal(store.hintMode, "always");
	assert.equal(visible(), true);
	store.fail = "write";
	const current = translate("manager.shortcutHints", { mode: translate("manager.hints.always") });
	click(current);
	click(`[ ] ${translate("manager.hints.never")}`);
	assert.equal(store.hintMode, "always");
	assert.ok(view().includes(current));
	assert.equal(visible(), true);
	assert.deepEqual(renders, ["auto", "always"]);
	assert.equal(store.hintReads, 1);
	assert.equal(store.writes, 0);
	active.handleInput("tui.select.cancel");
	await pending;
	assert.deepEqual(notices, [["error", translate("manager.saveFailed", { error: privateDetail })]]);

	store.hintMode = "auto";
	start({ reason: "resume" }, { mode: "tui", hasUI: true });
	assert.equal(hints.getShortcutHintMode(), "auto");
});

async function host(t: TestContext, mode: Mode) {
	const { store, factory } = manager();
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("openai", "synthetic-stream-only");
	const settingsManager = sdk.SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager });
	const loaded = loader.getExtensions();
	loaded.extensions.push(await loadExtensionFromFactory(factory, cwd, sdk.createEventBus(), loaded.runtime));
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: cwd, sessionManager, settingsManager, resourceLoader: loader,
		modelRuntime, model: modelRuntime.getModels("openai")[0], noTools: "all",
	});
	const notices: [string, string][] = [];
	const errors: ExtensionError[] = [];
	const reload = t.mock.fn(async () => {});
	const stream = t.mock.fn(() => assert.fail("Manager commands must not reach the model"));
	session.agent.streamFunction = stream;
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
		assert.equal(network.mock.callCount(), 0);
		assert.equal(stream.mock.callCount(), 0);
		assert.equal(reload.mock.callCount(), 0);
	});
	const ui = { notify: (text: string, level: string) => notices.push([level, text]) } as unknown as ExtensionUIContext;
	const unexpected = async () => assert.fail("Unexpected session action");
	await session.bindExtensions({
		mode, uiContext: mode === "rpc" || mode === "tui" ? ui : undefined,
		commandContextActions: {
			reload, waitForIdle: () => session.waitForIdle(), newSession: unexpected,
			fork: unexpected, navigateTree: unexpected, switchSession: unexpected,
		},
		onError: error => errors.push(error),
	});
	const before = sessionManager.getBranch();
	async function run(args: string) {
		const dispositions: string[] = [];
		await session.prompt(`/m-mng ${args}`, {
			source: mode === "rpc" ? "rpc" : "interactive",
			preflightResult: result => dispositions.push(result),
		});
		assert.deepEqual(dispositions, ["handled"]);
		assert.deepEqual(sessionManager.getBranch(), before);
		return { notices: notices.splice(0), errors: errors.splice(0) };
	}
	return { run, store };
}

for (const mode of ["rpc", "print", "json", "tui"] as const) {
	test(`manager ${mode}: toggles persist without reloading or prompting the model`, async t => {
		const { run, store } = await host(t, mode);
		for (const enabled of [false, true]) {
			const result = await run(enabled ? "enable TPS" : "disable tps");
			assert.equal(store.enabled, enabled);
			assert.deepEqual(result.errors, []);
			const name = translate("plugin.tps.name");
			const state = translate(enabled ? "manager.enabled" : "manager.disabled");
			if (mode === "rpc") assert.deepEqual(result.notices, [["info", `[${name}] ${state}`]]);
			else if (mode === "tui") assert.deepEqual(result.notices, [["info", translate("manager.toggled", { name, state })]]);
			else assert.deepEqual(result.notices, []);
		}
		assert.equal(store.writes, 2);
	});

	for (const [failure, args] of [["read", "list"], ["write", "disable tps"]]) {
		test(`manager ${mode}: ${failure} failure stays on the appropriate Pi channel`, async t => {
			const { run, store } = await host(t, mode);
			store.fail = failure;
			const { notices, errors } = await run(args);
			assert.equal(store.writes, 0);
			assert.equal(store.enabled, true);
			if (mode === "tui") {
				assert.deepEqual(errors, []);
				assert.deepEqual(notices, [["error", translate("manager.saveFailed", { error: privateDetail })]]);
			} else {
				assert.deepEqual(notices, []);
				assert.equal(errors.length, 1);
				assert.equal(errors[0].event, "command");
				assert.equal(errors[0].extensionPath, "command:m-mng");
				assert.ok(errors[0].error.includes(translate("manager.title")));
				assert.doesNotMatch(JSON.stringify(errors), /synthetic|private|secret|fragment/);
			}
		});
	}
}

test("manager RPC: list, unknown ID and missing argument remain notifications", async t => {
	const { run, store } = await host(t, "rpc");
	const list = await run("list");
	assert.deepEqual(list.errors, []);
	assert.ok(list.notices[0][1].includes(translate("plugin.tps.name")));
	assert.deepEqual(await run("disable unknown"), {
		notices: [["warning", translate("manager.unknownId", { id: "unknown" })]], errors: [],
	});
	assert.deepEqual(await run("enable"), { notices: [["warning", translate("manager.requiresUI")]], errors: [] });
	assert.equal(store.writes, 0);
});
