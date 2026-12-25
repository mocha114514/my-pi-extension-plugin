import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { TrackReader } from "../../mpep/shared/media/types.ts";
import type { ToolAudioStore } from "../../mpep/shared/tool-audio.ts";

interface RequestBody {
	tools?: { name?: string; parameters?: { properties?: Record<string, unknown> } }[];
	input: {
		type?: string;
		call_id?: string;
		output?: string | { type: string; audio_url?: string }[];
	}[];
}

function replayed(body: RequestBody) {
	return body.input.flatMap(item => {
		if (item.type !== "function_call_output" || !Array.isArray(item.output)) return [];
		return item.output.filter(part => part.type === "input_audio").map(part => [item.call_id, part.audio_url]);
	});
}

async function fixture(t: TestContext) {
	const previous = process.env;
	const root = join(process.cwd(), "vb-test");
	await mkdir(root, { recursive: true });
	const dir = await mkdtemp(join(root, "media-reader-session-"));
	const sessions = new Set<AgentSession>();
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	let disposeRuntime: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			for (const session of sessions) session.dispose();
			await disposeRuntime?.();
		} finally {
			process.env = previous;
			await rm(dir, { recursive: true, force: true });
		}
		assert.equal(network.mock.callCount(), 0);
	});
	// Isolate Pi before import, including the built-in Vertex availability check.
	process.env = {
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir, HOME: dir, USERPROFILE: dir,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	assert.equal(sdk.getAgentDir(), dir);
	const runtime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	disposeRuntime = () => runtime.dispose();
	const original = Reflect.get(runtime, "prepareRequest");
	const model = runtime.getModels("openai").find(item => item.api === "openai-responses");
	assert.ok(model);
	await runtime.setRuntimeApiKey(model.provider, "offline-openai");
	const models = [{ id: model.id, "media-reader": { audio: true } }];
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { openai: { models } } }));

	// Keep the production extension, tool, store and event pipeline. Only the
	// decoder is synthetic; observe store instances to verify actual eviction.
	const media = await import("../../mpep/shared/media/index.ts");
	const audio = await import("../../mpep/shared/tool-audio.ts");
	const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
	const stores: ToolAudioStore[] = [];
	const makeStore = audio.createToolAudioStore;
	t.mock.method(audio, "createToolAudioStore", (pi: Parameters<typeof makeStore>[0]) => {
		const store = makeStore(pi);
		stores.push(store);
		return store;
	});
	const source = { durationSeconds: 0.01, width: 0, height: 0, sourceFps: 0, hasAudio: true };
	const wav = (index: number) => wavFromPcm(Buffer.alloc(320, index), 16000, 1);
	const url = (index: number) => `data:audio/wav;base64,${wav(index).toString("base64")}`;
	let decoded = 0;
	const reader: TrackReader = {
		async readTracks(_file, select) {
			assert.deepEqual(select(source).audio, { startSeconds: 0, endSeconds: 0.01 });
			return { source, frames: [], audio: { data: wav(++decoded), startSeconds: 0, mimeType: "audio/wav" } };
		},
	};
	t.mock.method(media, "createMediaReader", () => reader);
	const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
	const { loadExtensionFromFactory } = await import(new URL(
		"./core/extensions/loader.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
	).href);

	// Pi serializes every request and parses the synthetic SSE reply itself.
	const requests: RequestBody[] = [];
	let nextCall: string | undefined;
	const transport: typeof fetch = async (input, init) => {
		requests.push(await new Request(input, init).json() as RequestBody);
		const id = nextCall;
		nextCall = undefined;
		const item = id ? {
			type: "function_call", name: "read_media", id: `fc_${id}`, call_id: id,
			arguments: JSON.stringify({ path: "synthetic.wav", audio: true }),
		} : {
			type: "message", id: `msg_${requests.length}`, role: "assistant", status: "completed",
			content: [{ type: "output_text", text: "Done", annotations: [] }],
		};
		const events = [
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { status: "completed", output: [item] } },
		];
		return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const stream = runtime.streamSimple.bind(runtime);
	const send: typeof stream = (target, context, options) => stream(target, context, { ...options, fetch: transport });
	t.mock.method(runtime, "streamSimple", send);

	const errors: string[] = [];
	const bind = (session: AgentSession) => session.bindExtensions({ mode: "print", onError: e => errors.push(e.error) });
	const create = async (onGrant?: () => void, beforePayload?: () => Promise<void>) => {
		const settingsManager = sdk.SettingsManager.inMemory();
		const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
		const loaded = loader.getExtensions();
		const factory: ExtensionFactory = pi => {
			mediaReader(pi);
			if (beforePayload) pi.on("before_provider_request", beforePayload);
			// This listener runs after the grant, before the tool consumes it.
			pi.on("tool_call", event => {
				if (event.toolName === "read_media") onGrant?.();
			});
		};
		loaded.extensions.push(await loadExtensionFromFactory(factory, dir, sdk.createEventBus(), loaded.runtime));
		const { session } = await sdk.createAgentSession({
			cwd: dir, agentDir: dir, modelRuntime: runtime, model, tools: ["read_media"],
			sessionManager: sdk.SessionManager.inMemory(dir, { id: "same" }), settingsManager, resourceLoader: loader,
		});
		sessions.add(session);
		await bind(session);
		return session;
	};
	const prompt = async (session: AgentSession, call?: string) => {
		const start = requests.length;
		nextCall = call;
		await session.prompt(call ?? "continue");
		assert.deepEqual(errors, []);
		assert.equal(requests.length - start, call ? 2 : 1);
		return requests.at(-1)!;
	};

	return {
		create, prompt, stores, sessions, runtime, original, ai, requests, errors, url,
		decoded: () => decoded,
		requestRead: (id: string) => { nextCall = id; },
	};
}

