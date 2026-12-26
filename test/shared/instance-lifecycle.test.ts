import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import ask from "../../mpep/ask/index.ts";
import list from "../../mpep/list/index.ts";
import { createList } from "../../mpep/list/model.ts";
import { LIST_STATE_ENTRY } from "../../mpep/list/store.ts";
import { getAskBridge } from "../../mpep/shared/ask.ts";
import tips from "../../mpep/tips/index.ts";
import { addTip, emptyState } from "../../mpep/tips/model.ts";
import { assistant, harness } from "./compaction-fixture.ts";

async function inFixture<T>(cwd: string, run: () => Promise<T>) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	try { return await run(); }
	finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}

// Two loaders, event buses and in-memory logs in the same JS realm. Neither
// instance uses real settings, credentials, model requests or terminal input.
async function sdk(t: TestContext, id?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "mpep-sdk-"));
	let cleanup: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await cleanup?.(); }
		finally { rmSync(cwd, { recursive: true, force: true }); }
	});
	return inFixture(cwd, async () => {
		const manager = SessionManager.inMemory(cwd, { id });
		const settingsManager = SettingsManager.inMemory({});
		let api!: ExtensionAPI;
		const loader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
			noSkills: true, noPromptTemplates: true, noThemes: true,
			extensionFactories: [pi => { api = pi; ask(pi); }, list, tips],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"),
			refreshOnCreate: false, allowModelNetwork: false,
		});
		cleanup = () => modelRuntime.dispose();
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, settingsManager, modelRuntime, sessionManager: manager,
			resourceLoader: loader, model: getModel("openai", "gpt-4o"), noTools: "builtin",
		});
		const shutdown = (reason: "quit" | "new") => session.extensionRunner.emit({ type: "session_shutdown", reason });
		cleanup = async () => {
			await shutdown("quit");
			session.dispose();
			await modelRuntime.dispose();
		};
		const errors: string[] = [];
		async function bind() {
			const widgets = new Set<string>();
			const ui = {
				setWidget(key: string, factory: unknown) {
					if (factory === undefined) widgets.delete(key);
					else {
						assert.ok(!widgets.has(key), `Duplicate widget: ${key}`);
						widgets.add(key);
					}
				},
				onTerminalInput: () => () => {},
				notify: (text: string) => errors.push(text),
			} as unknown as ExtensionUIContext;
			await session.bindExtensions({ mode: "tui", uiContext: ui, onError: error => errors.push(error.error) });
			assert.deepEqual(errors, []);
			return widgets;
		}
		const tool = (name: string) => session.getToolDefinition(name)!;
		const call = (definition: ToolDefinition, args: object) => definition.execute(
			"fixture", args, undefined, undefined, session.extensionRunner.createToolContext("fixture", undefined),
		);
		const bridge = () => getAskBridge(api, session.extensionRunner.createContext());
		const widgets = await bind();
		const reload = () => inFixture(cwd, () => session.reload());
		return { cwd, manager, bridge, tool, call, widgets, bind, shutdown, reload, errors };
	});
}

type Host = Awaited<ReturnType<typeof sdk>>;

async function seed(h: Host, name: string) {
	await h.call(h.tool("list_write"), {
		action: "create", title: name, goal: name, items: [{ id: "1", title: "work" }],
	});
	await h.call(h.tool("tips"), { action: "add", content: name });
}

async function expectState(h: Host, name: string) {
	const bridge = h.bridge();
	assert.ok(bridge && !bridge.signal.aborted);
	assert.ok(JSON.stringify((await h.call(h.tool("list_read"), {})).content).includes(name));
	assert.ok(JSON.stringify((await h.call(h.tool("tips"), { action: "list" })).content).includes(name));
	assert.deepEqual(h.errors, []);
}

