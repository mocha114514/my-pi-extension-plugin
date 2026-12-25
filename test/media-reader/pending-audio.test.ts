import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import {
	runAgentLoop, runToolCall, type AgentTool, type AgentToolCallOutcome, type ToolCallHooks,
} from "@earendil-works/pi-agent-core";
import {
	createAssistantMessageEventStream, normalizeContext,
	type AssistantMessage, type Message, type Model, type ToolCall, type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createMediaTool } from "../../mpep/media-reader/tool/definition.ts";
import { wavFromPcm } from "../../mpep/shared/media/audio/read.ts";
import type { MediaAudio, MediaReader, TrackReader, VideoReader } from "../../mpep/shared/media/types.ts";
import { createToolAudioStore } from "../../mpep/shared/tool-audio.ts";

const model = { api: "openai-responses", provider: "fixture", id: "reader" } as Model<"openai-responses">;
const source = { durationSeconds: 1, width: 0, height: 0, sourceFps: 0, hasAudio: true };
const cwd = resolve(process.platform === "win32" ? "C:/virtual-pi-workspace" : "/virtual-pi-workspace");
const budgetError = /pending WAV.*split.*batches/i;

// Identical metadata, different actual WAV lengths. Only the view is chargeable.
function wav(size = 64, marker = 1): MediaAudio {
	const data = Buffer.alloc(256).subarray(8, 8 + size);
	wavFromPcm(Buffer.alloc(size - 44, marker), 16000, 1).copy(data);
	return { mimeType: "audio/wav", startSeconds: 0, data };
}

function call(id: string): ToolCall {
	return { type: "toolCall", name: "read_media", id, arguments: { path: "synthetic.wav", audio: true } };
}

function assistant(...content: ToolCall[]): AssistantMessage {
	const counters = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content, timestamp: 1, stopReason: "toolUse",
		usage: { ...counters, totalTokens: 0, cost: { ...counters, total: 0 } },
	};
}

function rejected(outcome: AgentToolCallOutcome): void {
	assert.equal(outcome.isError, true);
	assert.match(outcome.result.content[0].type === "text" ? outcome.result.content[0].text : "", budgetError);
	// Codemode prefers structured content even on an error. Neither a successful
	// output nor a replay receipt may escape when admission failed.
	assert.equal(outcome.result.structuredContent, undefined);
	assert.deepEqual(outcome.result.details, {});
}

function fixture(limit: number, bound = 512) {
	const handlers = new Map<string, (event: object, ctx: object) => unknown>();
	const pi = {
		on: (type: string, fn: (event: object, ctx: object) => unknown) => handlers.set(type, fn),
	} as unknown as ExtensionAPI;
	const store = createToolAudioStore(pi, bound, limit);
	const manager = { getSessionId: () => "same", getSessionFile: () => undefined, getLeafId: () => null };
	const controller = new AbortController();
	const decoded: MediaAudio[] = [];
	const reader: TrackReader = {
		async readTracks(_path, select) {
			assert.ok(select(source).audio);
			const audio = wav(64, decoded.length + 1);
			decoded.push(audio);
			return { source, frames: [], audio };
		},
	};
	const definition = createMediaTool({
		getReader: () => reader as TrackReader & MediaReader & VideoReader,
		requireAccess: () => ({ mode: "full", model }),
		stageAudio: store.register,
	});
	function emit(type: string, event: object = {}, signal = controller.signal, sessionManager = manager) {
		return handlers.get(type)?.({ type, ...event }, { signal, sessionManager });
	}
	emit("session_start");
	function agent(signal = controller.signal) {
		const ctx = { cwd, signal, sessionManager: manager } as unknown as ExtensionToolContext;
		const tool: AgentTool<any> = {
			...definition,
			execute: (id, args, child, update) => definition.execute(id, args, child, update, ctx),
		};
		// Mirror AgentSession's forwarding of Pi's validated arguments, not the
		// unvalidated arguments stored on the assistant or the nested call record.
		function hooks(parentToolCallId?: string): ToolCallHooks {
			return {
				async beforeToolCall({ toolCall, args }) {
					emit("tool_call", { toolName: tool.name, toolCallId: toolCall.id, input: args, parentToolCallId }, signal);
					return undefined;
				},
				async afterToolCall({ toolCall, args, result, isError }) {
					emit("tool_result", {
						toolName: tool.name, toolCallId: toolCall.id, input: args, parentToolCallId, ...result, isError,
					}, signal);
					return undefined;
				},
			};
		}
		function run(issued: ToolCall, parent?: string, child = signal) {
			return runToolCall(issued, {
				tools: [tool], assistantMessage: assistant(issued), context: { messages: [], tools: [tool] },
				signal: child, ...hooks(parent),
			});
		}
		function end(outcome: AgentToolCallOutcome, parentToolCallId?: string) {
			const { toolCall, result, isError } = outcome;
			emit("tool_execution_end", {
				toolName: toolCall.name, toolCallId: toolCall.id, result, isError, parentToolCallId,
			}, signal);
		}
		function commit(message: ToolResultMessage) {
			const change = emit("message_end", { message }, signal) as { message: ToolResultMessage } | undefined;
			return change?.message ?? message;
		}
		function deliver({ toolCall, result, isError }: AgentToolCallOutcome) {
			return commit({
				role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, timestamp: 2,
				content: result.content, details: result.details, isError,
			});
		}
		return { tool, hooks, run, end, commit, deliver };
	}
	function replay(...messages: Message[]) {
		return store.plan(normalizeContext({ messages }), { model, mode: "full" }).flatMap(batch => batch.flatMap(s => s.clips));
	}
	return { store, emit, controller, manager, agent, reader, decoded, replay, ...agent() };
}

