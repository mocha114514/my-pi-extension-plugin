import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createMediaReader, type MediaFrame } from "../../../mpep/shared/media/index.ts";
import { decodeAudio, wavFromPcm } from "../../../mpep/shared/media/audio/read.ts";
import { parseProbe } from "../../../mpep/shared/media/ffmpeg/probe.ts";
import { runMediaProcess } from "../../../mpep/shared/media/ffmpeg/process.ts";
import { collectFrames, frameArgs } from "../../../mpep/shared/media/video/read.ts";
import {
	checkFrameSource, frameBatches, frameFilters, frameSlotCount, planFrames,
} from "../../../mpep/shared/media/video/sampling.ts";

const phone = parseProbe(Buffer.from(JSON.stringify({
	format: { start_time: "7.5", duration: "11.5" },
	streams: [{
		index: 0, codec_type: "video", width: 1920, height: 1080,
		start_time: "7.5", duration: "4", avg_frame_rate: "50/2",
		side_data_list: [{ rotation: 90 }], tags: { rotate: "90" },
	}],
})));

test("phone display matrix: validate portrait pixels, autorotate once, crop before resizing", () => {
	assert.deepEqual(phone.probe, { durationSeconds: 4, width: 1080, height: 1920, sourceFps: 25, hasAudio: false });
	const plan = planFrames({
		frameIndices: [7, 0, 7],
		crop: { x: 1, y: 1501, width: 800, height: 400 },
		size: { width: 320, height: 160 },
	});
	const video = checkFrameSource(plan, phone);
	assert.deepEqual(frameBatches(plan), [[0, 7]]);
	const args = frameArgs("phone.mp4", video, plan, plan.points);
	assert.ok(!args.includes("-ss") && !args.includes("-noautorotate"));
	assert.ok(!args.some((arg) => arg.startsWith("-display_rotation")));
	const filters = args[args.indexOf("-vf") + 1];
	assert.doesNotMatch(filters, /transpose|rotate=/);
	assert.match(filters, /crop=800:400:1:1501:exact=1,scale=320:160/);
	assert.throws(() => checkFrameSource({ ...plan, crop: { x: 1080, y: 0, width: 1, height: 1 } }, phone), RangeError);
});

test("sampling uses half-open slots and rational source PTS, not nominal FPS", () => {
	const interval = { startSeconds: 1, endSeconds: 2 };
	const plan = planFrames({ ...interval, count: 4 });
	assert.deepEqual(plan.points, [1, 1.25, 1.5, 1.75]);
	assert.deepEqual(planFrames({ ...interval, fps: 4 }).points, plan.points);
	assert.deepEqual(frameBatches(planFrames({ timestamps: [100, 1, 2, 1] })), [[1, 2], [100]]);
	const args = frameArgs("vfr.mp4", checkFrameSource(plan, phone), plan, plan.points);
	assert.ok(args.includes("-start_at_zero") && args.includes("-copyts"));
	assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "file");
	assert.equal(args[args.indexOf("-ss") + 1], "1.000000");

	// Only the packet boundaries are relevant; no external codecs are needed.
	const image = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
	const frames = new Map<number, MediaFrame>();
	collectFrames({
		data: Buffer.concat([image, image, image, image]),
		stats: Buffer.from("1010 1/1000 5\n1010 1/1000 5\n1451 1/1000 5\n2000 1/1000 5\n"),
	}, plan, frames);
	assert.deepEqual([...frames.keys()], [1.01, 1.451]);
	assert.throws(() => collectFrames({ data: image, stats: Buffer.from("1010 1/1000 6") }, plan, frames));
});

test("FPS sampling respects the microsecond end after a long seek with fractional rates", () => {
	const range = { startSeconds: 3600, endSeconds: 3600.8 };
	const exact = planFrames({ ...range, fps: 20 });
	assert.equal(exact.points.length, 16);
	assert.equal(exact.points.at(-1), 3600.75);
	assert.equal(planFrames({ ...range, endSeconds: 3600.800001, fps: 20 }).points.length, 17);
	assert.equal(planFrames({ ...range, fps: 2.5 }).points.length, 2);
	assert.equal(planFrames({ ...range, fps: 2.51 }).points.length, 3);
});

