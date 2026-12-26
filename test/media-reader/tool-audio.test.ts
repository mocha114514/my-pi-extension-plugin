import assert from "node:assert/strict";
import test from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import { runToolCall, type AgentTool } from "@earendil-works/pi-agent-core";
import {
	normalizeContext,
	type AssistantMessage,
	type Message,
	type Model,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { captureGenerateContentAudio } from "../../mpep/media-reader/adapters/google.ts";
import { applyResponsesAudio } from "../../mpep/media-reader/adapters/openai.ts";
import { getMediaDeclaration } from "../../mpep/media-reader/tool/definition.ts";
import type { MediaAccess } from "../../mpep/shared/media/access.ts";
import type { MediaAudio } from "../../mpep/shared/media/index.ts";
import { createToolAudioStore, type ToolAudioRef } from "../../mpep/shared/tool-audio.ts";

const model = { api: "openai-responses", provider: "fixture", id: "reader" };
const full: MediaAccess = { model, mode: "full" };
const audio: MediaAudio = { mimeType: "audio/wav", startSeconds: 0, data: Buffer.from([1, 2]) };
const soundtrack: MediaAudio = { ...audio, startSeconds: 3, data: Buffer.from([3, 4]) };

function fixture(maxBytes?: number, session?: SessionManager) {
	const handlers = new Map<string, (event: object, ctx: object) => unknown>();
	const pi = {
		on: (name: string, handler: (event: object, ctx: object) => unknown) => handlers.set(name, handler),
	} as unknown as ExtensionAPI;
	const store = createToolAudioStore(pi, maxBytes);
	const profile = { id: "session", file: "a.jsonl", messages: [] as Message[], leaf: "initial" };
	const entries = new Map<string, { type: string; parentId: string | null }>();
	const manager = {
		getSessionId: () => profile.id,
		getSessionFile: () => profile.file,
		getLeafId: () => profile.leaf,
		getEntry: (id: string) => entries.get(id),
		buildSessionProjection: () => ({ messages: profile.messages }),
		getBranch: () => assert.fail("Raw history is not the effective context"),
	};
	const run = new AbortController().signal;
	function emit(type: string, event: object = {}, signal = run, sessionManager = session ?? manager) {
		return handlers.get(type)?.({ type, ...event }, { signal, sessionManager });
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
	function bind(id: string, clip = audio, source: "audio" | "video" = "audio") {
		return direct(result(id, store.register(id, clip, source)));
	}
	function replay(reply: ToolResultMessage, access = full) {
		const context = normalizeContext({ messages: [assistant(call(reply.toolCallId)), reply] });
		return store.plan(context, access)[0][0].clips;
	}
	return { store, emit, observe, finish, direct, bind, replay, profile, manager, entries };
}

function call(id: string, name = "read_media"): ToolCall {
	return { type: "toolCall", id, name, arguments: { audio: true } };
}

function assistant(...content: AssistantMessage["content"]): AssistantMessage {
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

for (const nested of [false, true]) {
	test(`tool audio: Pi 1.11 validation and replay agree for ${nested ? "Codemode children" : "direct calls"}`, async () => {
		// Use Pi's actual ctx.executeTool runner: it records the raw child arguments
		// before runToolCall validates a copy. No sandbox or provider is needed.
		const { NestedToolCallRunner } = await import(new URL(
			"./core/nested-tool-calls.js", resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
		).href);
		const cases = [
			[true, true], ["true", true], [1, true], ["1", true], ["TRUE", true],
			[false, false], ["false", false], [0, false], ["0", false],
			[undefined, undefined], [null, undefined], ["yes", "invalid"], [2, "invalid"],
		] as const;
		for (const [raw, expected] of cases) {
			const { store, emit, finish, profile } = fixture();
			const issued: ToolCall = {
				...call("read"), arguments: { path: "synthetic.wav", ...(raw === undefined ? {} : { audio: raw }) },
			};
			const request = assistant(nested ? script("parent") : issued);
			const executed: unknown[] = [];
			const tool: AgentTool<any> = {
				...getMediaDeclaration("full"), label: "Read Media",
				async execute(id, args) {
					executed.push(args.audio);
					const refs = args.audio === true ? [store.register(id, audio, "audio")] : [];
					return { content: result(id).content, details: refs.length ? { mpepAudio: refs } : {} };
				},
			};
			const run = (toolCall: ToolCall, parentToolCallId?: string) => runToolCall(toolCall, {
				tools: [tool], assistantMessage: request, context: { messages: [request], tools: [tool] },
				afterToolCall: async ({ args, result, isError }) => {
					emit("tool_result", {
						toolCallId: toolCall.id, toolName: tool.name, parentToolCallId,
						input: args, details: result.details, content: result.content, isError,
					});
					return undefined;
				},
			});
			const runner = new NestedToolCallRunner({
				getTools: () => [tool], isSequential: () => false, runToolCall: run,
				emit: async (event: { type: string }) => { emit(event.type, event); },
			});
			const outcome = nested ? await runner.execute("parent", tool.name, issued.arguments) : await run(issued);
			const label = `audio=${JSON.stringify(raw)}`;
			assert.equal(outcome.isError, expected === "invalid", label);
			assert.deepEqual(executed, expected === "invalid" ? [] : [expected], label);
			const reply = finish(nested
				? { ...scriptResult("parent"), nestedCalls: runner.takeRecord("parent").calls }
				: { ...result(issued.id), details: outcome.result.details, isError: outcome.isError });
			assert.equal(nested ? reply.nestedCalls?.calls[0].arguments?.audio : issued.arguments.audio, raw);
			const refs = (reply.details as { mpepAudio?: ToolAudioRef[] })?.mpepAudio;
			assert.equal(refs?.length ?? 0, expected === true ? 1 : 0, label);
			profile.messages = [request, reply];
			emit("agent_settled");
			const plan = store.plan(normalizeContext({ messages: profile.messages }), full);
			assert.deepEqual(plan[0][0].clips, expected === true ? [audio] : [], label);
		}
	});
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

function responsesBatch(grammar = true) {
	const { store, observe, finish, bind } = fixture();
	const target = { ...model, input: ["text", "image"] } as Model<"openai-responses">;
	const a = "a|fc_a";
	const b = "b|fc_b";
	const parent = "code|ctc_code";
	const child = `${parent}/1`;
	observe(result(child, store.register(child, audio, "audio")), parent);
	const context = normalizeContext({ messages: [
		assistant(call(a)), result(a), // Earlier silent use of the same ID.
		assistant(
			call(a),
			{ type: "text", text: "Compare the second track." },
			call(b),
			{ type: "text", text: "Check the result.", textSignature: '{"v":1,"id":"msg_check","phase":"commentary"}' },
			script(parent),
		),
		// Identical text, different audio, results in reverse order.
		finish(scriptResult(parent, child)), bind(b, soundtrack), bind(a),
		{ role: "user", content: "Continue", timestamp: 3 },
		assistant(call("tail")), bind("tail", soundtrack),
	] });
	const plan = store.plan(context, full);
	const input = convertResponsesMessages(target, context, new Set([model.provider]), {
		grammarToolInputProperties: grammar ? new Map([["codemode", "code"]]) : undefined,
	}) as unknown as Record<string, unknown>[];
	const apply = (items: typeof input) => applyResponsesAudio({ input: items }, plan) as { input: typeof input };
	function attachments(items: typeof input) {
		return items.flatMap(({ call_id, output }) => Array.isArray(output)
			? output.filter(part => part.type === "input_audio").map(part => [call_id, part.audio_url])
			: []);
	}
	return { input, apply, attachments };
}

test("tool audio: Pi Responses preserves interleaved assistant text and binds each real result by ID", () => {
	const { input, apply, attachments } = responsesBatch();
	assert.deepEqual(input.slice(2, 10).map(item => item.type), [
		"function_call", "message", "function_call", "message", "custom_tool_call",
		"custom_tool_call_output", "function_call_output", "function_call_output",
	]);
	const original = structuredClone(input);
	const updated = apply(input);
	assert.deepEqual(attachments(updated.input), [
		["code", "data:audio/wav;base64,AQI="], ["b", "data:audio/wav;base64,AwQ="],
		["a", "data:audio/wav;base64,AQI="], ["tail", "data:audio/wav;base64,AwQ="],
	]);
	assert.deepEqual(input, original);
	assert.deepEqual(updated.input.slice(0, 7), original.slice(0, 7));
	assert.equal(apply(updated.input).input, updated.input);

	// Replaying the same Codemode history without grammar support drops
	// the ctc_ ID and changes both call and result to the function protocol.
	const replay = responsesBatch(false);
	assert.equal(replay.input[6].type, "function_call");
	assert.equal(replay.input[6].id, undefined);
	assert.deepEqual(attachments(replay.apply(replay.input).input), attachments(updated.input));
});

test("tool audio: Responses never bridges an unverified gap or a mismatched pair; the next turn survives", () => {
	const { input, apply, attachments } = responsesBatch();
	const message = input[3];
	const tail = [["tail", "data:audio/wav;base64,AwQ="]];
	const expectTailOnly = (items: typeof input) => assert.deepEqual(attachments(apply(items).input), tail);
	for (const boundary of [
		input[10], { ...message, role: "user" }, { ...message, role: "developer" },
		{ ...message, type: "unknown" }, { type: "configuration_update" },
		{ ...message, status: "incomplete" }, { ...message, call_id: "a" },
		{ ...message, content: [{ type: "input_text", text: "Compare the second track.", annotations: [] }] },
		{ ...message, content: input[5].content },
	]) expectTailOnly(input.with(3, boundary));

	// Moving, dropping or duplicating a genuine message also loses the proof.
	expectTailOnly(input.with(3, input[5]).with(5, message));
	expectTailOnly(input.toSpliced(3, 1));
	expectTailOnly(input.toSpliced(3, 0, message));
	expectTailOnly(input.toSpliced(8, 0, message));
	expectTailOnly(input.with(2, input[4]).with(4, input[2]));
	expectTailOnly(input.with(4, { ...input[4], id: "fc_different" }));
	expectTailOnly(input.with(7, { ...input[7], type: "function_call_output" }));
	// Changing both types still conflicts with the original fc_ item identity.
	expectTailOnly(input
		.with(4, { ...input[4], type: "custom_tool_call", input: "other" })
		.with(8, { ...input[8], type: "custom_tool_call_output" }));
	expectTailOnly(input.with(8, { ...input[8], call_id: "a" }));
	expectTailOnly(input.with(8, { ...input[8], name: "other" }));
	expectTailOnly(input.toSpliced(8, 1));

	// Omitted history cannot be repaired by searching ahead for a reused ID.
	const incomplete = input.slice(2);
	assert.equal(apply(incomplete).input, incomplete);
});

// Exercise the actual Pi projection: missing results become trailing errors,
// while present ones stay in transcript order even when all outputs are equal.
function googleBatch(results: string[], requiresToolCallId = false) {
	const { store, observe, finish, bind } = fixture();
	const target = {
		api: "google-generative-ai", provider: "google", id: "gemini-2.5-flash",
		input: ["text", "image"], compat: { requiresToolCallId },
	} as Model<"google-generative-ai">;
	const replies = new Map([
		["a", result("a")], ["b", bind("b", audio)], ["c", bind("c", soundtrack)],
	]);
	observe(result("parent/1", store.register("parent/1", soundtrack, "audio")), "parent");
	const context = normalizeContext({ messages: [
		assistant(call("old")), bind("old"),
		assistant(call("a"), call("b"), call("c")), ...results.map(id => replies.get(id)!),
		assistant(script("parent")), finish(scriptResult("parent", "parent/1")),
	] });
	const plan = store.plan(context, { model: target, mode: "full" });
	const payload = { contents: convertMessages(target, context) };
	const decorate = captureGenerateContentAudio(payload);
	const updated = decorate(payload, plan) as typeof payload;
	const responses = (body: typeof payload) => body.contents.flatMap(turn =>
		turn.parts?.flatMap(part => part.functionResponse ? [part.functionResponse] : []) ?? [],
	);
	return {
		wire: responses(payload),
		clips: responses(updated).map(reply => reply.parts?.map(part => part.inlineData?.data) ?? []),
	};
}

test("tool audio: Pi Google must not shift clips onto a sibling when it fills an omitted result", () => {
	const { wire, clips } = googleBatch(["b", "c"]);
	assert.ok(wire.every(response => response.id === undefined));
	assert.deepEqual(wire[3].response, { error: "No result provided" });
	assert.deepEqual(clips, [["AQI="], [], [], [], ["AwQ="]]);
});

test("tool audio: Pi Google skips only the reordered ID-less batch despite identical outputs", () => {
	const { wire, clips } = googleBatch(["a", "c", "b"]);
	assert.deepEqual(wire[2], wire[3]);
	assert.deepEqual(clips, [["AQI="], [], [], [], ["AwQ="]]);
});

test("tool audio: Pi Google isolates duplicate results without dropping the surrounding batches", () => {
	const { clips } = googleBatch(["a", "b", "b", "c"]);
	assert.deepEqual(clips, [["AQI="], [], [], [], [], ["AwQ="]]);
});

test("tool audio: Pi Google preserves ordered namesakes, silent slots, nested calls and reordered IDs", () => {
	const ordered = googleBatch(["a", "b", "c"]);
	assert.deepEqual(ordered.clips, [["AQI="], [], ["AQI="], ["AwQ="], ["AwQ="]]);
	const byId = googleBatch(["c", "b"], true);
	assert.deepEqual(byId.wire.map(reply => reply.id), ["old", "c", "b", "a", "parent"]);
	assert.deepEqual(byId.clips, [["AQI="], ["AwQ="], ["AQI="], [], ["AwQ="]]);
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
		[assistant({ ...call("a"), arguments: { audio: "false" } }), ok],
		[assistant({ ...call("a"), arguments: { audio: "yes" } }), ok],
		[assistant({ ...call("a"), arguments: { audio: 2 } }), ok],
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

test("tool audio: raw opt-in alone cannot bind a direct or nested receipt", () => {
	const { store, emit, finish } = fixture();
	for (const parentToolCallId of [undefined, "p"]) {
		const id = parentToolCallId ? "p/1" : "direct";
		const reply = result(id, store.register(id, audio, "audio"));
		const ids = { toolName: reply.toolName, toolCallId: id, parentToolCallId };
		emit("tool_result", { ...ids, details: reply.details, input: { audio: "true" }, isError: false });
		emit("tool_execution_end", { ...ids, result: reply, isError: false });
		finish(parentToolCallId ? scriptResult(parentToolCallId, id) : reply);
		assert.equal(store.hasClips(), false);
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

test("tool audio: LRU uses WAV view bytes, promotes only real hits and leaves in-flight plans intact", () => {
	const { bind, replay, emit, profile } = fixture(5);
	const view = { ...audio, data: Buffer.alloc(24, 7).subarray(1, 4) };
	const a = bind("a", view);
	const b = bind("b", soundtrack, "video");
	const inFlight = replay(a);
	assert.deepEqual(inFlight, [view]);
	// Neither a forbidden or mismatched receipt nor a reachability pass can promote b.
	assert.deepEqual(replay(b, { ...full, mode: "audio-only" }), []);
	assert.deepEqual(replay({ ...b, timestamp: 99 }), []);
	profile.messages = [assistant(call("a"), call("b")), a, b];
	emit("session_compact", { reason: "manual" });
	const c = bind("c");
	assert.deepEqual(replay(b), []);
	assert.deepEqual(replay(a), [view]);
	assert.deepEqual(replay(c), [audio]);
	// One insertion can evict multiple keys. An oversized clip cannot flush the cache.
	const d = bind("d", { ...audio, data: Buffer.alloc(5) });
	assert.deepEqual(replay(a), []);
	assert.deepEqual(replay(c), []);
	assert.deepEqual(replay(bind("too-large", { ...audio, data: Buffer.alloc(6) })), []);
	assert.equal(replay(d)[0].data.length, 5);
	assert.equal(inFlight[0], view);
	assert.deepEqual([...inFlight[0].data], [7, 7, 7]);
});

test("tool audio: pause covers pending reads, not future receipts, and resume cannot bypass eviction or permissions", () => {
	const { store, bind, observe, finish, replay, emit, profile } = fixture(6);
	emit("session_start");
	const first = bind("first");
	const before = replay(first);
	const waiting = result("same", store.register("same", soundtrack, "video"));
	observe(waiting);
	store.setReplayPaused(true);
	finish(waiting);
	const recent = bind("same", soundtrack, "video");
	assert.equal(before[0], audio);
	assert.deepEqual(replay(first), []);
	assert.deepEqual(replay(waiting), []);
	assert.deepEqual(replay(recent), [soundtrack]);
	store.setReplayPaused(true);
	assert.deepEqual(replay(recent), []);
	// Looking at paused receipts must not promote them in the bound LRU.
	assert.deepEqual(replay(first), []);
	const newest = bind("new");
	store.setReplayPaused(false);
	assert.deepEqual(replay(first), []);
	assert.deepEqual(replay(waiting, { ...full, mode: "audio-only" }), []);
	assert.deepEqual(replay(waiting), [soundtrack]);
	assert.deepEqual(replay(recent), [soundtrack]);
	assert.deepEqual(replay(newest), [audio]);

	store.setReplayPaused(true);
	profile.messages = [assistant(call("new")), newest];
	emit("session_compact");
	store.setReplayPaused(false);
	assert.deepEqual(replay(recent), []);
	assert.deepEqual(replay(newest), [audio]);
	store.setReplayPaused(true);
	profile.id = "another";
	emit("session_start");
	const fresh = bind("new");
	assert.deepEqual(replay(fresh), [audio]);
	store.setReplayPaused(false);
	assert.deepEqual(replay(newest), []);
});

test("tool audio: prune only committed projected receipts after compaction, tree changes and boundary drafts", () => {
	for (const [boundary, reason] of [
		["session_compact", "manual"], ["session_compact", "threshold"], ["session_tree"], ["agent_settled"],
	]) {
		const { bind, replay, profile, emit, store, observe, finish } = fixture(8);
		emit("session_start");
		const dropped = bind("old");
		const kept = bind("kept", soundtrack, "video");
		const child = result("p/1", store.register("p/1", audio, "audio"));
		observe(child, "p");
		const parent = finish(scriptResult("p", "p/1"));
		const waiting = result("waiting", store.register("waiting", audio, "audio"));
		observe(waiting);
		const plan = replay(dropped);
		if (boundary === "agent_settled") {
			// The hook sees a preview before later extensions and the final commit.
			emit("turn_end", { entries: [{ type: "compaction" }] }, new AbortController().signal);
			assert.deepEqual(replay(dropped), [audio]);
		}
		profile.messages = [assistant(call("kept"), script("p")), kept, parent];
		emit(boundary, { reason });
		assert.deepEqual(plan, [audio]);
		assert.deepEqual(replay(dropped), []);
		assert.deepEqual(replay(kept), [soundtrack]);
		const context = normalizeContext({ messages: profile.messages });
		assert.deepEqual(store.plan(context, full)[0][1].clips, [audio]);
		assert.deepEqual(replay(finish(waiting)), [audio]);
		// A forged timestamp and an unconfirmed child cannot keep references alive.
		profile.messages = [assistant(call("kept"), script("p")), { ...kept, timestamp: 99 }, { ...parent, nestedCalls: undefined }];
		emit("session_tree");
		assert.equal(store.hasClips(), false);
		assert.deepEqual(store.plan(context, full)[0][1].clips, []);
	}
});

// Use Pi's append-only records, not hand-built replacements: a non-null edit
// changes content while preserving the timestamp, details and nested calls.
for (const nested of [false, true]) {
	test(`tool audio: Pi context edits cannot redirect a ${nested ? "Codemode" : "direct"} WAV`, async () => {
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const manager = SessionManager.inMemory(process.cwd());
		const { store, emit, observe, finish } = fixture(undefined, manager);
		emit("session_start", {});
		const owner = "reader";
		const source = nested ? "reader/1" : owner;
		const read = (path: string) => ({ ...call(source), arguments: { path, audio: true, startSeconds: 1 } });
		const request = (path: string) => nested
			? { ...script(owner), arguments: { code: `return tools.read_media({path: "${path}", audio: true, startSeconds: 1})` } }
			: read(path);
		const original = assistant(request("A.wav"), call("sibling"));
		emit("message_end", { message: original });
		const messageEntryId = manager.appendMessage(original);
		const raw = result(source, store.register(source, audio, "audio"));
		observe(raw, nested ? owner : undefined, read("A.wav").arguments);
		const parent = scriptResult(owner, source);
		parent.nestedCalls!.calls[0].arguments = read("A.wav").arguments;
		const receipt = finish(nested ? parent : raw);
		const sibling = result("sibling", store.register("sibling", soundtrack, "video"));
		observe(sibling);
		const toolResults = [receipt, finish(sibling)];
		const toolResultEntryIds = toolResults.map(message => manager.appendMessage(message));
		emit("turn_end", { message: original, messageEntryId, toolResults, toolResultEntryIds });

		const project = () => structuredClone(manager.buildSessionProjection().messages) as Message[];
		const replay = (messages = project()) => store.plan(normalizeContext({ messages }), full)[0].map(slot => slot.clips);
		const both = [[audio], [soundtrack]];
		const siblingOnly = [[], [soundtrack]];
		assert.deepEqual(replay(), both);
		manager.appendContextEdit(messageEntryId, { content: [request("B.wav"), call("sibling")] });
		assert.deepEqual(replay(), siblingOnly, "same ID, different file or parent script");
		manager.appendContextEdit(messageEntryId, { content: [{ type: "text", text: "note" }, ...original.content] });
		assert.deepEqual(replay(), both, "an unrelated assistant edit does not change either call");
		if (nested) {
			const copy = project();
			const edited = copy[1] as ToolResultMessage;
			edited.nestedCalls!.calls[0].arguments = read("B.wav").arguments;
			assert.deepEqual(replay(copy), siblingOnly, "the child still opted in, but its path changed");
		}
		const [id] = toolResultEntryIds;
		manager.appendContextEdit(id, { content: "replacement" });
		assert.deepEqual(replay(), siblingOnly, "Pi preserved the receipt, not the original content");
		manager.appendContextEdit(id, { content: structuredClone(receipt.content) });
		assert.deepEqual(replay(), both, "equal projected content and the original call are still valid");
		manager.appendContextEdit(id, { content: "replacement" });
		emit("context_with_system", { messages: project() });
		assert.deepEqual(replay([original, ...toolResults]), siblingOnly, "prune only the committed mismatch");
		manager.appendContextEdit(id, null);
		assert.deepEqual(replay(), siblingOnly);
	});
}

test("tool audio: a continuation sees only committed boundary edits, never a preview or request projection", () => {
	const { bind, replay, profile, entries, emit } = fixture();
	emit("session_start");
	const old = bind("old");
	const kept = bind("kept");
	emit("turn_end", { entries: [{ type: "compaction" }] });
	// A later handler withdrew the proposed compaction. An empty request is not a pruning signal.
	emit("context_with_system", { messages: [] });
	assert.deepEqual(replay(old), [audio]);
	emit("turn_end", { entries: [] });
	entries.set("checkpoint", { type: "compaction", parentId: profile.leaf });
	entries.set("after", { type: "custom", parentId: "checkpoint" });
	profile.leaf = "after";
	profile.messages = [assistant(call("kept")), kept];
	emit("context_with_system", { messages: [] });
	assert.deepEqual(replay(old), []);
	assert.deepEqual(replay(kept), [audio]);
});

test("tool audio: UI rebinding preserves pending and bound clips only for the same manager, ID and file", () => {
	for (const change of ["file", "id", "manager", "shutdown"]) {
		const { emit, profile, manager, bind, replay, store, observe, finish } = fixture(4);
		emit("session_start");
		const bound = bind("bound");
		const waiting = result("waiting", store.register("waiting", audio, "audio"));
		observe(waiting);
		emit("session_start");
		assert.deepEqual(replay(bound), [audio]);
		assert.deepEqual(replay(finish(waiting)), [audio]);
		const stale = result("stale", store.register("stale", audio, "audio"));
		observe(stale);
		if (change === "file") profile.file = "other.jsonl";
		if (change === "id") profile.id = "other";
		if (change === "shutdown") emit("session_shutdown");
		else emit("session_start", {}, undefined, change === "manager" ? { ...manager } : manager);
		assert.equal(store.hasClips(), false);
		assert.deepEqual(replay(finish(stale)), []);
		assert.deepEqual(replay(bound), []);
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
