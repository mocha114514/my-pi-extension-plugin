import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createMediaTool } from "../../mpep/media-reader/tool/definition.ts";
import { createReader } from "../../mpep/shared/media/reader.ts";

// Exercise the tool and the real slot/probe/decoder pipeline with synthetic pipes.
// No cache, media file or external process is needed.
test("a track request authorizes, decodes and stages one revision of one canonical file", async t => {
	const ctx = { cwd: resolve("virtual") } as ExtensionToolContext;
	const file = resolve(ctx.cwd, "canonical");
	const events: string[] = [];
	let revision = 1;
	let changeDuring = "";
	let video = true;
	let mode: "full" | "audio-only" = "full";
	t.mock.method(fs, "realpath", async () => {
		events.push("resolve");
		return file;
	});
	t.mock.method(fs, "lstat", async (path: string) => {
		assert.equal(path, file);
		return { isFile: () => true, dev: 1, ino: revision, size: 12, mtimeNs: 1, ctimeNs: 1 };
	});
	t.mock.method(childProcess, "spawn", (_binary: string, args: string[]) => {
		const step = args.includes("-show_entries") ? "probe" : args.includes("-vf") ? "frames" : "audio";
		events.push(step);
		assert.equal(args[args.indexOf("-i") + 1], file);
		const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
		queueMicrotask(() => {
			if (changeDuring === step) revision++;
			if (step === "probe") {
				const streams = [
					{ index: 3, codec_type: "audio", sample_rate: "16000", channels: 1, duration: "1" },
					...(video ? [{ index: 2, codec_type: "video", width: 32, height: 32, duration: "1" }] : []),
				];
				child.stdout.emit("data", Buffer.from(JSON.stringify({ streams })));
			} else if (step === "frames") {
				child.stdout.emit("data", Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
				child.stderr.emit("data", Buffer.from("0 1/1000 5\n"));
			} else {
				child.stdout.emit("data", Buffer.alloc(4));
			}
			child.emit("close", 0);
		});
		return child;
	});
	const controller = new AbortController();
	const reader = createReader(async signal => {
		assert.equal(signal, controller.signal);
		return { ffmpeg: resolve(ctx.cwd, "ffmpeg"), ffprobe: resolve(ctx.cwd, "ffprobe") };
	});
	const tool = createMediaTool({
		getReader: () => reader,
		requireAccess: () => ({ mode, model: { api: "test", provider: "test", id: "test" } }),
		stageAudio(id, _audio, source) {
			events.push(`stage:${source}`);
			return { version: 1, key: "test", sourceToolCallId: id };
		},
	});
	function read(frames = true) {
		events.length = 0;
		const input = { path: "clip", audio: true, ...(frames ? { count: 1 } : {}) };
		return tool.execute("call", input, controller.signal, undefined, ctx);
	}

	await read();
	assert.deepEqual(events, ["resolve", "probe", "frames", "audio", "stage:video"]);
	for (const step of ["probe", "frames", "audio"]) {
		changeDuring = step;
		await assert.rejects(read(), /Local media file unavailable/);
		assert.equal(events.at(-1), changeDuring);
	}
	changeDuring = "";
	mode = "audio-only";
	await assert.rejects(read(false), /audio-only/);
	assert.deepEqual(events, ["resolve", "probe"]);
	video = false;
	await read(false);
	assert.deepEqual(events, ["resolve", "probe", "audio", "stage:audio"]);
});
