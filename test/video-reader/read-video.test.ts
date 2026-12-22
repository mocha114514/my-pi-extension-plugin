import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Compile } from "typebox/compile";
import type { MediaFrame, MediaReader, ReadFramesOptions, VideoReader } from "../../mpep/shared/media/types.ts";
import { MAX_FRAMES, type VideoInput } from "../../mpep/video-reader/request.ts";
import { createVideoTool } from "../../mpep/video-reader/tool.ts";

// The paths are lexical only. No actual videos, profile, cache or decoder are used.
const cwd = resolve(process.platform === "win32" ? "C:/virtual-pi-workspace" : "/virtual-pi-workspace");
const filename = resolve(cwd, "footage", "sample clip.mp4");
const source = { durationSeconds: 10, width: 1920, height: 1080, sourceFps: 24, hasAudio: true };
const image = (timestampSeconds: number): MediaFrame => ({
	timestampSeconds, mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]),
});

function fixture(
	overrides: Partial<Pick<MediaReader, "probe" | "readFrames">> = {},
	expectedPath = filename,
) {
	const events: string[] = [];
	const reads: ReadFramesOptions[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const reader: VideoReader = {
		async readVideo(path, select, signal) {
			events.push("probe");
			assert.equal(path, expectedPath);
			signals.push(signal);
			const probe = overrides.probe ? await overrides.probe(path, signal) : source;
			const options = select(probe);
			if (!options) return { source: probe, frames: [] };
			events.push("read");
			reads.push(options);
			const frames = overrides.readFrames ? await overrides.readFrames(path, options, signal) : [image(3.125)];
			return { source: probe, frames };
		},
	};
	const tool = createVideoTool(() => {
		events.push("reader");
		return reader;
	});
	// Intentionally omit ui and model. Both print mode and non-interactive agents
	// must be able to use the ordinary Pi tool with no interactive dependencies.
	const ctx = { cwd, hasUI: false, mode: "print" } as ExtensionToolContext;
	function execute(input: Partial<VideoInput> = {}, signal?: AbortSignal) {
		return tool.execute("call", { path: "footage/sample clip.mp4", ...input }, signal, undefined, ctx);
	}
	return { tool, execute, signals, reads, events };
}

test("read_video: path alone requests metadata only, using Pi's cwd and no model state", async () => {
	const { tool, execute, events } = fixture();
	assert.equal(tool.name, "read_video");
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

test("read_video: a leading @ is part of the path passed to the media reader", async () => {
	const path = "@footage/sample clip.mp4";
	const { execute } = fixture({}, resolve(cwd, path));
	await execute({ path });
});

test("read_video: a headless session can request metadata and frames without any UI", async () => {
	const { execute, events } = fixture();
	const metadata = await execute();
	const frames = await execute({ frameIndices: [0] });
	assert.deepEqual(metadata.content.map(block => block.type), ["text"]);
	assert.deepEqual(frames.content.map(block => block.type), ["text", "text", "image"]);
	assert.deepEqual(events, ["reader", "probe", "reader", "probe", "read"]);
});

test("read_video: original frame timestamps immediately precede the corresponding Pi image blocks", async () => {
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

test("read_video: unavailable FPS is unknown, not zero frames per second", async () => {
	const { execute } = fixture({ probe: async () => ({ ...source, sourceFps: 0 }) });
	const result = await execute();
	assert.equal(result.content[0].type, "text");
	assert.match(result.content[0].text, /Source FPS: unknown/);
	assert.equal(result.details.sourceFps, 0);
	assert.deepEqual(result.structuredContent, { ...source, sourceFps: null, frames: [] });
});

test("read_video: repeated indices need one frame, but distinct indices must all be present", async () => {
	const { execute } = fixture({ readFrames: async () => [image(0.08)] });
	const result = await execute({ frameIndices: [2, 2] });
	assert.deepEqual(result.details.timestamps, [0.08]);
	await assert.rejects(execute({ frameIndices: [2, 2, 3] }), /exact frame indices/);
});

test("read_video: exact indices are not converted via average FPS; crop stays in source pixels", async () => {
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

test("read_video: fps and uniform count use half-open source intervals with optional bounds", async () => {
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

test("read_video: the default output cap uses cropped dimensions, never the whole source by mistake", async () => {
	const { execute, reads } = fixture({ probe: async () => ({ ...source, width: 4096, height: 2160 }) });
	const crop = { x: 32, y: 48, width: 3072, height: 1536 };
	await execute({ count: 1, crop });
	assert.deepEqual(reads[0].size, { width: 2048, height: 1024 });
	assert.deepEqual(reads[0].crop, crop);
});

test("read_video: malformed or conflicting selections fail before media access", async () => {
	const { execute, events } = fixture();
	const invalid: Partial<VideoInput>[] = [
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

test("read_video: out-of-video ranges, excess samples and overflowing crops never reach decoding", async () => {
	const { execute, reads } = fixture();
	await assert.rejects(execute({ timestamps: [10] }), /timestamp/);
	await assert.rejects(execute({ startSeconds: 10, count: 1 }), /startSeconds/);
	await assert.rejects(execute({ endSeconds: 11, count: 1 }), /endSeconds/);
	await assert.rejects(execute({ fps: 1.61 }), /frames/);
	await assert.rejects(execute({ count: 1, crop: { x: 1919, y: 0, width: 2, height: 1 } }), /crop/);
	assert.deepEqual(reads, []);
});

test("read_video: cancellation before access, during probe or during decoding never returns frames", async () => {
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

test("read_video: refuse missing, malformed or excessive output instead of inventing times or injecting audio", async () => {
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
