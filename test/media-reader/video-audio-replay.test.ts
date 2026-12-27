import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join, normalize } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Inspect the final SDK bytes, including native items absent from Pi's public types.
type Item = Record<string, any>;
type Order = "VA" | "AV" | "LA" | "AL";
const text = (id: string, value: string, extra = {}) => ({
	type: "message", role: "assistant", status: "completed", id, phase: "commentary",
	content: [{ type: "output_text", text: value, annotations: [], ...extra }],
});
const first = text("msg_a", "First");
const second = text("msg_b", "Second");
const gaps = {
	adjacent: [],
	plain: [first],
	cited: [text("msg_cite", "See [1]", {
		annotations: [{ type: "url_citation", url: "https://source.invalid/doc", start_index: 4, end_index: 7 }],
	})],
	messages: [first, second],
	parts: [{ ...first, content: [...first.content, ...second.content] }],
	logprobs: [text("msg_log", "First", { logprobs: [] })],
};
const call = (name: string, call_id: string, args = {}) => ({
	type: "function_call", name, call_id, id: "fc_" + call_id, status: "completed", arguments: JSON.stringify(args),
});

type Host = "bundle" | "dist";
type Loader = import("@earendil-works/pi-coding-agent").DefaultResourceLoader;

/** Use Pi's file loader, not three factories imported by the test's jiti/register.
 * Only the media I/O module is synthetic. Each plugin must resolve the real
 * shared/tool-audio.ts itself, including the video bridge's dynamic import. */
function manifestFixture(t: TestContext, makeReader: () => unknown) {
	const root = join(process.cwd(), "mpep");
	const manifest: string[] = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8")).pi.extensions;
	const selected = ["./responses-ws/index.ts", "./responses-openai-hosted-tools/index.ts", "./media-reader/index.ts"];
	const paths = manifest.filter(path => selected.includes(path)).map(path => join(root, path));
	assert.deepEqual(paths, selected.map(path => join(root, path)));

	// Pi's loaders do not see the test runner's module mocks. Expose the
	// synthetic reader for this fixture only, never a plugin or replay helper.
	const readerKey = "fixture-reader-" + randomUUID();
	Object.defineProperty(globalThis, readerKey, { value: makeReader, configurable: true });
	t.after(() => { Reflect.deleteProperty(globalThis, readerKey); });
	const reader = join(root, "shared", "media", "reader.ts");
	const shared = join(root, "shared", "tool-audio.ts");
	const imports: string[] = [];
	function source(path: fs.PathOrFileDescriptor) {
		if (typeof path !== "string") return;
		const file = normalize(path);
		if (file === reader) return `export const createReader = globalThis[${JSON.stringify(readerKey)}];`;
		if (file === shared || paths.includes(file)) imports.push(file);
	}
	async function load(loader: Loader) {
		const loaded: ReturnType<Loader["getExtensions"]> = await loader["loadFinalExtensionSet"](paths, undefined);
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(loaded.extensions.map(ext => ext.path), paths);
		assert.deepEqual(imports, [paths[0], paths[1], shared, paths[2], shared], "separate Pi module graphs");
		loader["extensionsResult"] = loaded;
	}
	return { source, load };
}

interface Scenario {
	host?: Host;
	order: Order;
	gap: Item[];
	http?: boolean;
	metadata?: boolean;
	revoke?: "tool" | "receipt";
	deny?: boolean;
	repeat?: boolean;
	edit?: (items: Item[]) => void;
}