test("media lifecycle: disposing a Pi namesake preserves the live runner's grant, WAV and replay", async t => {
	const { create, prompt, stores, sessions, runtime, original, ai, url, decoded } = await fixture(t);
	const a = await create();
	let releaseA = false;
	const b = await create(() => {
		if (!releaseA) return;
		a.dispose();
		sessions.delete(a);
	});
	assert.notEqual(a.sessionManager, b.sessionManager);
	assert.equal(a.sessionId, b.sessionId);
	assert.equal(stores.length, 2);
	assert.deepEqual(replayed(await prompt(a, "a")), [["a", url(1)]]);
	assert.deepEqual(replayed(await prompt(b, "b1")), [["b1", url(2)]]);
	// Rebind a synthetic UI to the same live manager without starting a TUI.
	await b.bindExtensions({ mode: "tui", uiContext: { ...b.extensionRunner.getUIContext() } });
	assert.equal(b.extensionRunner.hasUI(), true);
	assert.deepEqual(replayed(await prompt(b)), [["b1", url(2)]]);

	releaseA = true;
	const result = await prompt(b, "b2");
	assert.equal(sessions.has(a), false);
	assert.equal(stores[0].hasClips(), false);
	assert.equal(stores[1].hasClips(), true, "A's dispose must not clear B's audio");
	assert.equal(decoded(), 3, "B's already granted call must still execute");
	const expected = [["b1", url(2)], ["b2", url(3)]];
	assert.deepEqual(replayed(result), expected);
	const later = await prompt(b);
	assert.ok(later.tools?.find(tool => tool.name === "read_media")?.parameters?.properties?.audio);
	assert.deepEqual(replayed(later), expected);

	// Direct SDK disposal skips session_shutdown. Both caches and the last
	// runtime overlay must still be released, even for identical session IDs.
	b.dispose();
	sessions.delete(b);
	assert.equal(stores[1].hasClips(), false);
	assert.equal(Reflect.get(runtime, "prepareRequest"), original);

	// Unlike an ID broadcast, explicit global cleanup includes live runners.
	const c = await create();
	assert.deepEqual(replayed(await prompt(c, "c")), [["c", url(4)]]);
	ai.cleanupSessionResources();
	assert.equal(stores[2].hasClips(), false);
	assert.equal(Reflect.get(runtime, "prepareRequest"), original);
});

