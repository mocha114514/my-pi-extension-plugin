import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, parse } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentSession, ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import type { TrackReader } from "../../mpep/shared/media/types.ts";

const provider = "openai";
const id = "cli-audio-probe";
const noop = () => {};

function profile(audio: boolean, override?: boolean) {
	const model = {
		id, api: "openai-responses", baseUrl: "https://offline.invalid/v1", input: ["text", "image"],
		contextWindow: 128000, maxTokens: 8000, "media-reader": { audio },
	};
	const modelOverrides = override === undefined ? undefined : { [id]: { "media-reader": { audio: override } } };
	return JSON.stringify({ providers: { [provider]: { models: [model], modelOverrides } } });
}

// Both Pi's real ModelConfig.load and the strict plugin reader see this one file.
// Install the virtual home before importing Pi, including its auth providers.
function virtualHome(t: TestContext, initial: string) {
	const previous = process.env;
	const agentDir = join(parse(process.cwd()).root, "synthetic-cli-audio-refresh");
	const path = join(agentDir, "models.json");
	const file = { text: initial, reads: 0 };
	process.env = {
		PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", HOME: agentDir, USERPROFILE: agentDir,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const exists = fs.existsSync;
	t.mock.method(fs, "existsSync", (name: string) =>
		!String(name).startsWith(agentDir) && basename(String(name)) !== ".git" && exists(name));
	const read = fs.promises.readFile;
	t.mock.method(fs.promises, "readFile", async (...args: Parameters<typeof read>) => {
		if (args[0] === path) {
			file.reads++;
			return file.text;
		}
		if (String(args[0]).startsWith(agentDir)) throw Object.assign(new Error("Absent"), { code: "ENOENT" });
		return read(...args);
	});
	syncBuiltinESMExports();
	t.after(() => {
		process.env = previous;
		t.mock.restoreAll();
		syncBuiltinESMExports();
		assert.equal(network.mock.callCount(), 0);
	});
	return { agentDir, file };
}

interface WireBody {
	model: string;
	tools: { name: string; parameters: { properties: Record<string, unknown> } }[];
	input: { type: string; output?: string | { type: string; audio_url?: string }[] }[];
}

// Decode the actual serialized WAVs, not plugin bookkeeping or an intermediate payload.
function fakeEndpoint(wav: (marker: number) => Buffer) {
	const wire: { audio: boolean; markers: number[] }[] = [];
	let call: string | undefined;
	const transport: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(new URL(request.url).hostname, "offline.invalid");
		const body = await request.json() as WireBody;
		assert.equal(body.model, id);
		const fields = body.tools.find(tool => tool.name === "read_media")?.parameters.properties;
		assert.ok(fields?.path && fields.frameIndices, "Basic media access must survive audio revocation");
		const markers = body.input.flatMap(item => {
			if (item.type !== "function_call_output" || !Array.isArray(item.output)) return [];
			return item.output.filter(part => part.type === "input_audio").map(part => {
				const bytes = Buffer.from(part.audio_url!.split(",")[1], "base64");
				assert.deepEqual(bytes, wav(bytes[44]));
				return bytes[44];
			});
		});
		wire.push({ audio: Object.hasOwn(fields, "audio"), markers });

		// Even if the declaration no longer offers audio, try the exact same call.
		const item = call ? {
			type: "function_call", id: `fc_${call}`, call_id: call, name: "read_media", status: "completed",
			arguments: JSON.stringify({ audio: true, path: `${call}.wav` }),
		} : {
			type: "message", id: `msg_${wire.length}`, role: "assistant", status: "completed",
			content: [{ type: "output_text", text: "OK", annotations: [] }],
		};
		call = undefined;
		const events = [
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: `res_${wire.length}`, status: "completed", output: [item] } },
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	return { wire, transport, issue: (name?: string) => { call = name; } };
}

// Narrow test view of Pi's private editor loop. Do not run the process
// terminal, startup checks, package discovery or the unbounded input loop.
interface Cli {
	setupEditorSubmitHandler(): void;
	defaultEditor: { onSubmit(text: string): Promise<void> };
	getUserInput(): Promise<string>;
	createExtensionUIContext(): ExtensionUIContext;
	editorContainer: { children: unknown[] };
	renderer: { requestRender(): void };
	themeController: { applyFromSettings(): void };
	footerDataProvider: { dispose(): void };
	completeProviderAuthentication(provider: string, name: string, type: string, model: AgentSession["model"]): Promise<void>;
	updateAvailableProviderCount(): void;
}

interface Selector {
	refreshStatusSuccess: boolean;
	refreshStatusMessage: string;
	errorMessage?: string;
	handleInput(key: string): void;
}

const terminal: Terminal = {
	columns: 100, rows: 36, kittyProtocolActive: false,
	start: noop, stop: noop, write: noop, moveBy: noop, hideCursor: noop, showCursor: noop,
	clearLine: noop, clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop,
	setProgramStatus: noop, drainInput: async () => {},
};

