import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { Component } from "@earendil-works/pi-tui" with { "resolution-mode": "import" };

// Use the real Pi runner and disposal broadcast, but no discovery, model requests or terminal.
async function fixture(t: TestContext) {
	const previous = process.env;
	const cwd = join(process.cwd(), "vb-test", "cooking-timer", randomUUID());
	process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd };
	t.after(() => { process.env = previous; });
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { default: install } = await import("../../mpep/cooking-timer/index.ts");
	const { resolve } = await import("import-meta-resolve");
	const root = pathToFileURL(join(process.cwd(), "package.json")).href;
	const entry = resolve("@earendil-works/pi-coding-agent", root);
	const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	const sessions = new Set<AgentSession>();
	const errors: string[] = [];
	t.after(async () => {
		for (const session of sessions) session.dispose();
		await modelRuntime.dispose();
		assert.deepEqual(errors, []);
	});

	const id = randomUUID();
	return async () => {
		const manager = sdk.SessionManager.inMemory(cwd, { id });
		const settingsManager = sdk.SettingsManager.inMemory({});
		const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager });
		const loaded = loader.getExtensions();
		loaded.extensions.push(await loadExtensionFromFactory(install, cwd, sdk.createEventBus(), loaded.runtime));
		const { session } = await sdk.createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
			modelRuntime, model: modelRuntime.getModels("openai")[0], noTools: "all",
		});
		sessions.add(session);
		const bind = async (host?: ReturnType<typeof screen>) => {
			await session.bindExtensions({
				mode: host ? "tui" : "rpc", uiContext: host?.ui ?? {} as ExtensionUIContext,
				onError: error => errors.push(error.error),
			});
			assert.deepEqual(errors, []);
		};
		const dispose = () => {
			sessions.delete(session);
			session.dispose();
		};
		return { manager, runner: session.extensionRunner, bind, dispose };
	};
}

function screen() {
	const messages: (string | undefined)[] = [];
	let widget: (Component & { dispose?(): void }) | undefined;
	let renders = 0;
	const tui = { mode: "regular", requestRender() { renders++; } };
	const ui = {
		theme: { fg: (_color: string, text: string) => text },
		setWorkingIndicator() {},
		setWorkingMessage(text?: string) { messages.push(text); },
		setWidget(_key: string, create?: (host: typeof tui) => typeof widget) {
			widget?.dispose?.();
			widget = create?.(tui);
		},
	} as unknown as ExtensionUIContext;
	return { ui, messages, get widget() { return widget; }, get renders() { return renders; } };
}

test("cooking SDK: direct disposal cancels a measured but not yet committed frame", async t => {
	const create = await fixture(t);
	const a = await create();
	const host = screen();
	await a.bind(host);
	// Capture just the widget's microtask so a stale-context throw fails this assertion, not the process.
	const queued: Array<() => void> = [];
	const queue = t.mock.method(globalThis, "queueMicrotask", (fn: () => void) => { queued.push(fn); });
	try { host.widget!.render(80); }
	finally { queue.mock.restore(); }
	assert.equal(queued.length, 1);
	a.dispose();
	assert.doesNotThrow(queued[0]);
	assert.equal(host.widget, undefined);
	assert.equal(host.renders, 0);
});

test("cooking SDK: disposing one runner clears its interval and leaves a namesake running", async t => {
	const create = await fixture(t);
	const a = await create();
	const b = await create();
	const left = screen(), right = screen();
	await a.bind(left);
	await b.bind(right);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	const start = t.mock.method(globalThis, "setInterval");
	const clear = t.mock.method(globalThis, "clearInterval");
	await a.runner.emit({ type: "agent_start" });
	await b.runner.emit({ type: "agent_start" });
	t.mock.timers.tick(1040);
	a.dispose();
	assert.equal(start.mock.callCount(), 2);
	assert.deepEqual(clear.mock.calls.map(call => call.arguments[0]), [start.mock.calls[0].result]);
	assert.equal(left.widget, undefined);
	const count = left.messages.length;
	t.mock.timers.tick(1040);
	assert.equal(left.messages.length, count);
	assert.match(right.messages.at(-1)!, / 2s$/);
	await b.runner.emit({ type: "session_shutdown", reason: "quit" });
	b.dispose();
	assert.equal(right.widget, undefined);
	assert.deepEqual(clear.mock.calls.map(call => call.arguments[0]), start.mock.calls.map(call => call.result));
});

test("cooking SDK: UI rebind preserves active time, user resets and the quiet retry gap", async t => {
	const create = await fixture(t);
	const a = await create();
	const first = screen(), second = screen(), third = screen();
	await a.bind(first);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	await a.runner.emit({ type: "agent_start" });
	t.mock.timers.tick(5040);
	await a.bind(second);
	assert.equal(first.widget, undefined);
	assert.match(second.messages.at(-1) ?? "", / 5s$/);
	const count = first.messages.length;
	await a.runner.emit({ type: "message_start", message: { role: "user", content: "next", timestamp: Date.now() } });
	t.mock.timers.tick(1040);
	assert.match(second.messages.at(-1)!, / 1s$/);
	await a.bind();
	t.mock.timers.tick(1000);
	assert.equal(second.widget, undefined);
	await a.bind(second);
	assert.match(second.messages.at(-1)!, / 2s$/);
	await a.runner.emit({ type: "agent_end", messages: [] });
	await a.bind(third);
	t.mock.timers.tick(2000);
	assert.deepEqual(third.messages, []);
	await a.runner.emit({ type: "agent_start" });
	assert.match(third.messages.at(-1)!, / 4s$/);
	assert.equal(first.messages.length, count);
	await a.runner.emit({ type: "agent_settled", aborted: false });
	t.mock.timers.tick(1000);
	await a.runner.emit({ type: "agent_start" });
	assert.match(third.messages.at(-1)!, / 0s$/);
	t.mock.timers.tick(3000);
	a.manager.newSession();
	const replacement = screen();
	await a.bind(replacement);
	assert.deepEqual(replacement.messages, []);
	await a.runner.emit({ type: "agent_start" });
	assert.match(replacement.messages.at(-1)!, / 0s$/);
});