test("media lifecycle: /m-audio controls future replay after a blocked Pi request, without submitting the draft", async t => {
	const { create, prompt, ai, errors, requests, requestRead, url, decoded, stores, sessions } = await fixture(t);
	const encoding = await import("../../mpep/media-reader/adapters/wav-encoding.ts");
	const makeEncoding = encoding.createWavEncoding;
	// Allow exactly one real encoded URL. Leave Pi's own retry policy enabled.
	let limit = url(1).length;
	t.mock.method(encoding, "createWavEncoding", () => makeEncoding(limit));
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let hold = false;
	const a = await create(undefined, async () => {
		if (!hold) return;
		entered.resolve();
		await release.promise;
	});
	const b = await create();
	assert.equal(a.sessionId, b.sessionId);
	assert.notEqual(a.sessionManager, b.sessionManager);
	assert.equal(a.autoRetryEnabled, true);
	const notices: string[] = [];
	let draft = "draft with /m-audio pause inside it";
	const bindUI = () => a.bindExtensions({
		mode: "tui",
		uiContext: {
			...a.extensionRunner.getUIContext(),
			notify: text => { notices.push(text); },
			getEditorText: () => draft,
			setEditorText: text => { draft = text; },
		},
	});
	await bindUI();
	const command = async (args: string) => {
		const before = structuredClone({ messages: a.messages, history: a.sessionManager.getBranch() });
		const count = [requests.length, decoded(), notices.length];
		await a.prompt(`/m-audio ${args}`);
		assert.equal(draft, "draft with /m-audio pause inside it");
		assert.deepEqual({ messages: a.messages, history: a.sessionManager.getBranch() }, before);
		assert.deepEqual([requests.length, decoded(), notices.length], [count[0], count[1], count[2] + 1]);
		assert.deepEqual(errors, []);
	};
	const blocked = async (read?: string) => {
		const start = requests.length;
		if (read) requestRead(read);
		await a.prompt(read ?? "continue");
		// A new tool call needs one request to issue it. The following request
		// containing the resulting WAVs must not reach the fake HTTP transport.
		assert.equal(requests.length - start, read ? 1 : 0);
		const last = a.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "error");
		assert.match(last.errorMessage ?? "", /MPEP_AUDIO_REPLAY_BLOCKED: .*\/m-audio pause/);
		assert.equal(ai.isRetryableAssistantError(last), false);
		assert.equal(ai.isContextOverflow(last, a.model!.contextWindow), false);
		assert.deepEqual(errors, []);
	};

	assert.deepEqual(replayed(await prompt(a, "a1")), [["a1", url(1)]]);
	await blocked("a2");
	await command("pause");
	await command("pause");
	assert.equal(stores[0].hasClips(), true);
	await bindUI();
	assert.deepEqual(replayed(await prompt(a)), []);
	assert.deepEqual(replayed(await prompt(b, "b1")), [["b1", url(3)]]);
	assert.deepEqual(replayed(await prompt(a, "a3")), [["a3", url(4)]]);
	await command("resume extra");
	assert.deepEqual(replayed(await prompt(a)), [["a3", url(4)]]);

	// The real previous onPayload hook waits after routing captured its plan.
	// Pause is immediate, but cannot revoke that plan or queue a continuation.
	hold = true;
	const inFlight = prompt(a);
	await entered.promise;
	try {
		await command("pause");
	} finally {
		hold = false;
		release.resolve();
	}
	assert.deepEqual(replayed(await inFlight), [["a3", url(4)]]);
	assert.deepEqual(replayed(await prompt(a)), []);
	assert.deepEqual(replayed(await prompt(b)), [["b1", url(3)]]);
	b.dispose();
	sessions.delete(b);
	assert.deepEqual(replayed(await prompt(a)), []);
	await command("resume");
	await command("resume");
	await blocked();
	limit *= 3;
	assert.deepEqual(replayed(await prompt(a)), [["a1", url(1)], ["a2", url(2)], ["a3", url(4)]]);
	assert.equal(decoded(), 4);
	assert.equal(a.autoRetryEnabled, true);
});
