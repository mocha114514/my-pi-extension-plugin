import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

// Use only synthetic readers; no media file or decoder process is needed.
const protocol = () => import("../../mpep/responses-openai-hosted-tools/video-read/protocol.ts");
const executor = () => import("../../mpep/responses-openai-hosted-tools/video-read/executor.ts");
type Execute = Awaited<ReturnType<typeof executor>>["executeVideoCall"];
type Call = Parameters<Execute>[0];
type Reader = Parameters<Execute>[2];

const path = "private/fixture.mp4";
const sources = new Map([["vid", { path }]]);
const source = { durationSeconds: 3, width: 640, height: 360, sourceFps: 30, hasAudio: true };
const base = { execution: "client" as const, video_id: "vid", call_id: "call_1", id: "item_1" };
const meta: Call = { ...base, type: "video_metadata_call" };
const read: Call = {
    ...base, type: "video_read_call", status: "completed", start_seconds: 2, end_seconds: 4,
    modalities: ["frames", "audio"], compression: 0.05,
    frames: { fps: 2, crop: { x: 20, y: 10, width: 480, height: 240 }, size: { width: 120, height: 60 } },
};
const audio: Call = {
    ...base, type: "video_read_call", status: "completed", start_seconds: 2, end_seconds: 3, modalities: ["audio"],
};
const image = (timestampSeconds: number) => ({
    timestampSeconds, mimeType: "image/jpeg" as const, data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
});