for (const [fps, slots, startSeconds] of [
	[24, 16, 0],
	[30, 128, 0],
	[30, 128, 3600.125],
	[24000 / 1001, 16, 3600.0000004],
	[30000 / 1001, 128, 7.0000006],
]) {
	test(`FPS ${fps} at ${startSeconds}s: slot ${slots} is excluded on the filter clock`, () => {
		const boundary = startSeconds + slots / fps;
		for (const delta of [-1, 0, 1]) {
			const range = { startSeconds, endSeconds: boundary + delta / 1e6, fps };
			const expected = delta > 0 ? slots + 1 : slots;
			assert.equal(frameSlotCount(range, fps), expected, `offset ${delta}us`);
			if (expected > 128) {
				assert.throws(() => planFrames(range), /128 frames/);
				continue;
			}
			const plan = planFrames(range);
			assert.equal(plan.points.length, expected);
			const filters = frameFilters(plan, plan.points);
			const ticks = [...filters.matchAll(/gt\(PTS,(\d+)\)/g)].map(match => Number(match[1]));
			assert.deepEqual(ticks, plan.points.map(time => Math.round(time * 1e6)));
			assert.ok(ticks.at(-1)! < Math.round(range.endSeconds * 1e6));
		}
	});
}

test("FPS sampling rejects oversized plans before allocating sample points", () => {
	for (const fps of [129, 1e12, Number.MAX_VALUE]) {
		assert.throws(() => planFrames({ startSeconds: 0, endSeconds: 1, fps }), /128 frames/);
	}
});

test("different exact ordinals with identical source PTS remain different frames", () => {
	const plan = planFrames({ frameIndices: [7, 0, 7] });
	const first = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
	const second = Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]);
	const frames = new Map<number, MediaFrame>();
	collectFrames({
		data: Buffer.concat([first, second]),
		stats: Buffer.from("40 1/1000 5\n40 1/1000 5\n"),
	}, plan, frames);
	assert.deepEqual([...frames.values()].map(frame => frame.timestampSeconds), [0.04, 0.04]);
	assert.deepEqual([...frames.values()].map(frame => frame.data), [first, second]);
	assert.throws(() => collectFrames({
		data: first, stats: Buffer.from("40 1/1000 5\n"),
	}, plan, new Map()), /Frame index out of range/);
});

test("PCM WAV reports actual RIFF size, sample layout and data length", () => {
	const pcm = Buffer.alloc(400 * 2 * 2, 0x18);
	const wav = wavFromPcm(pcm, 16000, 2);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), wav.length - 8);
	assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(wav.readUInt32LE(16), 16);
	assert.equal(wav.readUInt16LE(20), 1);
	assert.equal(wav.readUInt16LE(22), 2);
	assert.equal(wav.readUInt32LE(24), 16000);
	assert.equal(wav.readUInt32LE(28), 64000);
	assert.equal(wav.readUInt16LE(32), 4);
	assert.equal(wav.readUInt16LE(34), 16);
	assert.equal(wav.toString("ascii", 36, 40), "data");
	assert.equal(wav.readUInt32LE(40), pcm.length);
	assert.deepEqual(wav.subarray(44), pcm);
	assert.throws(() => wavFromPcm(Buffer.alloc(3), 16000, 1));
});

test("WAV preflight: rounded metadata at capacity delegates to the exact PCM byte budget", async t => {
	// Inspect the pipe budget without constructing a 64 MiB recording.
	const mediaProcess = await import("../../../mpep/shared/media/ffmpeg/process.ts");
	const budgets: number[] = [];
	t.mock.method(mediaProcess, "runMediaProcess", async (_binary: string, _args: string[], limit: number) => {
		budgets.push(limit);
		return { data: Buffer.alloc(4), stats: Buffer.alloc(0) };
	});
	const pcmBytes = 64 * 1024 * 1024 - 44;
	for (const [rate, channels, startSeconds] of [
		[44100, 2, 0],         // The last microsecond rounds up by about 0.472 us.
		[16000, 2, 3600.125],  // Half a microsecond at a nonzero offset.
		[16000, 1, 0],         // Exact decimal time, inexact binary product.
		[24000, 1, 5.25],
		[48000, 2, 0],         // Rounds down; the next tick is already too large.
	]) {
		const samples = pcmBytes / (2 * channels);
		const end = startSeconds + samples / rate;
		function decode(duration: string, endSeconds = Number(duration)) {
			// A standalone WAV can have a duration but no stream time origin.
			// The separate short-track test covers an explicit audio end.
			const info = parseProbe(Buffer.from(JSON.stringify({
				format: { duration },
				streams: [{ index: 0, codec_type: "audio", duration, sample_rate: String(rate), channels }],
			})));
			assert.equal(info.audio?.endSeconds, undefined);
			return decodeAudio("unused", "sample", info, { startSeconds, endSeconds });
		}
		const before = budgets.length;
		const rounded = end.toFixed(6);
		assert.equal((await decode(rounded)).data.length, 48);
		assert.equal(budgets.at(-1), pcmBytes);
		await assert.rejects(decode((end + 1e-6).toFixed(6)), /Audio output limit/);
		await assert.rejects(decode((end + 1 / rate).toFixed(6)), /Audio output limit/);
		// A user-selected end inside a longer source is not rounded probe metadata.
		await assert.rejects(decode((end + 1).toFixed(6), end + 0.25e-6), /Audio output limit/);
		assert.equal(budgets.length, before + 1);
	}
});