async function exercise(t: TestContext, scenario: Scenario) {
	const { order, gap, http, metadata, revoke, repeat, edit } = scenario;
	const native = order.includes("V");
	const dir = join(process.cwd(), "vb-test", "mixed-audio-" + randomUUID());
	const previous = process.env;
	process.env = {
		HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_CLOUD_API_KEY: "offline-vertex",
		JITI_FS_CACHE: "false",
	};
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		process.env = previous;
	});
	const { resolve } = await import("import-meta-resolve");
	const entry = resolve("@earendil-works/pi-coding-agent", pathToFileURL(join(process.cwd(), "package.json")).href);
	const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(
		scenario.host === "bundle" ? new URL("./bundle/index.js", entry).href : entry
	);
	const { isReviewedModelCatalogVersion } = await import("../../mpep/shared/model-catalog-compat.ts");
	assert.ok(isReviewedModelCatalogVersion(sdk.VERSION), `Unreviewed Pi SDK: ${sdk.VERSION}`);
	const ai = await import("@earendil-works/pi-ai");
	assert.equal(sdk.getAgentDir(), dir);
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	t.after(() => modelRuntime.dispose());
	const base = modelRuntime.getModels("openai").find(m => m.api === "openai-responses");
	assert.ok(base);
	const model = { ...base, baseUrl: "https://fixture.invalid/v1" };
	await modelRuntime.setRuntimeApiKey(model.provider, "offline-fixture");
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false },
	});
	const { wavFromPcm } = await import("../../mpep/shared/media/audio/read.ts");
	const audio = wavFromPcm(Buffer.alloc(640, 7), 16000, 1);
	const video = wavFromPcm(Buffer.alloc(640, 9), 16000, 1);
	const reads: string[] = [];
	const makeReader = () => ({
		async probe(file: string) {
			const isVideo = file.endsWith(".mp4");
			return {
				durationSeconds: isVideo ? 3 : 0.02, width: isVideo ? 640 : 0, height: isVideo ? 360 : 0,
				sourceFps: isVideo ? 24 : 0, hasAudio: true,
			};
		},
		async readAudio(file: string) {
			reads.push(file);
			return { startSeconds: 0, mimeType: "audio/wav", data: file.endsWith(".mp4") ? video : audio };
		},
	});
	const manifest = scenario.host && manifestFixture(t, makeReader);
	if (!manifest) {
		const media = await import("../../mpep/shared/media/index.ts");
		t.mock.method(media, "createMediaReader", makeReader);
	}
	const { ResponsesWS } = await import("openai/resources/responses/ws");
	const { Type } = await import("typebox");

	// Inject a late mutation between the validated splice and the audio overlay.
	let edits = 0;
	if (edit) {
		const bridge = await import("../../mpep/responses-openai-hosted-tools/video-read/replay.ts");
		const guard = bridge.guardVideoPayload;
		t.mock.method(bridge, "guardVideoPayload", (...args: Parameters<typeof guard>) => {
			const outgoing = guard(...args);
			if (outgoing.input.some(item => item.type === "video_read_call_output")) {
				edits++;
				edit(outgoing.input);
			}
			return outgoing;
		});
	}

	const frames: Item[][] = [];
	const pairAt = native ? 2 : 1;
	const videoType = metadata ? "video_metadata_call" : "video_read_call";
	function respond(input: Item[]) {
		const n = frames.push(input);
		const id = "resp_" + n;
		let output: Item[];
		if (native && n === 1) {
			output = [call("attach_video", "attach", { path: "clip.mp4" })];
		} else if (n === pairAt) {
			const video_id = input.flatMap(item => Array.isArray(item.content) ? item.content : [])
				.find(part => part.type === "input_video_reference")?.video_id;
			const other = native ? {
				type: videoType, id: "v_1", execution: "client", call_id: "video", video_id,
				...(metadata ? {} : { status: "completed", start_seconds: 0, end_seconds: 0.02, modalities: ["audio"] }),
			} : call("lookup", "other");
			const read = call("read_media", "audio", { path: "sample.wav", audio: true });
			output = order[0] === "A" ? [read, ...gap, other] : [other, ...gap, read];
		} else if (repeat && n === pairAt + 1) {
			output = [call("lookup", "followup")];
		} else output = [text("msg_done", "Done")];
		return [
			{ type: "response.created", response: { id, status: "in_progress" } },
			...output.flatMap((item, output_index) => [
				{ type: "response.output_item.added", item, output_index },
				{ type: "response.output_item.done", item, output_index },
			]),
			{ type: "response.completed", response: { id, status: "completed", output } },
		];
	}
	class Socket extends EventEmitter {
		readonly platformSocket = this;
		readyState = 0;
		send(bytes: string) {
			assert.ok(!http);
			const request = JSON.parse(bytes);
			assert.equal(request.type, "response.create");
			for (const event of respond(request.input)) this.emit("message", JSON.stringify(event), false);
		}
		close(code = 1000) {
			if (this.readyState === 3) return;
			this.readyState = 3;
			this.emit("close", code, "");
		}
		terminate() { this.close(1006); }
	}
	// Pi's separate plugin loaders can resolve the CommonJS SDK instead of the test's ESM export.
	const clients = new Set([ResponsesWS]);
	if (manifest) clients.add(createRequire(import.meta.url)("openai/resources/responses/ws").ResponsesWS);
	const sockets = t.mock.fn(() => {
		const socket = new Socket();
		queueMicrotask(() => {
			socket.readyState = 1;
			socket.emit("open");
		});
		return socket;
	});
	for (const Client of clients) {
		t.mock.method(Client.prototype as unknown as { _createSocket(): Socket }, "_createSocket", sockets);
	}
	const fetches = t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
		assert.ok(http, "unexpected HTTP fallback");
		const request = await new Request(...args).json() as Item;
		const data = respond(request.input).map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
		return new Response(data, { headers: { "content-type": "text/event-stream" } });
	});
	const read = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
		if (args[0] === join(dir, "mpep-cache", "plugins.json")) return JSON.stringify({
			version: 1, enabled: { "responses-ws": true, "responses-openai-hosted-tools": true, "media-reader": true },
		});
		return manifest?.source(args[0]) ?? read(...args);
	});
	t.mock.method(fs.promises, "readFile", async (file: string) => {
		assert.equal(file, join(dir, "models.json"));
		const models = [{
			id: model.id, ws: !http, "media-reader": { audio: true },
			"openai-hosted-tools": { video_read: native, web_search: true },
		}];
		return JSON.stringify({ providers: { openai: { models } } });
	});
	syncBuiltinESMExports();

	const sessionManager = sdk.SessionManager.inMemory(dir);
	const resourceLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager });
	const observe = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "lookup", label: "Lookup", description: "Synthetic ordinary tool", parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text", text: "found" }], details: {} }; },
		});
		pi.on("turn_end", event => {
			if (!revoke || event.toolResults[0]?.toolName !== "read_media") return;
			if (revoke === "tool") pi.setActiveTools(["attach_video", "lookup"]);
			else sessionManager.appendContextEdit(event.toolResultEntryIds[0], { content: "replaced" });
		});
	};
	if (manifest) {
		await manifest.load(resourceLoader);
	} else {
		const loaded = resourceLoader.getExtensions();
		const bus = sdk.createEventBus();
		const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
		const { default: ws } = await import("../../mpep/responses-ws/index.ts");
		const { default: hosted } = await import("../../mpep/responses-openai-hosted-tools/index.ts");
		const { default: reader } = await import("../../mpep/media-reader/index.ts");
		for (const factory of [ws, hosted, reader, observe]) {
			loaded.extensions.push(await loadExtensionFromFactory(factory, dir, bus, loaded.runtime));
		}
	}
	const { session } = await sdk.createAgentSession({
		cwd: dir, agentDir: dir, model, modelRuntime, sessionManager, resourceLoader, settingsManager,
		tools: manifest ? ["attach_video", "read_media"] : ["attach_video", "read_media", "lookup"],
	});
	t.after(() => session.dispose());
	const errors: string[] = [];
	await session.bindExtensions({ mode: "print", onError: event => errors.push(event.error) });
	await session.prompt("Inspect");
	assert.deepEqual(errors, []);
	assert.equal(sockets.mock.callCount(), http ? 0 : 1);
	assert.equal(fetches.mock.callCount(), http ? frames.length : 0);
	assert.equal(edits, edit ? 1 : 0);
	assert.equal(frames.length, pairAt + (repeat ? 2 : 1));
	const last = session.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "stop");
	assert.deepEqual(reads, [join(dir, "sample.wav"), ...(native && !metadata ? [join(dir, "clip.mp4")] : [])]);

	for (const input of frames.slice(pairAt)) {
		// Count bytes over the entire frame, not just the expected result.
		const encoded = JSON.stringify(input);
		const ordinary = input.filter(item => item.type === "function_call_output" && item.call_id === "audio");
		assert.equal(ordinary.length, 1);
		const parts = input.flatMap(item => Array.isArray(item.output)
			? item.output.filter((part: Item) => part.type === "input_audio").map((part: Item) => [item.call_id, part.audio_url])
			: []);
		const expected = scenario.deny ? [] : [["audio", "data:audio/wav;base64," + audio.toString("base64")]];
		assert.equal(parts.length, expected.length, "ordinary WAV count");
		assert.deepEqual(parts, expected, "ordinary WAV and owner");
		assert.equal(encoded.split(audio.toString("base64")).length - 1, expected.length);
		const results = input.filter(item => item.type === videoType + "_output");
		assert.deepEqual(results.map(item => item.call_id), native ? ["video"] : []);
		if (native && !metadata) {
			assert.equal(results[0].output.audio.audio_url, "data:audio/wav;base64," + video.toString("base64"));
		}
		assert.equal(encoded.split(video.toString("base64")).length - 1, native && !metadata ? 1 : 0);
		if (native && !edit) {
			const index = input.findIndex(item => item.call_id === (order === "VA" ? "video" : "audio"));
			assert.ok(index >= 0);
			assert.deepEqual(input.slice(index + 1, index + 1 + gap.length), gap, "raw replay stays intact");
		}
	}
}

