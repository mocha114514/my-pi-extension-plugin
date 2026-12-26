import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ToolAudioStore } from "../../mpep/shared/tool-audio.ts";

// No workspace, profile, decoder or transport. Use Pi's real runner invalidation,
// shared model runtime and session-resource broadcast, not a simulated dispose.
async function fixture(t: TestContext) {
	const env = process.env;
	const dir = join(process.cwd(), "synthetic-sdk-dispose");
	process.env = {
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir, HOME: dir, USERPROFILE: dir,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	t.after(() => { process.env = env; });
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const createRuntime = () => sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	const runtime = await createRuntime();
	const sessions = new Set<AgentSession>();
	const errors: string[] = [];
	t.after(async () => {
		for (const session of sessions) session.dispose();
		await runtime.dispose();
		assert.deepEqual(errors, []);
		assert.equal(network.mock.callCount(), 0);
	});
	const original = Reflect.get(runtime, "prepareRequest");
	const base = runtime.getModels("openai").find(model => model.api === "openai-responses");
	assert.ok(base);
	const model = { ...base, baseUrl: "https://offline.invalid/v1" };
	const preferences = await import("../../mpep/manager/preferences.ts");
	const config = await import("../../mpep/media-reader/config.ts");
	t.mock.method(preferences, "isPluginEnabled", () => true);
	t.mock.method(config, "loadMediaRules", async () => config.emptyMediaRules());

	const audio = await import("../../mpep/shared/tool-audio.ts");
	const createStore = audio.createToolAudioStore;
	const stores: ToolAudioStore[] = [];
	t.mock.method(audio, "createToolAudioStore", (pi: Parameters<typeof createStore>[0]) => {
		const store = createStore(pi);
		stores.push(store);
		return store;
	});
	const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
	const { onResponsesSession } = await import("../../mpep/shared/responses-owner.ts");
	const { installResponsesLayer } = await import("../../mpep/shared/request-overlay.ts");
	const { loadExtensionFromFactory } = await import(new URL(
		"./core/extensions/loader.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
	).href);

	async function open(id: string, modelRuntime = runtime) {
		const manager = sdk.SessionManager.inMemory(dir, { id });
		const settingsManager = sdk.SettingsManager.inMemory();
		const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
		const loaded = loader.getExtensions();
		let releases = 0;
		let layer: ReturnType<typeof installResponsesLayer> | undefined;
		function releaseLayer() {
			if (layer?.status === "installed") layer.dispose();
		}
		const factory: ExtensionFactory = pi => {
			mediaReader(pi);
			onResponsesSession(pi, async ctx => {
				releaseLayer();
				layer = installResponsesLayer(ctx.modelRegistry, model.provider, "search", () => true, (_, options) => options);
				assert.equal(layer.status, "installed");
			}, () => {
				releases++;
				releaseLayer();
			});
			pi.on("session_shutdown", releaseLayer);
		};
		loaded.extensions.push(await loadExtensionFromFactory(factory, dir, sdk.createEventBus(), loaded.runtime));
		const { session } = await sdk.createAgentSession({
			cwd: dir, agentDir: dir, sessionManager: manager, modelRuntime, model,
			resourceLoader: loader, settingsManager, tools: ["read_media"],
		});
		sessions.add(session);
		const bind = () => session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });
		await bind();
		const store = stores.at(-1)!;
		const runner = session.extensionRunner;
		async function seed() {
			const ref = store.register("r", { data: Buffer.alloc(4), mimeType: "audio/wav", startSeconds: 0 }, "audio");
			const pair = { toolName: "read_media", toolCallId: "r", isError: false };
			const result = { ...pair, content: [], details: { mpepAudio: [ref] } };
			await runner.emitToolResult({ type: "tool_result", ...result, input: { audio: true } });
			await runner.emitMessageEnd({ type: "message_end", message: { ...result, role: "toolResult", timestamp: 1 } });
			assert.equal(store.hasClips(), true);
		}
		await seed();
		return {
			manager, runner, bind, seed,
			dispose() {
				session.dispose();
				sessions.delete(session);
			},
			state: () => ({
				cached: store.hasClips(),
				routed: layer?.status === "installed" && layer.isCurrent(),
				releases,
			}),
		};
	}
	return {
		open, createRuntime, cleanup: ai.cleanupSessionResources,
		restored: () => Reflect.get(runtime, "prepareRequest") === original,
	};
}

const active = { cached: true, routed: true, releases: 0 };
const disposed = { cached: false, routed: false, releases: 1 };
const shutdown = { cached: false, routed: false, releases: 0 };

test("SDK dispose: an in-place ID change retires only the invalidated runner on a shared runtime", async t => {
	const { open, createRuntime, restored, cleanup } = await fixture(t);
	const changed = await open("before");
	const namesake = await open("after");
	const separate = await createRuntime();
	t.after(() => separate.dispose());
	const independent = await open("after", separate);
	changed.manager.newSession({ id: "after" });
	cleanup("after");
	assert.deepEqual(changed.state(), active);
	changed.dispose();
	assert.deepEqual(changed.state(), disposed);
	assert.deepEqual(namesake.state(), active);
	assert.equal(restored(), false);
	namesake.dispose();
	assert.deepEqual(namesake.state(), disposed);
	assert.equal(restored(), true);
	assert.deepEqual(independent.state(), active);
	independent.dispose();
	assert.deepEqual(independent.state(), disposed);
});

test("SDK dispose: rebind, repeated cleanup and global release respect the current installation", async t => {
	const { open, restored, cleanup } = await fixture(t);
	const live = await open("first");
	live.manager.newSession({ id: "second" });
	await live.bind();
	await live.seed();
	await live.bind();
	cleanup("first");
	cleanup("second");
	assert.deepEqual(live.state(), active);
	cleanup();
	cleanup();
	live.dispose();
	assert.deepEqual(live.state(), disposed);
	assert.equal(restored(), true);
});

test("SDK dispose: normal shutdown detaches before the later SDK broadcast", async t => {
	const { open, restored } = await fixture(t);
	const live = await open("cli");
	await live.runner.emit({ type: "session_shutdown", reason: "quit" });
	assert.deepEqual(live.state(), shutdown);
	live.dispose();
	assert.deepEqual(live.state(), shutdown);
	assert.equal(restored(), true);
});