test("short audio uses its playback end for preflight only; silence and the WAV limit still count", async t => {
	const range = { startSeconds: 0, endSeconds: 600 };
	function source(start: string | undefined, duration: string | undefined, origin?: string) {
		return parseProbe(Buffer.from(JSON.stringify({
			format: { start_time: origin, duration: "600" },
			streams: [
				{ index: 0, codec_type: "video", width: 32, height: 32, start_time: "7", duration: "600" },
				{ index: 1, codec_type: "audio", start_time: start, duration, sample_rate: "48000", channels: 2 },
			],
		})));
	}
	const filters: string[] = [];
	let overflow = false;
	t.mock.method(childProcess, "spawn", (_binary: string, args: string[]) => {
		filters.push(args[args.indexOf("-af") + 1]);
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
		queueMicrotask(() => {
			if (overflow) {
				// One block beyond the PCM budget, still smaller than 64 MiB without the header.
				const chunk = Buffer.alloc(1024 * 1024);
				for (let i = 0; i < 63; i++) child.stdout.emit("data", chunk);
				child.stdout.emit("data", chunk.subarray(40));
			} else {
				child.stdout.emit("data", Buffer.alloc(8));
			}
			child.emit("close", 0);
		});
		return child;
	});
	const decode = (info: ReturnType<typeof source>) => decodeAudio(process.execPath, "sample", info, range);
	for (const info of [
		source(undefined, "60", "7"), source("7", undefined, "7"), source("7", "60"),
		source("407", "60", "7"), // 400 seconds of leading silence alone exceed the budget.
	]) await assert.rejects(decode(info), /Audio output limit/);
	assert.equal(filters.length, 0);

	const delayed = source("17", "60", "7");
	assert.equal(delayed.audio?.endSeconds, 70);
	await decode(delayed);
	assert.match(filters[0], /first_pts=0,atrim=end_sample=28800000$/);
	const understated = source("7", "0.000020", "7");
	assert.equal((await decode(understated)).data.length, 44 + 8);
	// A shorter stream may round up at capacity. Never truncate a longer
	// request to the estimate to make oversize output appear successful.
	const rounded = source("7", "380.435488", "7");
	const atCapacity = () => decodeAudio(process.execPath, "sample", rounded, { ...range, sampleRate: 44100 });
	assert.equal((await atCapacity()).data.length, 44 + 8);
	assert.match(filters.at(-1)!, /atrim=end_sample=26460000$/);
	overflow = true;
	await assert.rejects(decode(understated), /Media output limit/);
	await assert.rejects(atCapacity(), /Media output limit/);
});

test("reject non-local input, bad samples and absent audio before decoding", async () => {
	const reader = createMediaReader("unused");
	for (const name of ["https://example.invalid/a.mp4", "file://host/video", "\\\\server\\share\\clip", "pipe:0"]) {
		await assert.rejects(reader.probe(name), /Expected a local media file/);
	}
	await assert.rejects(reader.readFrames("unused", { timestamps: [NaN] }), RangeError);
	await assert.rejects(reader.readFrames("unused", { frameIndices: [1.5] }), RangeError);
	await assert.rejects(reader.readFrames("unused", { startSeconds: 0, endSeconds: 1, count: 129 }), RangeError);
	await assert.rejects(reader.readAudio("unused", { startSeconds: 1, endSeconds: 1 }), RangeError);
	await assert.rejects(decodeAudio("unused", "unused", phone, { startSeconds: 0, endSeconds: 1 }), /no audio/);
	await assert.rejects(runMediaProcess("ffmpeg", [], 16), /Invalid local media executable/);
});

test("abort targets only the owned child and waits for close without exposing its arguments", async (t) => {
	const kills: string[] = [];
	const child = Object.assign(new EventEmitter(), {
		pid: 123, exitCode: null, signalCode: null,
		stdout: new EventEmitter(), stderr: new EventEmitter(),
		kill: (signal: string) => kills.push(signal),
	});
	const spawn = t.mock.method(childProcess, "spawn", () => child);
	const controller = new AbortController();
	const result = runMediaProcess(process.execPath, ["private"], 16, controller.signal);
	const rejected = assert.rejects(result, { name: "AbortError", message: "Media read aborted" });
	controller.abort("private");
	assert.deepEqual(kills, ["SIGKILL"]);
	child.emit("close", null);
	await rejected;
	assert.equal(spawn.mock.callCount(), 1);
});
