import assert from "node:assert/strict";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import type { MediaMode } from "../../mpep/shared/media/access.ts";
import { decodeAudio } from "../../mpep/shared/media/audio/read.ts";
import type {
	MediaAudio, MediaFrame, MediaReader, ReadAudioOptions, ReadFramesOptions, VideoReader,
} from "../../mpep/shared/media/types.ts";
import type { ToolAudioRef } from "../../mpep/shared/tool-audio.ts";
import { MAX_FRAMES, type MediaInput } from "../../mpep/media-reader/tool/request.ts";
import { createMediaTool, getMediaDeclaration } from "../../mpep/media-reader/tool/definition.ts";

// The paths are lexical only. No actual media, profile, cache or decoder are used.
const cwd = resolve(process.platform === "win32" ? "C:/virtual-pi-workspace" : "/virtual-pi-workspace");
const filename = resolve(cwd, "footage", "sample clip.mp4");
const source = { durationSeconds: 10, width: 1920, height: 1080, sourceFps: 24, hasAudio: true };
const image = (timestampSeconds: number): MediaFrame => ({
	timestampSeconds, mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]),
});

const audioSource = { ...source, width: 0, height: 0, sourceFps: 0 };
const audioRef: ToolAudioRef = { version: 1, key: "test-only-ref", sourceToolCallId: "call" };
const wav = (startSeconds: number): MediaAudio => ({
	startSeconds, mimeType: "audio/wav", data: Buffer.from("stub-decoded-audio"),
});