// 8 kHz, mono PCM16: 100 samples is exactly the 12.5 ms minimum.
function wav(samples = 100): Buffer {
    const data = Buffer.alloc(44 + samples * 2);
    data.write("RIFF", 0);
    data.writeUInt32LE(data.length - 8, 4);
    data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(8000, 24);
    data.writeUInt32LE(16000, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write("data", 36);
    data.writeUInt32LE(samples * 2, 40);
    return data;
}

function fixture(overrides: Partial<Reader> = {}) {
    const calls: unknown[][] = [];
    const reader: Reader = {
        async probe(...args) {
            calls.push(["probe", ...args]);
            return overrides.probe ? overrides.probe(...args) : source;
        },
        async readFrames(...args) {
            calls.push(["frames", ...args]);
            return overrides.readFrames ? overrides.readFrames(...args) : [image(2), image(2.48)];
        },
        async readAudio(...args) {
            calls.push(["audio", ...args]);
            return overrides.readAudio ? overrides.readAudio(...args) : { startSeconds: 2, mimeType: "audio/wav", data: wav() };
        },
    };
    return { reader, calls };
}

test("video: distinguish metadata, completed reads and unrelated or invalid items", async () => {
    const { parseVideoCall, videoReference } = await protocol();
    assert.deepEqual(videoReference("vid"), { type: "input_video_reference", execution: "client", video_id: "vid" });
    assert.throws(() => videoReference("片".repeat(22)));
    assert.deepEqual(parseVideoCall(meta), meta);
    assert.deepEqual(parseVideoCall({ ...read, path: "untrusted", frames: { ...read.frames, path: "untrusted" } }), read);
    assert.deepEqual(parseVideoCall({ ...audio, frames: null }), audio);
    for (const change of [
        { execution: "server" }, { file_id: "file_1" }, { call_id: "" }, { type: "function_call" },
        { status: "in_progress" }, { status: "incomplete" }, { video_id: "" }, { compression: 1.1 },
        { start_seconds: -1 }, { end_seconds: 2 }, { frames: null }, { frames: { fps: NaN } },
        { modalities: ["audio", "audio"] }, { modalities: [] }, { frames: { fps: 1, size: { width: 0, height: 1 } } },
    ]) assert.equal(parseVideoCall({ ...read, ...change }), undefined);
});

test("video: metadata is a structured client output without status or local fields", async () => {
    const { executeVideoCall } = await executor();
    const { reader, calls } = fixture({ probe: async () => ({ ...source, path }) });
    assert.deepEqual(await executeVideoCall(meta, sources, reader), {
        type: "video_metadata_call_output", execution: "client", call_id: "call_1",
        output: { duration_seconds: 3, width: 640, height: 360, source_fps: 30, has_audio: true },
    });
    assert.deepEqual(calls, [["probe", path, undefined]]);
    for (const probe of [async () => ({ ...source, sourceFps: 0 }), async () => { throw new Error(path); }]) {
        await assert.rejects(executeVideoCall(meta, sources, fixture({ probe }).reader), { message: "Video unavailable." });
    }
});

test("video: clamp to EOF, preserve crop/size and source timestamps, return one combined result", async () => {
    const { executeVideoCall } = await executor();
    const { reader, calls } = fixture();
    const { signal } = new AbortController();
    const result = await executeVideoCall(read, sources, reader, signal);
    const interval = { startSeconds: 2, endSeconds: 3 };
    assert.deepEqual(calls, [
        ["probe", path, signal],
        ["frames", path, { ...interval, ...read.frames }, signal],
        ["audio", path, interval, signal],
    ]);
    assert.deepEqual(result, {
        type: "video_read_call_output", execution: "client", call_id: "call_1", status: "completed",
        output: {
            frames: [2, 2.48].map(timestamp_seconds => ({ timestamp_seconds, image_url: "data:image/jpeg;base64,/9j/2Q==" })),
            audio: { start_seconds: 2, audio_url: `data:audio/wav;base64,${wav().toString("base64")}` },
        },
    });
});

test("video: request only the selected tracks and omit unavailable audio on silent video", async () => {
    const { executeVideoCall } = await executor();
    const silent = fixture({ probe: async () => ({ ...source, hasAudio: false }) });
    const combined = await executeVideoCall(read, sources, silent.reader);
    assert.deepEqual(Object.keys(combined.output), ["frames"]);
    assert.equal(typeof (await executeVideoCall(audio, sources, silent.reader)).output, "string");
    assert.deepEqual(silent.calls.map(call => call[0]), ["probe", "frames", "probe"]);

    const { reader, calls } = fixture();
    assert.deepEqual(Object.keys((await executeVideoCall(audio, sources, reader)).output), ["audio"]);
    await executeVideoCall({ ...read, modalities: ["frames"] }, sources, reader);
    assert.deepEqual(calls.map(call => call[0]), ["probe", "audio", "probe", "frames"]);
});

test("video: unknown IDs never become paths; read diagnostics never include decoder errors", async () => {
    const { executeVideoCall } = await executor();
    const { reader, calls } = fixture({ readFrames: async () => { throw new Error(`stderr: ${path}`); } });
    for (const video_id of ["../private/fixture.mp4", "file:///etc/passwd", "__proto__"]) {
        assert.equal((await executeVideoCall({ ...read, video_id }, sources, reader)).output, "Video unavailable.");
        await assert.rejects(executeVideoCall({ ...meta, video_id }, sources, reader), { message: "Video unavailable." });
    }
    assert.equal(calls.length, 0);
    const failure = await executeVideoCall(read, sources, reader);
    assert.deepEqual(failure, {
        type: "video_read_call_output", call_id: "call_1", execution: "client", status: "completed",
        output: "Cannot read the requested video interval.",
    });
});

test("video: reject invalid geometry and excessive requests before decoding", async () => {
    const { executeVideoCall } = await executor();
    const { reader, calls } = fixture();
    for (const frames of [
        { fps: 1, crop: { x: 639, y: 0, width: 2, height: 1 } },
        { fps: 1, size: { width: 65536, height: 1 } },
        { fps: 120, size: { width: 4096, height: 4096 } },
    ]) assert.equal(typeof (await executeVideoCall({ ...read, frames }, sources, reader)).output, "string");
    assert.deepEqual(calls.map(call => call[0]), ["probe", "probe", "probe"]);
});

test("video: a long seek admits exactly 128 frame slots but rejects 129 before decoding", async () => {
    const { executeVideoCall } = await executor();
    const { reader, calls } = fixture({
        probe: async () => ({ ...source, durationSeconds: 3700 }),
        readFrames: async () => Array.from({ length: 128 }, (_, i) => image(3600 + i / 20)),
    });
    const selection: Call = {
        ...read, start_seconds: 3600, end_seconds: 3606.4, modalities: ["frames"], frames: { fps: 20 },
    };
    const { output } = await executeVideoCall(selection, sources, reader);
    assert.ok(typeof output === "object" && "frames" in output);
    assert.equal(output.frames?.length, 128);
    const over = await executeVideoCall({ ...selection, end_seconds: 3606.400001 }, sources, reader);
    assert.match(String(over.output), /too large/);
    assert.deepEqual(calls.map(call => call[0]), ["probe", "frames", "probe"]);
});

test("video: invalid frame order, exclusive end, malformed WAV, short or shifted audio fail closed", async () => {
    const { executeVideoCall } = await executor();
    for (const times of [[], [2, 2], [2.5, 2], [1.99], [3], [NaN]]) {
        const { reader } = fixture({ readFrames: async () => times.map(image) });
        assert.equal(typeof (await executeVideoCall(read, sources, reader)).output, "string");
    }
    const boundary = fixture({ readAudio: async () => ({ startSeconds: 1, mimeType: "audio/wav", data: wav() }) });
    const shortest = { ...audio, start_seconds: 1, end_seconds: 1.0125 };
    assert.equal(typeof (await executeVideoCall(shortest, sources, boundary.reader)).output, "object");
    for (const clip of [
        { data: wav(99) }, { data: wav().subarray(0, 44) }, { data: Buffer.alloc(100) }, { startSeconds: 2.1 },
    ]) {
        const { reader } = fixture({ readAudio: async () => ({ startSeconds: 2, mimeType: "audio/wav", data: wav(), ...clip }) });
        assert.equal(typeof (await executeVideoCall(audio, sources, reader)).output, "string");
    }
});

test("video: cancellation is propagated, never converted into a tool output", async () => {
    const { executeVideoCall } = await executor();
    const controller = new AbortController();
    const { reader, calls } = fixture({ readFrames: async () => { controller.abort(); return [image(2)]; } });
    await assert.rejects(executeVideoCall(read, sources, reader, controller.signal), { name: "AbortError" });
    await assert.rejects(executeVideoCall(meta, sources, reader, controller.signal), { name: "AbortError" });
    assert.deepEqual(calls.map(call => call[0]), ["probe", "frames"]);
});

// Exercise the shared reader's actual probe, revision checks, packet parser and
// WAV assembly. Only the filesystem and the two process pipes are synthetic.
async function trackFixture(t: TestContext) {
    const { createReader } = await import("../../mpep/shared/media/reader.ts");
    const binaries = { ffprobe: resolve("stub-probe"), ffmpeg: resolve("stub-decode") };
    const metadata = Buffer.from(JSON.stringify({
        format: { duration: "3" },
        streams: [
            { index: 0, codec_type: "video", width: 640, height: 360, avg_frame_rate: "30/1" },
            { index: 1, codec_type: "audio", sample_rate: "8000", channels: 1 },
        ],
    }));
    const steps: string[] = [];
    let revision = 1;
    const controls = { after: (_step: string) => {}, replace: () => { revision++; } };
    t.mock.method(fs, "realpath", async () => resolve(path));
    t.mock.method(fs, "lstat", async () => ({
        isFile: () => true, dev: 1, ino: revision, size: 24, mtimeNs: 2, ctimeNs: 3,
    }));
    t.mock.method(childProcess, "spawn", (binary: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        const step = binary === binaries.ffprobe ? "probe" : args.includes("-vf") ? "frames" : "audio";
        steps.push(step);
        queueMicrotask(() => {
            if (step === "frames") child.stderr.emit("data", Buffer.from("2 1/1 4\n"));
            child.stdout.emit("data", step === "probe" ? metadata : step === "frames" ? image(2).data : Buffer.alloc(200));
            controls.after(step);
            child.emit("close", 0);
        });
        return child;
    });
    return { reader: createReader(async () => binaries), steps, controls };
}

test("video tracks: one shared probe per mixed, frame-only or audio-only read", async t => {
    const { executeVideoCall } = await executor();
    const { reader, steps } = await trackFixture(t);
    const frame = { timestamp_seconds: 2, image_url: "data:image/jpeg;base64,/9j/2Q==" };
    const clip = { start_seconds: 2, audio_url: `data:audio/wav;base64,${wav().toString("base64")}` };
    for (const [call, expected, stages] of [
        [read, { frames: [frame], audio: clip }, ["probe", "frames", "audio"]],
        [{ ...read, modalities: ["frames"] }, { frames: [frame] }, ["probe", "frames"]],
        [audio, { audio: clip }, ["probe", "audio"]],
    ] as [Call, object, string[]][]) {
        steps.length = 0;
        const result = await executeVideoCall(call, sources, reader);
        t.diagnostic(`${call.type === "video_read_call" && call.modalities.join("+")}: ${steps.join(" -> ")}`);
        assert.deepEqual(result.output, expected);
        assert.deepEqual(steps, stages);
    }
});

for (const replaceAfter of ["probe", "frames", "audio"]) {
    test(`video tracks: replacement after ${replaceAfter} returns no mixed or partial media`, async t => {
        const { executeVideoCall } = await executor();
        const { reader, steps, controls } = await trackFixture(t);
        controls.after = step => { if (step === replaceAfter) controls.replace(); };
        const result = await executeVideoCall(read, sources, reader);
        assert.equal(result.output, "Cannot read the requested video interval.");
        const stages = ["probe", "frames", "audio"];
        assert.deepEqual(steps, stages.slice(0, stages.indexOf(replaceAfter) + 1));
    });
}

test("video tracks: keep geometry, duration, cancellation and image checks at asynchronous boundaries", async t => {
    const { executeVideoCall } = await executor();
    const { reader, steps, controls } = await trackFixture(t);
    for (const call of [
        { ...read, frames: { fps: 2, crop: { x: 639, y: 0, width: 2, height: 1 } } },
        { ...read, frames: { fps: 120, size: { width: 4096, height: 4096 } } },
        { ...audio, end_seconds: 2.01 },
    ]) {
        assert.equal(typeof (await executeVideoCall(call, sources, reader)).output, "string");
        assert.deepEqual(steps.splice(0), ["probe"]);
    }
    let blocked = false;
    controls.after = step => { if (step === "probe") blocked = true; };
    const denied = await executeVideoCall(read, sources, reader, undefined, () => blocked);
    assert.match(String(denied.output), /blockImages/);
    assert.deepEqual(steps.splice(0), ["probe"]);
    const controller = new AbortController();
    controls.after = step => { if (step === "frames") controller.abort(); };
    await assert.rejects(executeVideoCall(read, sources, reader, controller.signal), { name: "AbortError" });
    assert.deepEqual(steps, ["probe", "frames"]);
});

test("video tracks: validate frames before audio, then enforce the combined inline budget", async () => {
    const { executeVideoCall } = await executor();
    const call = { ...read, start_seconds: 0, end_seconds: 2, frames: { fps: 64 } };
    // Reuse one small buffer for all 128 slots. At 147438 bytes each, the
    // encoded images fit by 128 bytes, but the WAV no longer fits alongside.
    for (const bytes of [147456, 147438]) {
        const data = Buffer.alloc(bytes);
        const frames = Array.from({ length: 128 }, (_, i) => ({ ...image(i / 64), data }));
        let audioReads = 0;
        const { reader, calls } = fixture();
        reader.readTracks = async (_file, select) => {
            const selection = select(source);
            selection.validateFrames?.(frames);
            audioReads++;
            return { source, frames, audio: { startSeconds: 0, mimeType: "audio/wav", data: wav() } };
        };
        const result = await executeVideoCall(call, sources, reader);
        assert.match(String(result.output), /too large/);
        assert.equal(audioReads, bytes === 147456 ? 0 : 1);
        assert.deepEqual(calls, [], "do not retry a failed track read through legacy methods");
    }
});
