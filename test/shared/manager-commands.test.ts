import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Script } from "node:vm";
import type { ExtensionAPI, ExtensionError, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { resolve } from "import-meta-resolve";
import { createJiti } from "jiti";

const cwd = join(process.cwd(), "vb-test", "manager", randomUUID());
process.env.PI_CODING_AGENT_DIR = cwd;
process.env.PI_OFFLINE = "1";
const sdk = await import("@earendil-works/pi-coding-agent");
const ai = await import("@earendil-works/pi-ai");
const i18n = await import("../../mpep/shared/i18n/index.ts");
const panel = await import("../../mpep/manager/panel.ts");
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
	const store = { enabled: true, fail: "", writes: 0 };
	const preferences = {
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
		assert.fail(`Unexpected manager import: ${id}`);
	});
	return { store, factory: exports.default };
}

type Mode = "rpc" | "print" | "json" | "tui";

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