test("pending WAV: exact view bytes, one byte over, independent bound LRU and reuse after binding", async () => {
	const f = fixture(127, 64);
	const first = await f.run(call("a"));
	assert.equal(first.isError, false);
	f.end(first);
	const excess = await f.run(call("b"));
	rejected(excess);
	f.end(excess);
	assert.equal(f.store.hasClips(), false);
	const reply = f.deliver(first);
	const inFlight = f.replay(assistant(call("a")), reply);
	assert.equal(inFlight[0], f.decoded[0]);
	const next = await f.run(call("c"));
	assert.equal(next.isError, false);
	f.end(next);
	assert.equal(f.replay(assistant(call("a")), reply)[0], f.decoded[0]);
	const last = f.deliver(next);
	assert.deepEqual(f.replay(assistant(call("a")), reply, assistant(call("c")), last), [f.decoded[2]]);
	assert.equal(inFlight[0], f.decoded[0]);
});

for (const mode of ["sequential", "parallel"] as const) {
	test(`pending WAV: Pi ${mode} delivery with three 64-byte clips and a 128-byte limit`, async () => {
		const f = fixture(128);
		const response = assistant(call("a"), call("b"), call("c"));
		const results: ToolResultMessage[] = [];
		await runAgentLoop(
			[{ role: "user", content: "synthetic", timestamp: 0 }], { messages: [], tools: [f.tool] },
			{
				model, toolExecution: mode, convertToLlm: messages => messages as Message[],
				...f.hooks(), finishTurn: () => ({ action: "end" }),
			},
			event => {
				f.emit(event.type, event);
				if (event.type === "message_end" && event.message.role === "toolResult") results.push(event.message);
			},
			f.controller.signal, () => {
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "toolUse", message: response });
				stream.end(response);
				return stream;
			},
		);
		assert.equal(f.decoded.length, 3);
		assert.deepEqual(results.map(r => r.isError), [false, false, mode === "parallel"]);
		if (mode === "parallel") {
			assert.deepEqual(results[2].details, {});
			assert.match(JSON.stringify(results[2].content), budgetError);
		}
		assert.deepEqual(f.replay(response, ...results), f.decoded.slice(0, mode === "parallel" ? 2 : 3));
	});
}

test("pending WAV: serial Codemode children fail before parent commit without losing accepted siblings", async () => {
	const { NestedToolCallRunner } = await import(new URL(
		"./core/nested-tool-calls.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
	).href);
	const f = fixture(128);
	const runner = new NestedToolCallRunner({
		getTools: () => [f.tool], isSequential: () => true, runToolCall: f.run,
		emit: async (event: { type: string }) => { f.emit(event.type, event); },
	});
	const child = new AbortController();
	const read = () => runner.execute("parent", f.tool.name, call("child").arguments, { signal: child.signal });
	assert.equal((await read()).isError, false);
	assert.equal((await read()).isError, false);
	rejected(await read());
	child.abort(); // A completed child is now waiting on the parent, not the sandbox.
	rejected(await f.run(call("early")));
	const nestedCalls = runner.takeRecord("parent").calls;
	assert.deepEqual(nestedCalls.calls.map((c: { status: string }) => c.status), ["ok", "ok", "error"]);
	const message = f.commit({
		role: "toolResult", toolName: "codemode", toolCallId: "parent", isError: false,
		content: [], timestamp: 2, nestedCalls,
	});
	const parent = assistant({ ...call("parent"), name: "codemode", arguments: { code: "" } });
	assert.deepEqual(f.replay(parent, message), f.decoded.slice(0, 2));
	assert.equal((await f.run(call("after"))).isError, false);
	assert.equal((await f.run(call("exact"))).isError, false);
	rejected(await f.run(call("no-double-refund")));
});

