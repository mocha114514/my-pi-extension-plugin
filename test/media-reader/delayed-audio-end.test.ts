import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { resolve as resolveModule } from "import-meta-resolve";
import { planFrames, planInterval, type MediaInput } from "../../mpep/media-reader/tool/request.ts";
import { parseProbe } from "../../mpep/shared/media/ffmpeg/probe.ts";
import { createReader } from "../../mpep/shared/media/reader.ts";

function delayed(origin = "0", start = "0.1", length = "4.1", video = "4") {
	return Buffer.from(JSON.stringify({
		format: { start_time: origin, duration: "4.2" },
		streams: [
			{ index: 0, codec_type: "video", width: 32, height: 32, start_time: origin, duration: video },
			{
				index: 1, codec_type: "audio", sample_rate: "16000", channels: 1,
				start_time: start, duration: length,
			},
		],
	}));
}

// The adjacent binary64 values on either side of 4.2, not adjacent clock ticks.
const before = 4.199999999999999;
const after = 4.200000000000001;

test("delayed audio: subtract the container origin before comparing playback ends", () => {
	for (const [origin, start] of [["7.200000", "7.300000"], ["-60.3", "-60.2"], ["60", "60.1"]]) {
		const { probe, audio } = parseProbe(delayed(origin, start));
		assert.equal(probe.durationSeconds, 4.2);
		assert.equal(audio?.endSeconds, 4.2);
		assert.throws(() => planInterval({ endSeconds: after }, probe), /endSeconds/);
		assert.deepEqual(planFrames({ timestamps: [before] }, probe), { timestamps: [before] });
		assert.throws(() => planFrames({ timestamps: [4.2] }, probe), /timestamp/);
	}
});

test("delayed audio: neither a longer container nor a shorter track replaces the selected playback end", () => {
	const short = parseProbe(delayed("0", "0.1", "4.099999"));
	assert.equal(short.probe.durationSeconds, 4.199999);
	assert.throws(() => planInterval({ endSeconds: 4.2 }, short.probe), /endSeconds/);
	const finer = parseProbe(delayed("0", "0.1", "4.0999999"));
	assert.throws(() => planInterval({ endSeconds: 4.2 }, finer.probe), /endSeconds/);

	const longerVideo = parseProbe(delayed("0", "0.1", "4.1", "5"));
	assert.equal(longerVideo.audio?.endSeconds, 4.2);
	assert.equal(planInterval({ endSeconds: 5 }, longerVideo.probe).endSeconds, 5);
});

test("read_media: Pi accepts the exact delayed end, not the next instant or an empty interval", async t => {
	const cwd = resolve("virtual-delayed-media");
	const env = process.env;
	process.env = {
		PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd,
		GOOGLE_CLOUD_API_KEY: "offline-vertex",
	};
	t.after(() => { process.env = env; });
	t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const sdk = await import("@earendil-works/pi-coding-agent");
	assert.equal(sdk.getAgentDir(), cwd);
	const { loadExtensionFromFactory } = await import(new URL(
		"./core/extensions/loader.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
	).href);

	// Isolate preferences, the call grant and the receipt. Keep Pi's registration,
	// the tool's selection and the shared probe, audio plan and filters intact.
	t.mock.method(await import("../../mpep/manager/preferences.ts"), "isPluginEnabled", () => true);
	t.mock.method(await import("../../mpep/shared/i18n/settings.ts"), "readLanguageMode", () => "auto");
	t.mock.method(await import("../../mpep/media-reader/access/permissions.ts"), "installMediaPermissions", () => ({
		requireAccess: () => ({ mode: "full", model: { api: "test", provider: "test", id: "test" } }),
	}));
	t.mock.method(await import("../../mpep/shared/tool-audio.ts"), "createToolAudioStore", () => ({
		register: (id: string) => ({ version: 1, key: "test", sourceToolCallId: id }),
	}));
	const reader = createReader(async () => ({ ffprobe: "probe", ffmpeg: "decode" }));
	t.mock.method(await import("../../mpep/shared/media/index.ts"), "createMediaReader", () => reader);
	t.mock.method(await import("../../mpep/shared/media/ffmpeg/input.ts"), "localMediaFile", async (file: string) => {
		assert.equal(file, resolve(cwd, "delayed.mp4"));
		return { file, async checkRevision() {} };
	});
	const filters: string[] = [];
	const processes = await import("../../mpep/shared/media/ffmpeg/process.ts");
	t.mock.method(processes, "runMediaProcess", async (binary: string, args: string[]) => {
		if (binary === "probe") return { data: delayed(), stats: Buffer.alloc(0) };
		assert.equal(binary, "decode");
		assert.equal(args[args.indexOf("-map") + 1], "0:1");
		assert.ok(args.includes("-af"));
		filters.push(args[args.indexOf("-af") + 1]);
		return { data: Buffer.alloc(2), stats: Buffer.alloc(0) };
	});

	const { default: mediaReader } = await import("../../mpep/media-reader/index.ts");
	const runtime = sdk.createExtensionRuntime();
	const extension = await loadExtensionFromFactory(mediaReader, cwd, sdk.createEventBus(), runtime);
	const runner = new sdk.ExtensionRunner(
		[extension], runtime, cwd, sdk.SessionManager.inMemory(cwd), {} as ModelRegistry,
	);
	t.after(() => runner.invalidate());
	const [tool] = sdk.wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
	assert.equal(tool.name, "read_media");
	const read = (bounds: Partial<MediaInput>) => tool.execute("call", { path: "delayed.mp4", audio: true, ...bounds });

	await read({});
	await assert.rejects(read({ endSeconds: 4.200001 }), /endSeconds/);
	await read({ endSeconds: 4.2 });
	const full = "atrim=start=0.000000:end=4.200000,asetpts=PTS-0.000000/TB,"
		+ "aresample=16000:first_pts=0,atrim=end_sample=67200";
	assert.deepEqual(filters, [full, full]);

	await read({ endSeconds: before });
	await read({ startSeconds: 1, endSeconds: 4.199999 });
	assert.match(filters.at(-1)!, /^atrim=start=1\.000000:end=4\.199999,/);
	await assert.rejects(read({ endSeconds: after }), /endSeconds/);
	await assert.rejects(read({ startSeconds: 4.2 }), /startSeconds/);
	await assert.rejects(read({ startSeconds: 4.2, endSeconds: 4.2 }), /greater than/);
	await assert.rejects(read({ startSeconds: before, endSeconds: 4.2 }), /non-empty/);
	await assert.rejects(read({ timestamps: [4.2] }), /timestamp/);
	assert.equal(filters.length, 4);
});
