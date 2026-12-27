import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionToolContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolve as resolveModule } from "import-meta-resolve";
import { createMediaTool, getMediaDeclaration } from "../../mpep/media-reader/tool/definition.ts";
import type { MediaInput } from "../../mpep/media-reader/tool/request.ts";
import { createReader } from "../../mpep/shared/media/reader.ts";

const MiB = 1024 * 1024;
const cwd = resolve(process.platform === "win32" ? "C:/virtual-media" : "/virtual-media");
const path = "sample.mp4";
const imageLimit = /Images exceed 12 MiB/;
type Packet = [pts: number, bytes: number];

// Exercise the real plans, packet parser and frame map. Only the local file
// and the probe/decoder pipes are synthetic; count decoder launches, not images.
async function fixture(t: TestContext, packets: (batch: number) => Packet[]) {
	const input = await import("../../mpep/shared/media/ffmpeg/input.ts");
	const processes = await import("../../mpep/shared/media/ffmpeg/process.ts");
	const limits: number[] = [];
	const audio: string[] = [];
	t.mock.method(input, "localMediaFile", async () => ({ file: resolve(cwd, path), async checkRevision() {} }));
	t.mock.method(processes, "runMediaProcess", async (binary: string, args: string[], limit: number) => {
		if (binary === "probe") {
			const streams = [
				{ index: 0, codec_type: "video", width: 3840, height: 2160, duration: "320" },
				{ index: 1, codec_type: "audio", sample_rate: "8000", channels: 1, duration: "320" },
			];
			return { data: Buffer.from(JSON.stringify({ streams, format: { duration: "320" } })), stats: Buffer.alloc(0) };
		}
		if (args.includes("-af")) {
			audio.push("decode");
			return { data: Buffer.alloc(2), stats: Buffer.alloc(0) };
		}
		assert.ok(args.includes("-vf"));
		if (limit <= 0) throw new RangeError("Media output limit exceeded");
		const batch = packets(limits.length);
		limits.push(limit);
		assert.ok(batch.length <= Number(args[args.indexOf("-frames:v") + 1]));
		const data = Buffer.alloc(batch.reduce((sum, [, size]) => sum + size, 0));
		let offset = 0;
		for (const [, size] of batch) {
			data.writeUInt16BE(0xffd8, offset);
			offset += size;
			data.writeUInt16BE(0xffd9, offset - 2);
		}
		const stats = Buffer.from(batch.map(([pts, size]) => `${pts} 1/1 ${size}\n`).join(""));
		return { data, stats };
	});
	const reader = createReader(async () => ({ ffprobe: "probe", ffmpeg: "decode" }));
	const tool = createMediaTool({
		getReader: () => reader,
		requireAccess: () => ({ mode: "full", model: { api: "test", provider: "test", id: "test" } }),
		stageAudio() {
			audio.push("stage");
			return { version: 1, key: "synthetic", sourceToolCallId: "call" };
		},
	});
	const execute = (options: Partial<MediaInput>) => tool.execute(
		"call", { path, ...options }, undefined, undefined, { cwd } as ExtensionToolContext,
	);
	return { reader, execute, limits, audio };
}

