import assert from "node:assert/strict";
import test from "node:test";
import {
	normalizeContext,
	type AssistantMessage,
	type Message,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MediaAccess } from "../../mpep/shared/media/access.ts";
import type { MediaAudio } from "../../mpep/shared/media/index.ts";
import { createToolAudioStore, type ToolAudioRef } from "../../mpep/shared/tool-audio.ts";

const model = { api: "openai-responses", provider: "fixture", id: "reader" };
const full: MediaAccess = { model, mode: "full" };
const audio: MediaAudio = { mimeType: "audio/wav", startSeconds: 0, data: Buffer.from([1, 2]) };
const soundtrack: MediaAudio = { ...audio, startSeconds: 3, data: Buffer.from([3, 4]) };

function fixture() {
	const handlers = new Map<string, (event: object, ctx: object) => unknown>();
	const pi = {
		on: (name: string, handler: (event: object, ctx: object) => unknown) => handlers.set(name, handler),
	} as unknown as ExtensionAPI;
	const store = createToolAudioStore(pi);
	const run = new AbortController().signal;
	function emit(type: string, event: object = {}, signal = run) {
		return handlers.get(type)?.({ type, ...event }, { signal });
	}

	// Pi lets tool_result hooks revise the outcome before tool_execution_end.
	// Only top-level results subsequently receive a message_end event.
	function observe(message: ToolResultMessage, parentToolCallId?: string, input = { audio: true }, final = message) {
		const { toolName, toolCallId, details, content, isError } = message;
		const ids = { toolName, toolCallId, parentToolCallId };
		emit("tool_result", { ...ids, input, details, content, isError });
		emit("tool_execution_end", { ...ids, result: final, isError: final.isError });
	}
	function finish(message: ToolResultMessage, signal = run) {
		const replacement = emit("message_end", { message }, signal) as { message: ToolResultMessage } | undefined;
		return replacement?.message ?? message;
	}
	function direct(message: ToolResultMessage) {
		observe(message);
		return finish(message);
	}
	return { store, emit, observe, finish, direct };
}

function call(id: string, name = "read_media"): ToolCall {
	return { type: "toolCall", id, name, arguments: { audio: true } };
}