function fixture(
	overrides: Partial<MediaReader> = {},
	expectedPath = filename,
	mode: MediaMode = "full",
) {
	const events: string[] = [];
	const reads: ReadFramesOptions[] = [];
	const audioReads: ReadAudioOptions[] = [];
	const staged: { id: string; audio: MediaAudio; source: "audio" | "video" }[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const reader: MediaReader & VideoReader = {
		async probe(path, signal) {
			events.push("probe");
			assert.equal(path, expectedPath);
			signals.push(signal);
			return overrides.probe ? overrides.probe(path, signal) : source;
		},
		async readFrames(path, options, signal) {
			events.push("read");
			reads.push(options);
			return overrides.readFrames ? overrides.readFrames(path, options, signal) : [image(3.125)];
		},
		async readVideo(path, select, signal) {
			const probe = await reader.probe(path, signal);
			const options = select(probe);
			const frames = options ? await reader.readFrames(path, options, signal) : [];
			return { source: probe, frames };
		},
		async readAudio(path, options, signal) {
			events.push("audio");
			assert.equal(path, expectedPath);
			signals.push(signal);
			audioReads.push(options);
			return overrides.readAudio ? overrides.readAudio(path, options, signal) : wav(options.startSeconds);
		},
	};
	const ctx = { cwd, hasUI: false, mode: "print" } as ExtensionToolContext;
	const tool = createMediaTool({
		getReader() {
			events.push("reader");
			return reader;
		},
		requireAccess(id, context) {
			assert.equal(id, "call");
			assert.equal(context, ctx);
			return { mode, model: { api: "test", provider: "test", id: "test" } };
		},
		stageAudio(id, audio, source) {
			events.push("stage");
			staged.push({ id, audio, source });
			return audioRef;
		},
	});
	function execute(input: Partial<MediaInput> = {}, signal?: AbortSignal) {
		return tool.execute("call", { path: "footage/sample clip.mp4", ...input }, signal, undefined, ctx);
	}
	return { tool, execute, signals, reads, audioReads, staged, events };
}

test("read_media: path alone requests metadata only, using Pi's cwd and the call grant", async () => {
	const { tool, execute, events } = fixture();
	assert.equal(tool.name, "read_media");
	assert.equal(tool.exposure ?? "direct", "direct");
	assert.equal(tool.defaultActive ?? true, true);
	const { content, details, structuredContent } = await execute();
	assert.ok(tool.outputSchema);
	assert.ok(Compile(tool.outputSchema).Check(structuredContent));
	assert.deepEqual(structuredContent, { ...source, frames: [] });
	assert.deepEqual(events, ["reader", "probe"]);
	assert.deepEqual(details, { ...source, timestamps: [] });
	assert.equal(content.length, 1);
	assert.equal(content[0].type, "text");
	assert.match(content[0].text, /10 s.*1920x1080.*24.*Audio track: present \(not included\)/s);
});

test("read_media: declarations expose only the allowed fields; registration accepts the full schema", () => {
	const { tool } = fixture();
	const basic = getMediaDeclaration("basic");
	const full = getMediaDeclaration("full");
	const audio = getMediaDeclaration("audio-only");
	const keys = (schema: object) => Object.keys((schema as { properties: object }).properties).sort();
	assert.deepEqual(full.parameters, tool.parameters);
	assert.deepEqual(keys(basic.parameters), keys(full.parameters).filter(key => key !== "audio"));
	assert.deepEqual(keys(audio.parameters), ["audio", "endSeconds", "path", "startSeconds"]);
	assert.ok(Compile(tool.parameters).Check({ path: filename, audio: true, count: 1 }));
	assert.doesNotMatch(basic.description, /audio:true/);
	assert.doesNotMatch(audio.description, /frameIndices|timestamps|fps|count/);
});

test("read_media: execution rechecks the granted schema before opening the file", async () => {
	const hidden = fixture({}, filename, "hidden");
	await assert.rejects(hidden.execute(), /unavailable/);
	assert.deepEqual(hidden.events, []);

	const basic = fixture({}, filename, "basic");
	for (const audio of [true, false]) await assert.rejects(basic.execute({ audio }), /Invalid read_media/);
	assert.deepEqual(basic.events, []);
	await basic.execute({ count: 1 });
	assert.deepEqual(basic.events, ["reader", "probe", "read"]);

	const only = fixture({ probe: async () => audioSource }, filename, "audio-only");
	await assert.rejects(only.execute({ audio: true, count: 1 }), /Invalid read_media/);
	await assert.rejects(only.execute({ timestamps: [1] }), /Invalid read_media/);
	assert.deepEqual(only.events, []);
});

test("read_media: audio-only access rejects video by its tracks even when no images were requested", async () => {
	const path = "disguised.wav";
	const { execute, events } = fixture({}, resolve(cwd, path), "audio-only");
	await assert.rejects(execute({ path }), /audio-only/);
	await assert.rejects(execute({ path, audio: true }), /audio-only/);
	assert.deepEqual(events, ["reader", "probe", "reader", "probe"]);
});

test("read_media: basic access permits audio metadata but neither listening nor nonexistent frames", async () => {
	const path = "sample.wav";
	const { execute, events, staged } = fixture({ probe: async () => audioSource }, resolve(cwd, path), "basic");
	const result = await execute({ path });
	assert.deepEqual(result.structuredContent, { ...audioSource, sourceFps: null, frames: [] });
	assert.deepEqual(result.details, { ...audioSource, timestamps: [] });
	assert.deepEqual(events, ["reader", "probe"]);
	await assert.rejects(execute({ path, audio: true }), /Invalid read_media/);
	await assert.rejects(execute({ path, count: 1 }), /no video stream/);
	assert.deepEqual(events, ["reader", "probe", "reader", "probe"]);
	assert.deepEqual(staged, []);
});

test("read_media: audio files allow metadata and bounded listening without frames", async () => {
	for (const mode of ["full", "audio-only"] as const) {
		const { execute, audioReads, staged, events } = fixture({ probe: async () => audioSource }, filename, mode);
		const metadata = await execute();
		assert.deepEqual(metadata.structuredContent, { ...audioSource, sourceFps: null, frames: [] });
		assert.deepEqual(metadata.details, { ...audioSource, timestamps: [] });
		assert.deepEqual(events, ["reader", "probe"]);

		const result = await execute({ audio: true, startSeconds: 1.25, endSeconds: 4 });
		assert.deepEqual(audioReads, [{ startSeconds: 1.25, endSeconds: 4 }]);
		assert.deepEqual(staged, [{ id: "call", source: "audio", audio: wav(1.25) }]);
		assert.deepEqual(result.details, { ...audioSource, timestamps: [], mpepAudio: [audioRef] });
		assert.deepEqual(result.structuredContent, metadata.structuredContent);
		assert.equal(result.content.length, 1);
		assert.equal(result.content[0].type, "text");
		assert.match(result.content[0].text, /WAV.*1\.25.*4/);
		assert.doesNotMatch(JSON.stringify(result.content), /test-only-ref|mpepAudio|stub-decoded-audio/);
		assert.ok(!JSON.stringify(result).includes(wav(1.25).data.toString("base64")));
	}
});

test("read_media: video permits listening alone, with optional bounds and no frame decode", async () => {
	const { execute, audioReads, signals, staged, reads } = fixture();
	const signal = new AbortController().signal;
	await execute({ audio: true }, signal);
	assert.deepEqual(signals, [signal, signal]);
	await execute({ audio: true, startSeconds: 2 });
	await execute({ audio: true, endSeconds: 4 });
	assert.deepEqual(audioReads, [
		{ startSeconds: 0, endSeconds: 10 },
		{ startSeconds: 2, endSeconds: 10 },
		{ startSeconds: 0, endSeconds: 4 },
	]);
	assert.deepEqual(staged.map(clip => clip.source), ["video", "video", "video"]);
	assert.deepEqual(reads, []);
});

test("read_media: frame and WAV reads share the interval; images keep their original timestamps", async () => {
	const { execute, events, reads, audioReads, staged } = fixture();
	const interval = { startSeconds: 2, endSeconds: 5 };
	const crop = { x: 100, y: 50, width: 240, height: 120 };
	const result = await execute({ audio: true, count: 1, crop, ...interval });
	assert.deepEqual(events, ["reader", "probe", "read", "audio", "stage"]);
	assert.deepEqual(reads, [{ count: 1, crop, ...interval }]);
	assert.deepEqual(audioReads, [interval]);
	assert.deepEqual(staged, [{ id: "call", source: "video", audio: wav(2) }]);
	assert.deepEqual(result.details, { ...source, timestamps: [3.125], mpepAudio: [audioRef] });
	assert.deepEqual(result.content.map(block => block.type), ["text", "text", "image"]);
	assert.deepEqual(result.structuredContent, {
		...source, frames: [{ type: "image", mimeType: "image/jpeg", data: "/9j/", timestampSeconds: 3.125 }],
	});
});

// Exercise the shared track pipeline without opening a file or starting a process.
// Four bytes stand in for a decoded stereo sample even at the 64 MiB boundary.
async function capacityFixture(t: TestContext) {
	const { createReader } = await import("../../mpep/shared/media/reader.ts");
	const input = await import("../../mpep/shared/media/ffmpeg/input.ts");
	const processes = await import("../../mpep/shared/media/ffmpeg/process.ts");
	const stages: string[] = [];
	const limits: number[] = [];
	const track = { sample_rate: "48000", channels: 2, start_time: "0", duration: "600" };
	const controls = { changed: false, badFrame: false };
	t.mock.method(input, "localMediaFile", async () => ({
		file: filename,
		async checkRevision() {
			if (controls.changed) throw new Error("Local media file unavailable");
		},
	}));
	t.mock.method(processes, "runMediaProcess", async (binary: string, args: string[], limit: number) => {
		if (binary === "probe") {
			stages.push("probe");
			const streams = [
				{ index: 0, codec_type: "video", width: 32, height: 32, duration: "600", nb_frames: "600" },
				{ index: 1, codec_type: "audio", ...track },
			];
			const format = { start_time: "0", duration: "600" };
			return { data: Buffer.from(JSON.stringify({ format, streams })), stats: Buffer.alloc(0) };
		}
		if (args.includes("-vf")) {
			stages.push("frames");
			const data = controls.badFrame ? Buffer.alloc(4) : Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
			return { data, stats: Buffer.from("0 1/1 4\n") };
		}
		stages.push("audio");
		limits.push(limit);
		return { data: Buffer.alloc(4), stats: Buffer.alloc(0) };
	});
	const reader = createReader(async () => ({ ffprobe: "probe", ffmpeg: "decode" }));
	const tool = createMediaTool({
		getReader: () => reader,
		requireAccess: () => ({ mode: "full", model: { api: "test", provider: "test", id: "test" } }),
		stageAudio() {
			stages.push("stage");
			return audioRef;
		},
	});
	const execute = (options: Partial<MediaInput>) => tool.execute(
		"call", { path: "sample.mp4", ...options }, undefined, undefined, { cwd } as ExtensionToolContext,
	);
	return { execute, track, controls, limits, stages };
}

test("read_media: reject a known oversized WAV before decoding any frames", async t => {
	const { execute, stages } = await capacityFixture(t);
	await assert.rejects(execute({ audio: true, timestamps: [0] }), /Audio output limit exceeded/);
	assert.deepEqual(stages.splice(0), ["probe"]);
	await assert.rejects(execute({ audio: true }), /Audio output limit exceeded/);
	assert.deepEqual(stages.splice(0), ["probe"]);
	await execute({ timestamps: [0] });
	assert.deepEqual(stages.splice(0), ["probe", "frames"]);
	await execute({ timestamps: [0], audio: true, endSeconds: 1 });
	assert.deepEqual(stages.splice(0), ["probe", "frames", "audio", "stage"]);
	await execute({ audio: true, endSeconds: 1 });
	assert.deepEqual(stages, ["probe", "audio", "stage"]);
});

test("read_media: mixed preflight counts short tracks and rounds only the metadata endpoint", async t => {
	const { execute, track, stages, limits } = await capacityFixture(t);
	const mixed = { audio: true, timestamps: [0] };
	const pcmBytes = 64 * 1024 * 1024 - 44;
	track.duration = "60";
	await execute(mixed);
	assert.deepEqual(stages.splice(0), ["probe", "frames", "audio", "stage"]);
	track.start_time = "400"; // Leading silence alone exceeds the budget.
	await assert.rejects(execute(mixed), /Audio output limit exceeded/);
	assert.deepEqual(stages.splice(0), ["probe"]);

	track.start_time = "0";
	track.sample_rate = "44100";
	const rounded = (pcmBytes / 4 / 44100).toFixed(6);
	track.duration = rounded;
	await execute(mixed);
	assert.deepEqual(stages.splice(0), ["probe", "frames", "audio", "stage"]);
	assert.deepEqual(limits, [pcmBytes, pcmBytes]);
	track.duration = "600";
	await assert.rejects(execute({ ...mixed, endSeconds: Number(rounded) }), /Audio output limit exceeded/);
	assert.deepEqual(stages, ["probe"]);
});

test("read_media: mixed capacity checks preserve revision, frame and non-capacity error order", async t => {
	const { execute, track, controls, stages } = await capacityFixture(t);
	controls.changed = true;
	await assert.rejects(execute({ audio: true, frameIndices: [600] }), /Local media file unavailable/);
	controls.changed = false;
	await assert.rejects(execute({ audio: true, frameIndices: [600] }), /Frame index out of range/);
	assert.deepEqual(stages.splice(0), ["probe", "probe"]);

	track.channels = 0;
	controls.badFrame = true;
	await assert.rejects(execute({ audio: true, timestamps: [0] }), /Incomplete frame image/);
	controls.badFrame = false;
	await assert.rejects(execute({ audio: true, timestamps: [0] }), /Invalid audio channels/);
	assert.deepEqual(stages, ["probe", "frames", "probe", "frames"]);
});

test("read_media: a short WAV reports its PCM end without changing the request or video metadata", async t => {
	const mediaProcess = await import("../../mpep/shared/media/ffmpeg/process.ts");
	// One second after downmix and resampling. The first quarter is the
	// delayed track's leading silence, already included in the decoded PCM.
	const pcm = Buffer.alloc(8000 * 2 * 2);
	pcm.fill(0x18, pcm.length / 4);
	t.mock.method(mediaProcess, "runMediaProcess", async (_binary: string, args: string[]) => {
		assert.equal(args[args.indexOf("-ar") + 1], "8000");
		assert.equal(args[args.indexOf("-ac") + 1], "2");
		assert.match(args[args.indexOf("-af") + 1], /aresample=8000:first_pts=0/);
		return { data: pcm, stats: Buffer.alloc(0) };
	});
	const interval = { startSeconds: 2, endSeconds: 8 };
	for (const endSeconds of [3, 2.5, 7, undefined]) {
		const { execute, reads, audioReads, staged } = fixture({
			readAudio: (_path, request) => decodeAudio("unused", "synthetic", {
				probe: source, audio: { index: 1, channels: 6, sampleRate: 48000, endSeconds },
			}, { ...request, sampleRate: 8000 }),
		});
		const result = await execute({ audio: true, count: 1, ...interval });
		assert.equal(result.content[0].type, "text");
		assert.equal(result.content[0].text.split("\n").at(-1), "Audio track: WAV for [2, 3) s");
		assert.deepEqual(audioReads, [interval]);
		assert.deepEqual(reads, [{ count: 1, ...interval }]);
		assert.deepEqual(result.details, { ...source, timestamps: [3.125], mpepAudio: [audioRef] });
		assert.deepEqual(result.structuredContent, {
			...source, frames: [{ type: "image", mimeType: "image/jpeg", data: "/9j/", timestampSeconds: 3.125 }],
		});
		assert.equal(staged[0].audio.startSeconds, 2);
		assert.equal(staged[0].audio.pcmDurationSeconds, 1);
		assert.deepEqual(staged[0].audio.data.subarray(44), pcm);
	}
});

test("read_media: mono WAV duration includes only returned frames and never exceeds the requested end", async t => {
	const mediaProcess = await import("../../mpep/shared/media/ffmpeg/process.ts");
	let frames = 0;
	t.mock.method(mediaProcess, "runMediaProcess", async () => ({ data: Buffer.alloc(frames * 2), stats: Buffer.alloc(0) }));
	const { execute, staged } = fixture({
		readAudio: (_path, request) => decodeAudio("unused", "synthetic", {
			probe: source, audio: { index: 1, channels: 1, sampleRate: 8000, endSeconds: 3 },
		}, request),
	});
	for (const [samples, startSeconds, endSeconds, expected] of [
		[2000, 1.25, 8, 1.5],
		[1600, 0.1, 0.3, 0.3], // 0.1 + 0.2 rounds above the requested end.
		[801, 2, 2.10001, 2.10001], // The last sample straddles the cut.
	]) {
		frames = samples;
		const { content } = await execute({ audio: true, startSeconds, endSeconds });
		assert.equal(content[0].type, "text");
		assert.equal(content[0].text.split("\n").at(-1), `Audio track: WAV for [${startSeconds}, ${expected}) s`);
	}
	frames = 0;
	await assert.rejects(execute({ audio: true, startSeconds: 4, endSeconds: 8 }), /Incomplete PCM audio/);
	assert.equal(staged.length, 3);
});

test("read_media: exact frame selections do not implicitly trim the audio", async () => {
	const { execute, reads, audioReads } = fixture();
	await execute({ audio: true, timestamps: [3] });
	await execute({ audio: true, frameIndices: [4] });
	assert.deepEqual(reads, [{ timestamps: [3] }, { frameIndices: [4] }]);
	assert.deepEqual(audioReads, [
		{ startSeconds: 0, endSeconds: 10 },
		{ startSeconds: 0, endSeconds: 10 },
	]);
});

test("read_media: bounds with exact frame selections apply to audio only and require audio:true", async () => {
	const { execute, events, reads, audioReads } = fixture();
	const interval = { startSeconds: 5, endSeconds: 7 };
	const selections = [{ timestamps: [1] }, { frameIndices: [0] }];
	for (const selection of selections) {
		await assert.rejects(execute({ ...selection, ...interval }), /startSeconds/);
		await assert.rejects(execute({ ...selection, ...interval, audio: false }), /startSeconds/);
	}
	assert.deepEqual(events, []);
	for (const selection of selections) await execute({ ...selection, ...interval, audio: true });
	assert.deepEqual(reads, selections);
	assert.deepEqual(audioReads, [interval, interval]);
});

test("read_media: audio is opt-in even for video with a sound track", async () => {
	const { execute, audioReads, staged } = fixture();
	for (const input of [{ audio: false }, { count: 1, audio: false }, { timestamps: [1] }]) {
		const { details } = await execute(input);
		assert.equal(details.mpepAudio, undefined);
	}
	assert.deepEqual(audioReads, []);
	assert.deepEqual(staged, []);
});

test("read_media: a leading @ is part of the path passed to the media reader", async () => {
	const path = "@footage/sample clip.mp4";
	const { execute } = fixture({}, resolve(cwd, path));
	await execute({ path });
});

test("read_media: a headless session can request metadata and frames without any UI", async () => {
	const { execute, events } = fixture();
	const metadata = await execute();
	const frames = await execute({ frameIndices: [0] });
	assert.deepEqual(metadata.content.map(block => block.type), ["text"]);
	assert.deepEqual(frames.content.map(block => block.type), ["text", "text", "image"]);
	assert.deepEqual(events, ["reader", "probe", "reader", "probe", "read"]);
});

test("read_media: original frame timestamps immediately precede the corresponding Pi image blocks", async () => {
	const first = image(1.03456789);
	const second: MediaFrame = {
		...image(2.75), mimeType: "image/png",
		data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	};
	const { tool, execute, reads, signals, events } = fixture({ readFrames: async () => [first, second] });
	const signal = new AbortController().signal;
	const { content, details, structuredContent } = await execute({ path: filename, timestamps: [1, 2.7] }, signal);
	// Pi's nested caller takes only structuredContent when outputSchema exists.
	assert.ok(tool.outputSchema);
	assert.ok(Compile(tool.outputSchema).Check(structuredContent));
	assert.deepEqual(structuredContent, {
		...source,
		frames: [
			{ type: "image", mimeType: "image/jpeg", data: "/9j/", timestampSeconds: 1.03456789 },
			{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=", timestampSeconds: 2.75 },
		],
	});
	assert.deepEqual(events, ["reader", "probe", "read"]);
	assert.deepEqual(signals, [signal]);
	assert.deepEqual(reads, [{ timestamps: [1, 2.7] }]);
	assert.deepEqual(details, { ...source, timestamps: [1.03456789, 2.75] });
	assert.deepEqual(content.slice(1), [
		{ type: "text", text: "Image 1/2 — source timestamp: 1.03456789 s" },
		{ type: "image", mimeType: "image/jpeg", data: "/9j/" },
		{ type: "text", text: "Image 2/2 — source timestamp: 2.75 s" },
		{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
	]);
});

test("read_media: unavailable FPS is unknown, not zero frames per second", async () => {
	const { execute } = fixture({ probe: async () => ({ ...source, sourceFps: 0 }) });
	const result = await execute();
	assert.equal(result.content[0].type, "text");
	assert.match(result.content[0].text, /Source FPS: unknown/);
	assert.equal(result.details.sourceFps, 0);
	assert.deepEqual(result.structuredContent, { ...source, sourceFps: null, frames: [] });
});

test("read_media: repeated indices need one frame, but distinct indices must all be present", async () => {
	const { execute } = fixture({ readFrames: async () => [image(0.08)] });
	const result = await execute({ frameIndices: [2, 2] });
	assert.deepEqual(result.details.timestamps, [0.08]);
	await assert.rejects(execute({ frameIndices: [2, 2, 3] }), /exact frame indices/);
});

test("read_media: exact indices are not converted via average FPS; crop stays in source pixels", async () => {
	const { execute, reads } = fixture({ readFrames: async () => [image(0), image(9.74)] });
	const input = {
		frameIndices: [0, 251],
		crop: { x: 1600, y: 900, width: 320, height: 180 },
		size: { width: 160, height: 90 },
	};
	const result = await execute(input);
	assert.deepEqual(reads, [input]);
	assert.deepEqual(result.details.timestamps, [0, 9.74]);
});

test("read_media: fps and uniform count use half-open source intervals with optional bounds", async () => {
	const { execute, reads } = fixture();
	await execute({ startSeconds: 2, endSeconds: 10, fps: 2 });
	await execute({ count: 1 });
	await execute({ startSeconds: 3, count: 1 });
	assert.deepEqual(reads, [
		{ startSeconds: 2, endSeconds: 10, fps: 2 },
		{ startSeconds: 0, endSeconds: 10, count: 1 },
		{ startSeconds: 3, endSeconds: 10, count: 1 },
	]);
});

test("read_media: the frame cap uses the playback clock even after a long seek", async () => {
	const { execute, reads } = fixture({ probe: async () => ({ ...source, durationSeconds: 4000 }) });
	const range = { startSeconds: 3600, endSeconds: 3600.8 };
	await execute({ ...range, fps: 20 });
	await execute({ ...range, fps: 19.5 });
	await assert.rejects(execute({ ...range, endSeconds: 3600.800001, fps: 20 }), /16 frames/);
	assert.deepEqual(reads, [{ ...range, fps: 20 }, { ...range, fps: 19.5 }]);
});

test("read_media: exactly 16 slots at 24 FPS pass, one more microsecond exceeds the cap", async () => {
	const { execute, reads } = fixture({ readFrames: async () => [image(0)] });
	const range = { startSeconds: 0, endSeconds: 16 / 24, fps: 24 };
	await execute(range);
	await assert.rejects(execute({ ...range, endSeconds: range.endSeconds + 1e-6 }), /16 frames/);
	assert.deepEqual(reads, [range]);
});

test("read_media: the default output cap uses cropped dimensions, never the whole source by mistake", async () => {
	const { execute, reads } = fixture({ probe: async () => ({ ...source, width: 4096, height: 2160 }) });
	const crop = { x: 32, y: 48, width: 3072, height: 1536 };
	await execute({ count: 1, crop });
	assert.deepEqual(reads[0].size, { width: 2048, height: 1024 });
	assert.deepEqual(reads[0].crop, crop);
});

test("read_media: malformed or conflicting selections fail before media access", async () => {
	const { execute, events } = fixture();
	const invalid: Partial<MediaInput>[] = [
		{ path: "  " }, { path: "https://example.invalid/a.mp4" }, { path: "file://host/share/a.mp4" },
		{ path: "clip.mp4\0other.mp4" }, { path: "\\\\host\\share\\a.mp4" },
		{ timestamps: [] }, { timestamps: [-1] }, { timestamps: [Infinity] },
		{ frameIndices: [0.5] }, { frameIndices: [-1] }, { frameIndices: Array(MAX_FRAMES + 1).fill(0) },
		{ fps: 0 }, { count: MAX_FRAMES + 1 }, { count: 0.5 }, { count: 1, fps: 2 },
		{ frameIndices: [1], timestamps: [2] }, { startSeconds: 1 }, { timestamps: [1], endSeconds: 2 },
		{ count: 2, startSeconds: 3, endSeconds: 3 }, { size: { width: 80, height: 40 } },
		{ count: 1, size: { width: 2049, height: 10 } },
		{ count: 1, crop: { x: -1, y: 0, width: 1, height: 1 } },
	];
	for (const input of invalid) await assert.rejects(execute(input), Error, JSON.stringify(input));
	assert.deepEqual(events, []);
});

test("read_media: reject invalid audio requests and intervals before decoding", async () => {
	const { execute, events, audioReads, staged } = fixture();
	await assert.rejects(execute({ audio: "true" } as unknown as MediaInput), /Invalid read_media/);
	await assert.rejects(execute({ audio: false, endSeconds: 4 }), /endSeconds/);
	await assert.rejects(execute({ audio: true, startSeconds: 2, endSeconds: 2 }), /endSeconds/);
	await assert.rejects(execute({ audio: true, size: { width: 50, height: 50 } }), /frame selection/);
	assert.deepEqual(events, []);
	await assert.rejects(execute({ audio: true, startSeconds: 10 }), /startSeconds/);
	await assert.rejects(execute({ audio: true, endSeconds: 11 }), /endSeconds/);
	assert.deepEqual(audioReads, []);
	assert.deepEqual(staged, []);
});

test("read_media: missing requested tracks never return a partial success", async () => {
	const silent = fixture({ probe: async () => ({ ...source, hasAudio: false }) });
	await assert.rejects(silent.execute({ audio: true }), /no audio track/);
	await assert.rejects(silent.execute({ audio: true, count: 1 }), /no audio track/);
	assert.deepEqual(silent.events, ["reader", "probe", "reader", "probe"]);
	const video = await silent.execute({ count: 1 });
	assert.equal(video.details.hasAudio, false);
	assert.equal(video.details.mpepAudio, undefined);

	const sound = fixture({ probe: async () => audioSource });
	await assert.rejects(sound.execute({ audio: true, timestamps: [1] }), /no video stream/);
	assert.deepEqual(sound.events, ["reader", "probe"]);
});

test("read_media: invalid frames, failed audio and cancellation cannot publish a reference", async () => {
	const broken = fixture({ readFrames: async () => [image(NaN)] });
	await assert.rejects(broken.execute({ count: 1, audio: true }), /timestamp/);
	assert.deepEqual(broken.audioReads, []);
	assert.deepEqual(broken.staged, []);

	const failed = fixture({ readAudio: async () => { throw new Error("decode failed"); } });
	await assert.rejects(failed.execute({ audio: true, count: 1 }), /decode failed/);
	assert.deepEqual(failed.staged, []);
	for (const bad of [{ ...wav(0), mimeType: "audio/aac" }, { ...wav(0), data: Buffer.alloc(0) }, wav(1)]) {
		const { execute, staged } = fixture({ readAudio: async () => bad });
		await assert.rejects(execute({ audio: true }), /WAV/);
		assert.deepEqual(staged, []);
	}

	const controller = new AbortController();
	const aborted = fixture({
		async readAudio() {
			controller.abort();
			return wav(0);
		},
	});
	await assert.rejects(aborted.execute({ audio: true }, controller.signal), { name: "AbortError" });
	assert.deepEqual(aborted.staged, []);
});

test("read_media: out-of-video ranges, excess samples and overflowing crops never reach decoding", async () => {
	const { execute, reads } = fixture();
	await assert.rejects(execute({ timestamps: [10] }), /timestamp/);
	await assert.rejects(execute({ startSeconds: 10, count: 1 }), /startSeconds/);
	await assert.rejects(execute({ endSeconds: 11, count: 1 }), /endSeconds/);
	await assert.rejects(execute({ fps: 1.61 }), /frames/);
	await assert.rejects(execute({ count: 1, crop: { x: 1919, y: 0, width: 2, height: 1 } }), /crop/);
	assert.deepEqual(reads, []);
});

test("read_media: cancellation before access, during probe or during decoding never returns frames", async () => {
	for (const phase of ["before", "probe", "read"] as const) {
		const controller = new AbortController();
		const { execute, reads, events } = fixture({
			async probe() {
				if (phase === "probe") controller.abort();
				return source;
			},
			async readFrames() {
				controller.abort();
				return [image(0)];
			},
		});
		if (phase === "before") controller.abort();
		await assert.rejects(execute({ count: 1 }, controller.signal), { name: "AbortError" });
		assert.equal(reads.length, phase === "read" ? 1 : 0);
		if (phase === "before") assert.deepEqual(events, []);
	}
});

test("read_media: refuse missing, malformed or excessive output instead of inventing times or injecting audio", async () => {
	const audioOnly = fixture({ probe: async () => ({ ...source, width: 0, height: 0, sourceFps: 0 }) });
	await assert.rejects(audioOnly.execute({ count: 1 }), /no video stream/);
	assert.deepEqual(audioOnly.reads, []);

	// Simulate a broken decoder violating the MIME contract at runtime.
	const audio = Object.assign(image(1), { mimeType: "audio/aac" });
	for (const frames of [
		[], [image(NaN)], [audio],
		Array.from({ length: MAX_FRAMES + 1 }, () => image(0)),
		[{ ...image(0), data: Buffer.alloc(12 * 1024 * 1024 + 1) }],
	]) {
		const { execute } = fixture({ readFrames: async () => frames });
		await assert.rejects(execute({ count: 1 }), /frames?|image|MiB/i);
	}
	const { execute } = fixture();
	await assert.rejects(execute({ frameIndices: [0, 999] }), /exact frame indices/);
});