test("pending WAV: charge actual lengths from both sources, never estimates or backing capacity", () => {
	const f = fixture(126);
	const active = f.controller.signal;
	assert.throws(() => fixture(-1), RangeError);
	const small = wav(62);
	const large = wav(64);
	assert.equal(small.data.buffer.byteLength, 256);
	for (const [id, audio, kind] of [["a", small, "audio"], ["b", large, "video"]] as const) {
		const input = call(id).arguments;
		f.emit("tool_call", { toolName: "read_media", toolCallId: id, input });
		f.store.register(id, audio, kind, { signal: active, input });
	}
	assert.equal(getEventListeners(active, "abort").length, 1);
	assert.throws(() => f.store.register("extra", small, "audio"), budgetError);
	f.emit("turn_end", {}, new AbortController().signal);
	assert.throws(() => f.store.register("other", small, "audio"), budgetError);
	f.emit("turn_end");
	assert.equal(getEventListeners(active, "abort").length, 0);
	f.store.register("exact", wav(126), "audio");
});

test("pending WAV: result revisions release only their own charge, including stripped and failed children", async () => {
	for (const nested of [false, true]) {
		for (const change of ["error", "stripped", "both"]) {
			const f = fixture(128);
			const kept = await f.run(call("kept"));
			f.end(kept);
			const parent = nested ? "p" : undefined;
			const failed = await f.run(call(nested ? "p/1" : "dropped"), parent);
			assert.equal(failed.isError, false);
			const revised = {
				...failed, isError: change !== "stripped",
				result: change === "error" ? failed.result : { ...failed.result, details: {} },
			};
			f.end(revised, parent);
			assert.equal((await f.run(call("replacement"))).isError, false);
			f.end(revised, parent);
			rejected(await f.run(call("double")));
			assert.deepEqual(f.replay(assistant(failed.toolCall), f.deliver(failed)), []);
			assert.equal(f.replay(assistant(kept.toolCall), f.deliver(kept))[0], f.decoded[0]);
		}
	}
});

test("pending WAV: stripped receipts require proof and a replaced failure cannot be restored as success", async () => {
	const f = fixture(64);
	const issued = call("same");
	const input = issued.arguments;
	const ids = { toolName: issued.name, toolCallId: issued.id, input };
	f.emit("tool_call", ids);
	const staged = await f.tool.execute(issued.id, input, f.controller.signal);
	assert.ok(staged.details.mpepAudio);
	f.emit("tool_result", { ...ids, isError: false, content: staged.content, details: {} });
	const next = await f.run(issued);
	assert.equal(next.isError, false);
	f.end({ ...next, isError: true, result: { content: [], details: {} } });
	// No original object survived. An ID alone cannot authorize a refund.
	rejected(await f.run(call("early")));
	assert.deepEqual(f.replay(assistant(issued), f.deliver(next)), []);
	const last = await f.run(call("last"));
	assert.equal(last.isError, false);
	f.end(last);
	f.deliver({ ...last, result: { ...last.result, details: {} } });
	assert.equal((await f.run(call("released"))).isError, false);
});

test("pending WAV: a failed parent or unverified nested record never commits a child", async () => {
	for (const outcome of ["failed", "missing", "child-error"]) {
		const f = fixture(64);
		const child = await f.run(call("p/1"), "p");
		assert.equal(child.isError, false);
		f.end(child, "p");
		const message: ToolResultMessage = {
			role: "toolResult", toolName: "codemode", toolCallId: "p", isError: outcome === "failed",
			content: [], timestamp: 2,
			nestedCalls: { complete: true, calls: outcome === "missing" ? [] : [{
				id: "p/1", name: "read_media", arguments: { audio: true }, status: outcome === "failed" ? "ok" : "error",
			}] },
		};
		f.emit("tool_execution_end", { ...message, result: message });
		if (outcome === "failed") assert.equal(getEventListeners(f.controller.signal, "abort").length, 0);
		assert.equal(f.commit(message), message);
		assert.equal(f.store.hasClips(), false);
		assert.equal((await f.run(call("reuse"))).isError, false);
	}
});