function assistant(...content: ToolCall[]): AssistantMessage {
	return {
		role: "assistant", api: model.api, provider: model.provider, model: model.id,
		content, stopReason: "toolUse", timestamp: 1,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function result(toolCallId: string, ...refs: ToolAudioRef[]): ToolResultMessage {
	return {
		role: "toolResult", toolName: "read_media", toolCallId, timestamp: 2, isError: false,
		content: [{ type: "text", text: "Identical output" }],
		details: { mpepAudio: refs },
	};
}

function script(id: string): ToolCall {
	return { type: "toolCall", id, name: "codemode", arguments: { code: "/* no media output */" } };
}

function scriptResult(id: string, ...childIds: string[]): ToolResultMessage {
	return {
		...result(id),
		toolName: "codemode",
		details: { calls: childIds.map(id => ({ id })), keep: true },
		nestedCalls: {
			complete: true,
			calls: childIds.map(id => ({ id, name: "read_media", arguments: { audio: true }, status: "ok" })),
		},
	};
}

test("tool audio: preserve entire batches and original IDs regardless of completion order", () => {
	const { store, direct } = fixture();
	const first = "same|fc_a";
	const last = "same|fc_b";
	const videoRef = store.register(last, soundtrack, "video");
	const audioRef = store.register(first, audio, "audio");
	assert.deepEqual(Object.keys(audioRef).sort(), ["key", "sourceToolCallId", "version"]);
	const a = result(first, audioRef);
	const b = result(last, videoRef);
	direct(b);
	direct(a);
	const messages: Message[] = [
		assistant(call("other", "bash")),
		{ ...result("other"), toolName: "bash" },
		assistant(call(first), call("middle", "read"), call("missing"), call(last)),
		b,
		{ role: "system", content: "delta", timestamp: 3 },
		{ ...result("middle"), toolName: "read" },
		a,
	];
	const context = normalizeContext({ messages: structuredClone(messages) });
	const plan = store.plan(context, full);
	assert.deepEqual(plan.map(batch => batch.map(slot => slot.toolCallId)), [
		["other"], [first, "middle", "missing", last],
	]);
	assert.deepEqual(plan[1].map(slot => slot.clips), [[audio], [], [], [soundtrack]]);
	assert.deepEqual(plan[1][3].sourceToolCallIds, [last]);
	assert.deepEqual(context.messages, messages);
});

test("tool audio: recheck access against the registered source, not the result metadata", () => {
	const { store, direct } = fixture();
	const a = store.register("a", audio, "audio");
	const b = store.register("b", soundtrack, "video");
	const context = normalizeContext({ messages: [
		assistant(call("a"), call("b")),
		direct(result("a", a, a)),
		direct({ ...result("b"), details: { mpepAudio: [{ ...b, source: "audio" }] } }),
	] });
	function clips(mode: MediaAccess["mode"]) {
		const access = { model: { ...model, id: mode }, mode };
		return store.plan(context, access).flatMap(batch => batch.flatMap(slot => slot.clips));
	}
	assert.deepEqual(clips("basic"), []);
	assert.deepEqual(clips("audio-only"), [audio]);
	assert.deepEqual(clips("hidden"), []);
	assert.deepEqual(clips("full"), [audio, soundtrack]);
});

test("tool audio: reject text, unrequested audio, forged references and ambiguous or failed results", () => {
	const { store, direct } = fixture();
	const ref = store.register("a", audio, "audio");
	const request = assistant(call("a"));
	const ok = direct(result("a", ref));
	const invalid: Message[][] = [
		[request, { ...ok, details: undefined, content: [{ type: "text", text: JSON.stringify(ok.details) }] }],
		[assistant({ ...call("a"), arguments: {} }), ok],
		[assistant({ ...call("a"), arguments: { audio: false } }), ok],
		[request, { ...ok, isError: true }],
		[request, { ...ok, toolName: "bash" }],
		[request, { ...ok, details: { mpepAudio: [null, { ...ref, version: 2 }] } }],
		[request, result("a", { ...ref, sourceToolCallId: "b" })],
		[assistant(call("b")), result("b", { ...ref, sourceToolCallId: "b" })],
		[assistant(call("a"), call("a")), ok],
		[request, ok, ok],
		[request, { role: "user", content: "new turn", timestamp: 3 }, ok],
		[{ ...request, stopReason: "aborted" }, ok],
	];
	for (const messages of invalid) {
		const plan = store.plan(normalizeContext({ messages }), full);
		assert.ok(plan.every(batch => batch.every(slot => slot.clips.length === 0)));
	}
});

test("tool audio: discarded results cannot revive clips or evict a previous use of the same ID", () => {
	const { store, direct } = fixture();
	const first = result("id", store.register("id", audio, "audio"));
	direct(first);
	const second = result("id", store.register("id", soundtrack, "video"));
	direct({ ...second, isError: true });
	const context = normalizeContext({ messages: [assistant(call("id")), first, assistant(call("id")), second] });
	assert.deepEqual(store.plan(context, full).map(batch => batch[0].clips), [[audio], []]);
});

test("tool audio: references are local to the owner and cannot cross a session boundary", () => {
	for (const boundary of ["session_start", "session_shutdown", "clear"]) {
		const { store, direct, emit } = fixture();
		const reply = result("id", store.register("id", audio, "audio"));
		direct(reply);
		const context = normalizeContext({ messages: [assistant(call("id")), reply] });
		assert.deepEqual(fixture().store.plan(context, full)[0][0].clips, []);
		assert.deepEqual(store.plan(context, full)[0][0].clips, [audio]);
		if (boundary === "clear") store.clear();
		else emit(boundary);
		assert.deepEqual(store.plan(context, full)[0][0].clips, []);
	}
});

test("tool audio: attach verified codemode children once in issue order, retaining the parent's output and details", () => {
	const { store, observe, finish, direct, emit } = fixture();
	const parent = "run|ctc_1";
	const first = `${parent}/1`;
	const second = `${parent}/2`;
	const videoRef = store.register(second, soundtrack, "video");
	const audioRef = store.register(first, audio, "audio");
	observe(result(second, videoRef), parent);
	observe(result(first, audioRef, audioRef), parent);
	const input = scriptResult(parent, first, second);
	const completed = finish(input);
	assert.equal(completed.content, input.content);
	assert.deepEqual(completed.details, {
		calls: [{ id: first }, { id: second }], keep: true, mpepAudio: [audioRef, videoRef],
	});
	assert.equal(finish(completed), completed);
	assert.deepEqual(input.details, { calls: [{ id: first }, { id: second }], keep: true });

	const standalone = direct(result("direct", store.register("direct", audio, "audio")));
	const messages = [assistant(script(parent), call("direct")), completed, standalone];
	const context = normalizeContext({ messages: structuredClone(messages) });
	const abandoned = result("lost/1", store.register("lost/1", audio, "audio"));
	observe(abandoned, "lost");
	emit("turn_end");
	const reused = scriptResult("lost", "lost/1");
	assert.equal(finish(reused), reused);
	emit("agent_end");
	emit("model_select");
	const batch = store.plan(context, full)[0];
	assert.deepEqual(batch[0].sourceToolCallIds, [first, second]);
	assert.deepEqual(batch[0].clips, [audio, soundtrack]);
	assert.equal(batch[0].clips[1], soundtrack);
	assert.deepEqual(batch[1].clips, [audio]);
	const restricted = store.plan(context, { ...full, mode: "audio-only" })[0][0];
	assert.deepEqual(restricted.sourceToolCallIds, [first]);
	assert.deepEqual(restricted.clips, [audio]);
	assert.deepEqual(store.plan(context, { ...full, mode: "basic" })[0][0].clips, []);
	assert.deepEqual(store.plan(context, full)[0], batch);
	assert.deepEqual(context.messages, messages);
	emit("session_shutdown");
	assert.ok(store.plan(context, full)[0].every(slot => slot.clips.length === 0));
});

test("tool audio: a child needs opt-in, final success, matching registration and a real nested call record", () => {
	const { store, observe, finish } = fixture();
	function stage(id: string) {
		return result(id, store.register(id, audio, "audio"));
	}
	observe(stage("p/1"), "p", { audio: false });
	const failed = stage("p/2");
	observe(failed, "p", { audio: true }, { ...failed, isError: true });
	const stripped = stage("p/3");
	observe(stripped, "p", { audio: true }, { ...stripped, details: {} });
	observe(stage("p/4"), "other");
	observe(stage("p/5"), "p");
	observe(stage("p/6"), "p");
	observe(stage("p/7"), "p");
	const message = scriptResult("p", "p/1", "p/2", "p/3", "p/4", "p/5", "p/6");
	message.nestedCalls!.calls[4].status = "error";
	message.nestedCalls!.calls[5].arguments = { audio: false };
	assert.equal(finish(message), message);
});

test("tool audio: failed or unrelated parents cannot take a child, even with copied references", () => {
	const { store, observe, finish } = fixture();
	const a = store.register("a/1", audio, "audio");
	const b = store.register("b/1", soundtrack, "video");
	observe(result("a/1", a), "a");
	observe(result("b/1", b), "b");
	const first = scriptResult("a", "a/1");
	const failed = { ...first, isError: true };
	assert.equal(finish(failed), failed);
	assert.equal(finish(first), first);
	const other = scriptResult("b", "b/1");
	assert.equal(finish(other, new AbortController().signal), other);
	const valid = finish(other);
	const forged = { ...scriptResult("a", "a/1", "b/1"), details: { mpepAudio: [a, b] } };
	const context = normalizeContext({ messages: [assistant(script("a"), script("b")), forged, valid] });
	assert.deepEqual(store.plan(context, full)[0].map(slot => slot.clips), [[], [soundtrack]]);
	const tampered = { ...valid, nestedCalls: undefined };
	const replay = normalizeContext({ messages: [assistant(script("b")), tampered] });
	assert.deepEqual(store.plan(replay, full)[0][0].clips, []);
});