// Load the production extension and issue a basic, non-native grant through Pi.
async function host(t: TestContext, reader: ReturnType<typeof createReader>) {
	const previous = process.env;
	t.after(() => { process.env = previous; });
	process.env = {
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const sdk = await import("@earendil-works/pi-coding-agent");
	const preferences = await import("../../mpep/manager/preferences.ts");
	const language = await import("../../mpep/shared/i18n/settings.ts");
	const config = await import("../../mpep/media-reader/config.ts");
	const media = await import("../../mpep/shared/media/index.ts");
	t.mock.method(preferences, "isPluginEnabled", () => true);
	t.mock.method(language, "readLanguageMode", () => "en");
	t.mock.method(config, "loadMediaRules", async () => config.emptyMediaRules());
	t.mock.method(media, "createMediaReader", () => reader);
	const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
	const { loadExtensionFromFactory } = await import(new URL(
		"./core/extensions/loader.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
	).href);
	const runtime = sdk.createExtensionRuntime();
	runtime.getActiveTools = () => ["read_media"];
	const extension = await loadExtensionFromFactory(mediaReader, cwd, sdk.createEventBus(), runtime);
	const runner = new sdk.ExtensionRunner(
		[extension], runtime, cwd, sdk.SessionManager.inMemory(cwd), {} as ModelRegistry,
	);
	t.after(async () => {
		await runner.emit({ type: "session_shutdown", reason: "quit" });
		runner.invalidate();
	});
	await runner.emit({ type: "session_start", reason: "startup" });
	const registered = runner.getAllRegisteredTools().find(tool => tool.definition.name === "read_media");
	assert.ok(registered);
	const tool = sdk.wrapRegisteredTool(registered, runner);
	return async (id: string) => {
		const input = { path, count: 16 };
		await runner.emitContext([{
			role: "system", content: "", timestamp: 1, toolsAdded: [getMediaDeclaration("basic")],
		}]);
		await runner.emitMessageEnd({ type: "message_end", message: {
			role: "assistant", api: "openai-responses", provider: "test", model: "test",
			content: [{ type: "toolCall", id, name: tool.name, arguments: input }],
			stopReason: "toolUse", timestamp: 2,
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} });
		const decision = await runner.emitToolCall({ type: "tool_call", toolName: tool.name, toolCallId: id, input });
		assert.ok(!decision?.block);
		return tool.execute(id, input, undefined);
	};
}

test("read_media: stop sparse decoding only when even the smallest replacements cannot fit", async t => {
	let size = 2 * MiB;
	const { reader, limits } = await fixture(t, batch => [[batch * 20, size]]);
	const execute = await host(t, reader);
	await assert.rejects(execute("large"), imageLimit);
	const large = limits.length;
	limits.length = 0;
	size = 384 * 1024;
	const result = await execute("small");
	t.diagnostic(`count:16, 2 MiB: ${large} batches; 384 KiB: ${limits.length} batches`);
	assert.equal(limits.length, 16);
	assert.equal(result.content.filter(item => item.type === "image").length, 16);
	// At 10 batches six replacements can still rescue the read. At 11,
	// six 2 MiB images must survive alongside five nonempty replacements.
	assert.equal(large, 11);
});

test("read_media: two replacements in one later batch can restore exactly 12 MiB before audio", async t => {
	const batches: Packet[][] = [
		[[0, 6 * MiB]], [[20, 7 * MiB]], [[40, 13 * MiB]], [[20, 3 * MiB], [40, 3 * MiB]],
	];
	const { execute, audio, limits } = await fixture(t, i => batches[i]);
	// The first two slots return only one packet. The last two can each replace one.
	const result = await execute({ timestamps: [0, 1, 20, 40, 60, 61], audio: true });
	assert.deepEqual(limits, [64, 58, 51, 38].map(size => size * MiB));
	assert.deepEqual(result.details.timestamps, [0, 20, 40]);
	const images = result.content.filter(item => item.type === "image");
	assert.deepEqual(images.map(image => Buffer.byteLength(image.data, "base64")), [6 * MiB, 3 * MiB, 3 * MiB]);
	assert.deepEqual(audio, ["decode", "stage"]);
});

test("read_media: a short time read ignores filtered packets and counts repeated source PTS once", async t => {
	const batches: Packet[][] = [
		[[19, 7 * MiB]], [[85, 7 * MiB]], [[85, 7 * MiB]], [[300, 7 * MiB]],
	];
	const { execute, limits } = await fixture(t, i => batches[i]);
	const result = await execute({ count: 4, startSeconds: 20, endSeconds: 300 });
	assert.equal(limits.length, 4);
	assert.deepEqual(result.details.timestamps, [85]);
});

test("read_media: exact ordinals sharing a PTS still count separately at final validation", async t => {
	const { execute, limits, audio } = await fixture(t, () => [[1, 6 * MiB], [1, 6 * MiB + 1]]);
	await assert.rejects(execute({ frameIndices: [0, 1, 1], audio: true }), imageLimit);
	assert.equal(limits.length, 1);
	assert.deepEqual(audio, []);
});

test("read_media: a definite mixed overflow skips the remaining video and audio", async t => {
	const { execute, limits, audio } = await fixture(t, i => [[i * 64, 7 * MiB]]);
	await assert.rejects(execute({ count: 5, audio: true }), imageLimit);
	assert.deepEqual(audio, []);
	assert.equal(limits.length, 4);
});

test("read_media: the exhausted shared pipe still takes priority before another batch", async t => {
	const { execute, limits } = await fixture(t, i => [[i * 20, 32 * MiB]]);
	await assert.rejects(execute({ timestamps: [0, 20, 40] }), /Media output limit exceeded/);
	assert.deepEqual(limits, [64 * MiB, 32 * MiB]);
});

test("shared tracks: no implicit tool cap and only one selection and final validation", async t => {
	const { reader, limits } = await fixture(t, i => [[i * 80, 7 * MiB]]);
	const validateFrames = t.mock.fn();
	const select = t.mock.fn(() => ({ frames: { timestamps: [0, 80, 160, 240] }, validateFrames }));
	const { frames } = await reader.readTracks(path, select);
	assert.deepEqual(limits, [64, 57, 50, 43].map(size => size * MiB));
	assert.equal(select.mock.callCount(), 1);
	assert.equal(validateFrames.mock.callCount(), 1);
	assert.equal(validateFrames.mock.calls[0].arguments[0], frames);
});