async function fixture(t: TestContext, initial = profile(true)) {
	const { agentDir, file } = virtualHome(t, initial);
	const cwd = join(agentDir, "work");
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { isReviewedModelCatalogVersion } = await import("../../mpep/shared/model-catalog-compat.ts");
	assert.ok(isReviewedModelCatalogVersion(sdk.VERSION), `Unreviewed Pi SDK: ${sdk.VERSION}`);
	assert.equal(sdk.getAgentDir(), agentDir);
	const runtime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(), allowModelNetwork: false,
	});
	await runtime.setRuntimeApiKey(provider, "synthetic-key");
	const model = runtime.getModel(provider, id);
	assert.ok(model);
	const original = Reflect.get(runtime, "recomposeProvider");
	const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
	const wav = (marker: number) => wavFromPcm(Buffer.alloc(3200, marker), 16000, 1);
	const endpoint = fakeEndpoint(wav);
	const stream = runtime.streamSimple.bind(runtime);
	const send: typeof stream = (target, context, options) => stream(target, context, { ...options, fetch: endpoint.transport });
	t.mock.method(runtime, "streamSimple", send);
	const decoded: number[] = [];
	const reader: TrackReader = {
		async readTracks(path, select) {
			assert.ok(typeof path === "string" && path.startsWith(cwd));
			const source = { durationSeconds: 0.1, width: 0, height: 0, sourceFps: 0, hasAudio: true };
			assert.ok(select(source).audio);
			const marker = basename(path) === "seed.wav" ? 101 : 201;
			decoded.push(marker);
			return { source, frames: [], audio: { mimeType: "audio/wav", startSeconds: 0, data: wav(marker) } };
		},
	};
	const media = await import("../../mpep/shared/media/index.ts");
	const preferences = await import("../../mpep/manager/preferences.ts");
	t.mock.method(media, "createMediaReader", () => reader);
	t.mock.method(preferences, "isPluginEnabled", () => true);
	const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
	const errors: string[] = [];
	const events: string[] = [];
	let beforeSend: (() => Promise<void>) | undefined;
	const factory: ExtensionFactory = pi => {
		mediaReader(pi);
		pi.on("before_provider_request", async () => {
			const action = beforeSend;
			beforeSend = undefined;
			await action?.();
		});
		pi.on("session_start", event => { events.push(`start:${event.reason}`); });
		pi.on("session_shutdown", event => { events.push(`shutdown:${event.reason}`); });
		pi.on("model_select", () => { events.push("select"); });
	};
	const settingsManager = sdk.SettingsManager.inMemory();
	const loader = new sdk.DefaultResourceLoader({
		cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noThemes: true,
		noPromptTemplates: true, extensionFactories: [factory], systemPrompt: "Memory only", appendSystemPrompt: [],
	});
	const empty = async () => ({ extensions: [], prompts: [], skills: [], themes: [], installFailures: [] });
	Reflect.set(loader, "packageManager", { resolve: empty, resolveExtensionSources: empty });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const services = { cwd, agentDir, settingsManager, resourceLoader: loader, modelRuntime: runtime, diagnostics: [] };
	const { session } = await sdk.createAgentSessionFromServices({
		services, sessionManager: sdk.SessionManager.inMemory(cwd), tools: ["read_media"], model,
	});
	const host = new sdk.AgentSessionRuntime(session, services, async () => assert.fail("Unexpected session change"));
	const cli = new sdk.InteractiveMode(host, { terminal, tuiMode: "regular", initialThemeSetting: "system" }) as unknown as Cli;
	const report = (message: string) => { errors.push(message); };
	Object.assign(cli, {
		showError: report, showWarning: report, showStatus: noop, setupAutocompleteProvider: noop,
		showLoadedResources: noop, setupExtensionShortcuts: noop, rebuildChatFromMessages: noop,
		resetExtensionUI: noop, applyRuntimeSettings: noop,
	});
	cli.themeController.applyFromSettings = noop;
	cli.renderer.requestRender = noop;
	t.after(async () => {
		cli.footerDataProvider.dispose();
		session.dispose();
		await runtime.dispose();
		assert.equal(Reflect.get(runtime, "recomposeProvider"), original);
		assert.deepEqual(errors, []);
	});
	cli.setupEditorSubmitHandler();
	const submit = (text: string) => cli.defaultEditor.onSubmit(text);
	await session.bindExtensions({ mode: "tui", uiContext: cli.createExtensionUIContext(), onError: e => report(e.error) });
	assert.deepEqual(events.splice(0), ["start:startup"]);
	const loaded = () => Reflect.get(runtime, "config").getProvider(provider);

	async function selector() {
		const reads = file.reads;
		const done = Promise.withResolvers<Selector>();
		cli.renderer.requestRender = () => {
			const current = cli.editorContainer.children[0] as Selector;
			if (current?.refreshStatusSuccess || current?.errorMessage) done.resolve(current);
		};
		await submit("/model");
		const current = await done.promise;
		cli.renderer.requestRender = noop;
		assert.equal(current.refreshStatusMessage, "Model catalogs refreshed.");
		assert.equal(file.reads, reads + 1);
		current.handleInput("\x1b");
		assert.equal(cli.editorContainer.children[0], cli.defaultEditor);
		assert.equal(session.model, model);
		assert.deepEqual(events, []);
	}

	async function reload() {
		await submit("/reload");
		assert.deepEqual(events.splice(0), ["shutdown:reload", "start:reload"]);
		assert.deepEqual(errors, []);
	}

	async function turn(label: string, call?: string) {
		// Only an explicitly interleaved /model may read the profile during a turn.
		const reads = file.reads + (beforeSend ? 1 : 0);
		const start = endpoint.wire.length;
		const count = decoded.length;
		endpoint.issue(call);
		await submit(label);
		await session.prompt(await cli.getUserInput());
		assert.equal(file.reads, reads, "Requests must not reload models.json");
		const wire = endpoint.wire.slice(start);
		assert.equal(wire.length, label.startsWith("/") ? 0 : call ? 2 : 1);
		return { wire, decoded: decoded.slice(count) };
	}

	// Use the CLI's post-auth catalog step only. No login, credentials or UI dialog.
	async function refreshOtherProvider() {
		const before = runtime.getProvider(provider);
		const done = Promise.withResolvers<void>();
		let updates = 0;
		const observer = t.mock.method(cli, "updateAvailableProviderCount", () => {
			if (++updates === 2) done.resolve();
		});
		await cli.completeProviderAuthentication("anthropic", "Other", "api_key", session.model);
		await done.promise;
		observer.mock.restore();
		assert.equal(runtime.getProvider(provider), before);
	}
	return {
		file, turn, loaded, selector, reload, refreshOtherProvider,
		refreshBeforeSend() { beforeSend = selector; },
	};
}