test("pending WAV: rejecting a reused ID cannot reclaim its earlier pending receipt", async () => {
	const f = fixture(64);
	const kept = await f.run(call("same"));
	f.end(kept);
	const excess = await f.run(call("same"));
	rejected(excess);
	f.end(excess);
	f.deliver(excess);
	rejected(await f.run(call("still-full")));
	assert.equal(f.replay(assistant(kept.toolCall), f.deliver(kept))[0], f.decoded[0]);
	assert.equal((await f.run(call("released"))).isError, false);
});

test("pending WAV: run cancellation, turn_end and agent_end leave a sibling run intact", async () => {
	for (const boundary of ["abort", "turn_end", "agent_end"]) {
		const f = fixture(128);
		const sibling = new AbortController();
		const other = f.agent(sibling.signal);
		const a = await f.run(call("same"));
		const b = await other.run(call("same"));
		assert.equal(a.isError || b.isError, false);
		if (boundary === "abort") f.controller.abort();
		else f.emit(boundary);
		assert.equal(getEventListeners(f.controller.signal, "abort").length, 0);
		assert.equal(getEventListeners(sibling.signal, "abort").length, 1);
		assert.equal((await other.run(call("replacement"))).isError, false);
		f.end(a);
		f.deliver(a);
		rejected(await other.run(call("full")));
		other.end(b);
		assert.equal(f.replay(assistant(b.toolCall), other.deliver(b))[0], f.decoded[1]);
		sibling.abort();
		assert.equal(f.store.hasClips(), true);
	}
});

test("pending WAV: cancelling one unfinished child cannot release a completed sibling", async () => {
	const f = fixture(128);
	const sandbox = new AbortController();
	const kept = await f.run(call("p/1"), "p", sandbox.signal);
	f.end(kept, "p");
	assert.equal(getEventListeners(sandbox.signal, "abort").length, 0);
	const cancelled = await f.run(call("p/2"), "p", sandbox.signal);
	assert.equal(cancelled.isError, false);
	sandbox.abort();
	f.end(cancelled, "p");
	assert.equal((await f.run(call("replacement"))).isError, false);
	rejected(await f.run(call("full")));
	f.controller.abort();
	assert.equal(getEventListeners(f.controller.signal, "abort").length, 0);
});

test("pending WAV: instances, UI rebinding, session transitions and disposal isolate equal IDs", async () => {
	for (const boundary of ["session_start", "session_shutdown", "clear"]) {
		const f = fixture(64);
		const other = fixture(64);
		const old = await f.run(call("same"));
		const kept = await other.run(call("same"));
		assert.equal(old.isError || kept.isError, false);
		f.emit("session_start");
		const namesake = { ...f.manager };
		f.emit("session_shutdown", {}, f.controller.signal, namesake);
		f.emit("agent_end", {}, f.controller.signal, namesake);
		rejected(await f.run(call("ui")));
		if (boundary === "clear") f.store.clear();
		else f.emit(boundary, {}, f.controller.signal, boundary === "session_start" ? { ...f.manager } : f.manager);
		assert.equal(getEventListeners(f.controller.signal, "abort").length, 0);
		f.emit("session_start");
		const fresh = await f.run(call("same"));
		assert.equal(fresh.isError, false);
		f.end(old);
		f.deliver(old);
		rejected(await f.run(call("still-full")));
		f.controller.abort();
		rejected(await other.run(call("independent")));
		other.end(kept);
		assert.equal(other.replay(assistant(kept.toolCall), other.deliver(kept))[0], other.decoded[0]);
	}
});

test("pending WAV: a late decoder cannot charge a reused turn or store", async () => {
	for (const boundary of ["turn_end", "session_shutdown", "clear"]) {
		const f = fixture(64);
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const read = f.reader.readTracks;
		f.reader.readTracks = async (...args) => {
			started.resolve();
			await resume.promise;
			return read(...args);
		};
		const late = f.run(call("same"));
		await started.promise;
		if (boundary === "clear") f.store.clear();
		else f.emit(boundary);
		f.emit("session_start");
		f.reader.readTracks = read;
		const current = await f.run(call("same"));
		assert.equal(current.isError, false);
		f.end(current);
		resume.resolve();
		const stale = await late;
		assert.equal(stale.isError, true);
		assert.match(JSON.stringify(stale.result.content), /active turn/i);
		f.end(stale);
		f.deliver(stale);
		rejected(await f.run(call("full")));
		assert.equal(f.replay(assistant(current.toolCall), f.deliver(current))[0], f.decoded[0]);
	}
});