test("S1: independent SDKs with the same session ID survive peer initialization, disabling and quit", async t => {
	const a = await sdk(t);
	const owner = a.bridge();
	assert.ok(owner);
	await seed(a, "session-alpha");
	const b = await sdk(t, a.manager.getSessionId());
	assert.equal(b.manager.getSessionId(), a.manager.getSessionId());
	const peer = b.bridge();
	assert.ok(peer && peer !== owner);
	await seed(b, "session-beta");
	await expectState(a, "session-alpha");
	await expectState(b, "session-beta");
	assert.equal(a.bridge(), owner);
	assert.equal(a.widgets.size, 2);

	// Only the disposable fixture for B has disabled plugin preferences.
	const cache = join(b.cwd, "mpep-cache");
	mkdirSync(cache, { recursive: true });
	writeFileSync(join(cache, "plugins.json"), JSON.stringify({
		version: 1, enabled: { ask: false, list: false, tips: false },
	}));
	await b.reload();
	assert.ok(peer.signal.aborted);
	assert.equal(b.bridge(), undefined);
	assert.equal(b.widgets.size, 0);
	for (const name of ["ask", "list_read", "tips"]) assert.equal(b.tool(name), undefined);
	assert.equal(a.bridge(), owner);
	await expectState(a, "session-alpha");

	rmSync(join(cache, "plugins.json"));
	await b.reload();
	await expectState(b, "session-beta");
	const enabled = b.bridge()!;
	await b.shutdown("quit");
	assert.ok(enabled.signal.aborted);
	assert.equal(b.widgets.size, 0);
	assert.equal(a.bridge(), owner);
	assert.equal(a.widgets.size, 2);
	await expectState(a, "session-alpha");
});

test("S1: rebind keeps work, reload retires the old generation, session replacement reuses the factory", async t => {
	const h = await sdk(t);
	await seed(h, "owned-work");
	const original = h.bridge();
	assert.ok(original);
	const old = [h.tool("ask"), h.tool("list_read"), h.tool("tips")];
	const widgets = await h.bind();
	assert.equal(h.widgets.size, 0);
	assert.equal(widgets.size, 2);
	assert.equal(h.bridge(), original);
	await expectState(h, "owned-work");
	await h.reload();
	assert.ok(original.signal.aborted);
	const fresh = h.bridge();
	assert.ok(fresh && fresh !== original);
	assert.equal(widgets.size, 2);
	await expectState(h, "owned-work");
	// Supply a valid *new* context so Pi's stale-context exception cannot
	// mask a tool closure that is still active after reload.
	for (const tool of old) await assert.rejects(h.call(tool, {}), /not active|no longer active/);

	await h.shutdown("new");
	assert.ok(fresh.signal.aborted);
	assert.equal(widgets.size, 0);
	assert.equal(h.bridge(), undefined);
	h.manager.newSession();
	const replacement = await h.bind();
	assert.equal(replacement.size, 2);
	assert.match(JSON.stringify((await h.call(h.tool("list_read"), {})).content), /No checklist/);
	assert.doesNotMatch(JSON.stringify((await h.call(h.tool("tips"), { action: "list" })).content), /owned-work/);
	await seed(h, "new-work");
	await expectState(h, "new-work");
	await h.shutdown("quit");
	assert.equal(replacement.size, 0);
	assert.equal((await h.bind()).size, 0);
	assert.equal(h.bridge(), undefined);
});

test("S1: a repeated session_start preserves pending compaction delivery and fired milestones", t => {
	const h = harness(t, list, tips);
	h.manager.appendCustomEntry(LIST_STATE_ENTRY, createList("L", "Plan", "Goal", [{ id: "1", title: "work" }]));
	h.manager.appendCustomEntry("mpep.tips.state.v1", addTip(emptyState(), "session tip"));
	h.emit("session_start", { reason: "startup" });
	h.manager.appendCompaction("summary", null, 500);
	h.emit("session_compact");
	h.emit("session_start", { reason: "startup" });
	assert.equal(h.queue.length, 2);
	assert.equal(h.project().filter(m => m.role === "custom").length, 2);
	h.flush();
	h.usage.tokens = 26_000;
	for (let i = 0; i < 2; i++) {
		h.emit("turn_end", { outcome: "completed", message: assistant() });
		h.emit("agent_settled");
		h.emit("session_start", { reason: "startup" });
	}
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /25%/);
});