const allowed = (...markers: number[]) => ({ audio: true, markers });
const blocked = { audio: false, markers: [] };
const denied = { wire: [blocked, blocked], decoded: [] };

test("CLI audio: /model refresh then Esc revokes both replay and new reads before /reload", async t => {
	const { file, turn, loaded, selector, reload } = await fixture(t);
	assert.deepEqual(await turn("seed", "seed"), { wire: [allowed(), allowed(101)], decoded: [101] });
	file.text = profile(false);
	assert.deepEqual(await turn("edited only"), { wire: [allowed(101)], decoded: [] });
	assert.equal(loaded().models[0]["media-reader"].audio, true);
	await selector();
	assert.equal(loaded().models[0]["media-reader"].audio, false);
	const refreshed = await turn("after selector", "new");
	await reload();
	const reloaded = await turn("after reload", "retry");
	t.diagnostic(JSON.stringify({ refreshed, reloaded }));
	assert.deepEqual(reloaded, denied);
	assert.deepEqual(refreshed, denied);
});

test("CLI audio: unchanged opt-in, override priority, replay controls and provider-scoped refresh", async t => {
	const { file, turn, loaded, selector, refreshOtherProvider } = await fixture(t);
	await selector();
	assert.deepEqual(await turn("seed", "seed"), { wire: [allowed(), allowed(101)], decoded: [101] });
	await turn("/m-audio pause");
	file.text = profile(false, true);
	await selector();
	assert.deepEqual(await turn("paused"), { wire: [allowed()], decoded: [] });
	await turn("/m-audio resume");
	assert.deepEqual(await turn("resumed"), { wire: [allowed(101)], decoded: [] });
	file.text = profile(true, false);
	await refreshOtherProvider();
	assert.equal(loaded().modelOverrides[id]["media-reader"].audio, false);
	assert.deepEqual(await turn("not recomposed"), { wire: [allowed(101)], decoded: [] });
	await selector();
	assert.deepEqual(await turn("override disabled", "new"), denied);
	// Pi collapses duplicate keys. Its final true cannot restore a revoked grant.
	file.text = profile(true).replace('"audio":true', '"audio":false,"audio":true');
	await selector();
	assert.deepEqual(await turn("ambiguous", "retry"), denied);
});

test("CLI audio: revocation while the payload hook waits invalidates the pending replay and grant", async t => {
	const { file, turn, loaded, refreshBeforeSend } = await fixture(t);
	assert.deepEqual(await turn("seed", "seed"), { wire: [allowed(), allowed(101)], decoded: [101] });
	file.text = profile(false);
	refreshBeforeSend();
	const { wire, decoded } = await turn("in flight", "new");
	assert.equal(loaded().models[0]["media-reader"].audio, false);
	// The first declaration was projected before the refresh. Its WAV was not.
	assert.deepEqual(wire[0].markers, []);
	assert.deepEqual(wire[1], blocked);
	assert.deepEqual(decoded, []);
});

test("CLI audio: /model cannot grant audio that the strict session rules denied", async t => {
	const { file, turn, selector, reload } = await fixture(t, profile(true, false));
	file.text = profile(true);
	await selector();
	assert.deepEqual(await turn("still denied", "new"), denied);
	await reload();
	assert.deepEqual(await turn("strictly enabled", "retry"), { wire: [allowed(), allowed(201)], decoded: [201] });
});
