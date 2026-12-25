import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createMediaTool } from "../../mpep/media-reader/tool/definition.ts";
import { planFrames } from "../../mpep/media-reader/tool/request.ts";
import { parseProbe } from "../../mpep/shared/media/ffmpeg/probe.ts";
import { createReader } from "../../mpep/shared/media/reader.ts";
import { executeVideoCall } from "../../mpep/responses-openai-hosted-tools/video-read/executor.ts";

function metadata(sar: unknown, video: object = {}) {
	return Buffer.from(JSON.stringify({
		format: { duration: "10" },
		streams: [{
			index: 0, codec_type: "video", width: 720, height: 576, avg_frame_rate: "24/1",
			sample_aspect_ratio: sar, ...video,
		}],
	}));
}

const crop = { x: 399, y: 319, width: 320, height: 256 };

test("pixel aspect: correct the whole region only after cropping, without changing explicit sizes", () => {
	const { probe } = parseProbe(metadata("64:45"));
	assert.deepEqual(planFrames({ frameIndices: [7] }, probe), {
		frameIndices: [7], size: { width: 720, height: 405 },
	});
	assert.deepEqual(planFrames({ timestamps: [1.25], crop }, probe), {
		timestamps: [1.25], crop, size: { width: 320, height: 180 },
	});
	const size = { width: 1024, height: 400 };
	assert.deepEqual(planFrames({ frameIndices: [0], crop, size }, probe), { frameIndices: [0], crop, size });
	assert.throws(() => planFrames({ count: 1, crop: { ...crop, x: 401 } }, probe), /crop must fit/);
});

test("pixel aspect: narrow pixels and quarter-turn rotation invert the correction, not the crop grid", () => {
	const narrow = parseProbe(metadata("3:4")).probe;
	assert.deepEqual(planFrames({ count: 2 }, narrow).size, { width: 540, height: 576 });
	const area = { x: 320, y: 400, width: 256, height: 320 };
	for (const rotation of [90, 270, -90]) {
		const video = { side_data_list: [{ rotation }], tags: { rotate: "180" } };
		const { probe } = parseProbe(metadata("64:45", video));
		assert.deepEqual([probe.width, probe.height], [576, 720]);
		assert.deepEqual(planFrames({ count: 1 }, probe).size, { width: 405, height: 720 });
		assert.deepEqual(planFrames({ fps: 2, startSeconds: 1, endSeconds: 3, crop: area }, probe), {
			fps: 2, startSeconds: 1, endSeconds: 3, crop: area, size: { width: 180, height: 320 },
		});
		assert.throws(() => planFrames({ count: 1, crop: { ...area, x: 321 } }, probe), /crop must fit/);
	}
	const legacy = parseProbe(metadata("3:4", { tags: { rotate: "90" } })).probe;
	assert.deepEqual(planFrames({ count: 1 }, legacy).size, { width: 576, height: 540 });
	const half = parseProbe(metadata("64:45", { side_data_list: [{ rotation: 180 }] })).probe;
	assert.deepEqual(planFrames({ count: 1 }, half).size, { width: 720, height: 405 });
});

test("pixel aspect: missing, square and unreliable SAR keep the original default", () => {
	for (const sar of [undefined, "1:1", "8:8", "N/A", "0:1", "1:0", "-1:2", "1:2:3", "4/3", "1.5:1", "999999999999999999:1", 2]) {
		const { probe } = parseProbe(metadata(sar));
		assert.deepEqual(planFrames({ timestamps: [1] }, probe), { timestamps: [1] });
		const large = parseProbe(metadata(sar, { width: 4096, height: 2160 })).probe;
		assert.deepEqual(planFrames({ count: 1 }, large).size, { width: 2048, height: 1080 });
	}
	const tilted = parseProbe(metadata("64:45", { side_data_list: [{ rotation: 45 }] })).probe;
	assert.equal(planFrames({ count: 1 }, tilted).size, undefined);
});