for (const host of ["bundle", "dist"] as const) {
	test("mixed audio HTTP: Pi manifest / " + host + " / V → text → A", t =>
		exercise(t, { host, order: "VA", gap: gaps.plain, http: true }));

	// The first request after the mixed batch must carry the WAV, without another user turn.
	for (const http of [false, true]) {
		const transport = http ? "HTTP" : "WS";
		test(`mixed audio ${transport}: Pi manifest / ${host} / V → phase:null → A`, t => exercise(t, {
			host, http, order: "VA", metadata: !http, gap: [{ ...first, phase: null }],
		}));
	}
}
test("mixed audio: an unknown replay phase still blocks the ordinary WAV", t => exercise(t, {
	host: "bundle", order: "VA", metadata: true, gap: [{ ...first, phase: "unknown" }], deny: true,
}));
for (const order of ["VA", "AV", "LA", "AL"] as const) {
	for (const [name, gap] of Object.entries(gaps)) {
		test("mixed audio WS: " + order + " / " + name, t => exercise(t, { order, gap }));
	}
}
for (const order of ["VA", "AV"] as const) {
	test("mixed audio HTTP: " + order + " / later continuation", t =>
		exercise(t, { order, gap: gaps.cited, http: true, repeat: true }));
	test("mixed audio: " + order + " / metadata", t => exercise(t, { order, gap: gaps.parts, metadata: true }));
	test("mixed audio: " + order + " / unknown boundary", t =>
		exercise(t, { order, gap: [{ type: "unrecognized_call", id: "unknown" }], deny: true }));
}
for (const revoke of ["tool", "receipt"] as const) {
	test("mixed audio: revoked " + revoke, t => exercise(t, { order: "VA", gap: gaps.cited, revoke, deny: true }));
}
// Even a plain Pi-shaped gap needs provenance when a native call is present.
// Copying every property of the real call must not transfer its authority.
for (const copy of ["wire", "descriptors"]) {
	test("mixed audio: reject an unverified anchor copied by " + copy, t => exercise(t, {
		order: "AV", gap: gaps.plain, deny: true,
		edit(input) {
			const i = input.findIndex(item => item.type === "function_call" && item.call_id === "audio");
			assert.ok(i >= 0);
			input[i] = copy === "wire" ? structuredClone(input[i])
				: Object.defineProperties({}, Object.getOwnPropertyDescriptors(input[i]));
		},
	}));
}
for (const change of ["copy", "edit", "move", "forged", "result", "copied result"]) {
	test("mixed audio: reject late " + change, t => exercise(t, {
		order: "VA", gap: gaps.cited, deny: true,
		edit(input) {
			const i = input.findIndex(item => item.id === "msg_cite");
			assert.ok(i > 0);
			if (change === "copy") input[i] = structuredClone(input[i]);
			if (change === "edit") input[i].content[0].text = "edited";
			if (change === "move") [input[i], input[i + 1]] = [input[i + 1], input[i]];
			if (change === "forged") input[i] = { ...input[i], verified: true };
			if (change === "copied result") {
				const index = input.findIndex(item => item.type === "function_call_output" && item.call_id === "audio");
				assert.ok(index >= 0);
				input[index] = { ...input[index] };
			}
			if (change === "result") {
				const receipt = input.find(item => item.type === "function_call_output" && item.call_id === "audio");
				assert.ok(receipt);
				receipt.name = "wrong";
			}
		},
	}));
}

// Keep the first session's *original* objects (not a clone) and reuse all
// public IDs. A shared implementation must not make its grant transferable.
test("mixed audio: exact batch from another instance is not a local receipt", async t => {
	let foreign: Item[] = [];
	await t.test("original owner", child => exercise(child, {
		order: "AV", gap: gaps.plain,
		edit(input) {
			const start = input.findIndex(item => item.type === "function_call" && item.call_id === "audio");
			assert.ok(start >= 0);
			foreign = input.slice(start, start + 5);
		},
	}));
	assert.equal(foreign.length, 5);
	await t.test("new owner, same IDs", child => exercise(child, {
		order: "AV", gap: gaps.plain, deny: true,
		edit(input) {
			const start = input.findIndex(item => item.type === "function_call" && item.call_id === "audio");
			assert.ok(start >= 0);
			input.splice(start, foreign.length, ...foreign);
		},
	}));
});

test("mixed audio: a forged receipt cannot provide its own verifier", t => exercise(t, {
	order: "AV", gap: gaps.plain, deny: true,
	edit(input) {
		const i = input.findIndex(item => item.type === "function_call" && item.call_id === "audio");
		assert.ok(i >= 0);
		const symbols = Object.getOwnPropertySymbols(input[i]);
		assert.equal(symbols.length, 1);
		const fake = { check() { assert.fail("never dispatch a method from a receipt"); } };
		input[i] = Object.defineProperty({ ...input[i] }, symbols[0], { value: fake });
	},
}));

// Simulate another installation before each fresh graph initializes. Neither
// a stale protocol nor an accessor may be invoked, replaced or upgraded.
for (const conflict of ["old version", "conflicting accessor"]) {
	test("mixed audio: " + conflict + " fails closed", async t => {
		const slot = Symbol.for("mpep.media.replay-span.v1");
		const descriptor = Object.getOwnPropertyDescriptor;
		const forbidden = () => assert.fail("incompatible replay protocol invoked");
		const value = Object.freeze(conflict === "old version"
			? { version: 0, bind: forbidden, issue: forbidden, check: forbidden }
			: { version: 1, bind: forbidden, issue: forbidden, get check() { return forbidden(); } });
		let lookups = 0;
		t.mock.method(Object, "getOwnPropertyDescriptor", (object: object, key: PropertyKey) => {
			if (object !== globalThis || key !== slot) return descriptor(object, key);
			lookups++;
			return { value, configurable: false, writable: false, enumerable: false };
		});
		await exercise(t, { host: "dist", http: true, order: "AV", gap: gaps.plain, deny: true });
		assert.equal(lookups, 2);
	});
}