test("pixel aspect: shrink inside the former default bounds and keep at least one pixel", () => {
	for (const [width, height, sar, expectedWidth, expectedHeight] of [
		[4096, 2160, "2:1", 2048, 540],
		[4096, 2160, "1:2", 1024, 1080],
		[2048, 2048, "1:2", 1024, 2048],
		[2049, 2049, "2:1", 2048, 1024],
		[9, 3, "8:1", 9, 1],
		[3, 9, "1:8", 1, 9],
	] as const) {
		const { probe } = parseProbe(metadata(sar, { width, height }));
		assert.deepEqual(planFrames({ count: 1 }, probe).size, { width: expectedWidth, height: expectedHeight });
	}
	const large = parseProbe(metadata("64:45", { width: 4096, height: 2160 })).probe;
	assert.deepEqual(planFrames({ count: 1, crop }, large).size, { width: 320, height: 180 });
});

test("pixel aspect: actual read_media planning with synthetic probe and packets; shared reads stay unscaled", async t => {
	const input = await import("../../mpep/shared/media/ffmpeg/input.ts");
	const processes = await import("../../mpep/shared/media/ffmpeg/process.ts");
	t.mock.method(input, "localMediaFile", async () => ({ file: "synthetic", checkRevision: async () => {} }));
	const filters: string[] = [];
	const probe = metadata("64:45");
	t.mock.method(processes, "runMediaProcess", async (binary: string, args: string[]) => {
		if (binary === "mock-probe") {
			assert.match(args[args.indexOf("-show_entries") + 1], /\bsample_aspect_ratio\b/);
			return { data: probe, stats: Buffer.alloc(0) };
		}
		assert.equal(binary, "mock-decoder");
		filters.push(args[args.indexOf("-vf") + 1]);
		return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), stats: Buffer.from("30 1/24 4\n") };
	});
	const reader = createReader(async () => ({ ffprobe: "mock-probe", ffmpeg: "mock-decoder" }));
	const tool = createMediaTool({
		getReader: () => reader,
		requireAccess: () => ({ mode: "full", model: { id: "demo", provider: "mock", api: "mock" } }),
		stageAudio: () => assert.fail("No audio requested"),
	});
	const ctx = { cwd: resolve("virtual") } as ExtensionToolContext;
	const result = await tool.execute("demo", { path: "synthetic.mp4", frameIndices: [30], crop }, undefined, undefined, ctx);
	assert.match(filters[0], /crop=320:256:399:319:exact=1,scale=320:180,setsar=1/);
	const original = { width: 720, height: 576, sourceFps: 24, durationSeconds: 10, hasAudio: false };
	assert.deepEqual(result.details, { ...original, timestamps: [1.25] });
	assert.deepEqual(result.structuredContent, {
		...original, frames: [{ type: "image", mimeType: "image/jpeg", data: "/9j/2Q==", timestampSeconds: 1.25 }],
	});
	assert.match(JSON.stringify(result.content[0]), /Original size: 720x576 px/);
	assert.deepEqual(await reader.probe("synthetic"), original);
	await reader.readFrames("synthetic", { frameIndices: [30], crop });
	assert.doesNotMatch(filters[1], /scale=/);

	// The native client protocol shares the probe and decoder, not read_media's
	// default sizing policy. Send it the same source and crop without a size.
	const client = { video_id: "v", call_id: "c", id: "item", execution: "client" } as const;
	const sources = new Map([["v", { path: "synthetic" }]]);
	const meta = await executeVideoCall({ ...client, type: "video_metadata_call" }, sources, reader);
	assert.deepEqual(meta.output, { width: 720, height: 576, duration_seconds: 10, source_fps: 24, has_audio: false });
	const native = await executeVideoCall({
		...client, type: "video_read_call", status: "completed", start_seconds: 1, end_seconds: 2,
		modalities: ["frames"], frames: { fps: 1, crop },
	}, sources, reader);
	assert.deepEqual(native.output, { frames: [{ timestamp_seconds: 1.25, image_url: "data:image/jpeg;base64,/9j/2Q==" }] });
	assert.match(filters[2], /crop=320:256:399:319:exact=1,setsar=1/);
	assert.doesNotMatch(filters[2], /scale=/);
});
