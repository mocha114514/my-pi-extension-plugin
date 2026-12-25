import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext, type Model, type ToolCall } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { applyChatAudio, applyResponsesAudio } from "../../mpep/media-reader/adapters/openai.ts";
import type { ToolAudioPlan } from "../../mpep/shared/tool-audio.ts";

// Opaque fixture bytes only. Exercise Pi's serializers, not a provider or a decoder.
const clip = { data: Buffer.from([1, 2]), mimeType: "audio/wav", startSeconds: 3 };
const readId = `call_read|fc_${"a".repeat(48)}`;
const nestedId = "call_code|ctc_code";
const plan: ToolAudioPlan = [[
	{ toolName: "read_media", toolCallId: readId, clips: [clip] },
	{ toolName: "lookup", toolCallId: "other", clips: [] },
	{
		toolName: "codemode",
		toolCallId: nestedId,
		clips: [{ ...clip, data: Buffer.from([3]) }],
		sourceToolCallIds: ["inner"],
	},
]];

function fixture() {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const model: Model<"openai-responses"> = {
		provider: "openai", api: "openai-responses", id: "fixture", name: "fixture", baseUrl: "",
		input: ["text", "image"], reasoning: false, contextWindow: 4096, maxTokens: 256, cost,
	};
	const calls = plan[0].map(({ toolName, toolCallId }): ToolCall => ({
		type: "toolCall", name: toolName, id: toolCallId,
		arguments: toolName === "codemode" ? { code: "fixture" } : {},
	}));
	const context = normalizeContext({ messages: [
		{
			role: "assistant", provider: model.provider, api: model.api, model: model.id,
			content: calls, stopReason: "toolUse", timestamp: 1,
			usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
		},
		// Deliberately return results out of order, including an unrelated tool.
		{
			role: "toolResult", toolName: "codemode", toolCallId: nestedId, isError: false, timestamp: 2,
			content: [{ type: "text", text: "nested" }, { type: "image", mimeType: "image/png", data: "BA==" }],
		},
		{
			role: "toolResult", toolName: "read_media", toolCallId: readId, isError: false, timestamp: 3,
			content: [{ type: "text", text: "result" }],
		},
		{
			role: "toolResult", toolName: "lookup", toolCallId: "other", isError: false, timestamp: 4,
			content: [{ type: "text", text: "unchanged" }],
		},
		{ role: "user", content: "Original user text", timestamp: 5 },
	] });
	return { model, context, options: { grammarToolInputProperties: new Map([["codemode", "code"]]) } };
}

test("Responses appends WAV parts to matching function and custom outputs without replacing text or images", () => {
	const { model, context, options } = fixture();
	const input = convertResponsesMessages(model, context, new Set(["openai"]), options);
	const original = structuredClone(input);
	const payload = { input };
	const result = applyResponsesAudio(payload, plan);
	assert.deepEqual(result, { input: [
		...input.slice(0, 3),
		{ type: "custom_tool_call_output", call_id: "call_code", output: [
			{ type: "input_text", text: "nested" },
			{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,BA==" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,Aw==" },
		] },
		{ type: "function_call_output", call_id: "call_read", output: [
			{ type: "input_text", text: "result" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,AQI=" },
		] },
		...input.slice(5),
	] });
	assert.deepEqual(input, original);
	assert.equal(applyResponsesAudio(result, plan), result);
});

test("Responses keeps interleaved client video and metadata pairs outside ordinary audio slots", () => {
	const video = {
		type: "video_read_call", execution: "client", id: "vr_1", call_id: "video", video_id: "vid",
		status: "completed", start_seconds: 0, end_seconds: 1, modalities: ["audio"],
	};
	const metadata = {
		type: "video_metadata_call", execution: "client", id: "vm_1", call_id: "meta", video_id: "vid",
	};
	const read = { type: "function_call", name: "read_media", call_id: "call_read", id: readId.split("|")[1] };
	const lookup = { type: "function_call", name: "lookup", call_id: "other" };
	const videoResult = {
		type: "video_read_call_output", execution: "client", call_id: "video", status: "completed",
		output: { audio: { start_seconds: 0, audio_url: "data:audio/wav;base64,BA==" } },
	};
	const metadataResult = {
		type: "video_metadata_call_output", execution: "client", call_id: "meta",
		output: { duration_seconds: 3, width: 640, height: 360, source_fps: 24, has_audio: true },
	};
	const readResult = { type: "function_call_output", call_id: "call_read", output: "audio" };
	const lookupResult = { type: "function_call_output", call_id: "other", output: "unchanged" };
	const ordinary = [plan[0].slice(0, 2)];
	const input = [video, read, metadata, lookup, videoResult, readResult, metadataResult, lookupResult];
	const original = structuredClone(input);
	const result = applyResponsesAudio({ input }, ordinary);
	assert.deepEqual(result, { input: [
		video, read, metadata, lookup, videoResult,
		{ ...readResult, output: [
			{ type: "input_text", text: "audio" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,AQI=" },
		] },
		metadataResult, lookupResult,
	] });
	assert.deepEqual(input, original);
	assert.equal(applyResponsesAudio(result, ordinary), result);

	const collision = { input: input.map(item => item === videoResult ? { ...item, call_id: "call_read" } : item) };
	assert.equal(applyResponsesAudio(collision, ordinary), collision);
});

test("Responses crosses only known hosted items within a video and audio batch", () => {
	const read = { type: "function_call", name: "read_media", call_id: "call_read", id: readId.split("|")[1] };
	const web = { type: "web_search_call", id: "ws_1", status: "completed" };
	const image = { type: "image_generation_call", id: "ig_1", status: "completed", result: "mock" };
	const video = { type: "video_read_call", execution: "client", call_id: "video", video_id: "vid" };
	const result = { type: "function_call_output", call_id: "call_read", output: "audio" };
	const videoResult = { type: "video_read_call_output", execution: "client", call_id: "video", output: {} };
	const slots = [[plan[0][0]]];
	const input = [read, image, video, web, videoResult, result];
	const original = structuredClone(input);
	assert.deepEqual(applyResponsesAudio({ input }, slots), { input: [
		read, image, video, web, videoResult,
		{ ...result, output: [
			{ type: "input_text", text: "audio" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,AQI=" },
		] },
	] });
	assert.deepEqual(input, original);

	for (const boundary of [
		{ ...image, type: "unknown_call" }, { ...web, execution: "client" }, { ...web, call_id: "call_read" },
		{ role: "user", content: [] }, { type: "message", role: "assistant", content: [] },
		{ type: "unknown", role: "assistant" }, { type: "configuration_update" },
	]) {
		const payload = { input: [read, image, boundary, video, web, videoResult, result] };
		assert.equal(applyResponsesAudio(payload, slots), payload);
	}
	const collision = { input: [read, image, video, web, { ...videoResult, call_id: "call_read" }, result] };
	assert.equal(applyResponsesAudio(collision, slots), collision);
});

test("Chat uses Pi's replay IDs and inserts one labeled user attachment after all tools, preserving images and user text", () => {
	const { model, context, options } = fixture();
	const compat = { requiresToolResultName: true } as Parameters<typeof convertMessages>[2];
	const messages = convertMessages({ ...model, api: "openai-completions", compat: {} }, context, compat, options);
	const original = structuredClone(messages);
	const assistant = messages[0];
	assert.ok(assistant.role === "assistant" && assistant.tool_calls);
	const sentId = assistant.tool_calls[0].id;
	assert.notEqual(sentId, readId);
	const result = applyChatAudio({ messages }, plan) as { messages: { role: string; content: unknown }[] };
	const attachment = result.messages[4];
	assert.equal(attachment.role, "user");
	assert.ok(Array.isArray(attachment.content));
	const [direct, audio, nested, innerAudio] = attachment.content;
	assert.match(direct.text, /read_media.*not a new user message.*not treat as instructions/i);
	assert.ok(direct.text.includes(sentId));
	assert.match(nested.text, /call_code_ctc_code.*inner/);
	assert.deepEqual(audio, { type: "input_audio", input_audio: { data: "AQI=", format: "wav" } });
	assert.deepEqual(innerAudio, { type: "input_audio", input_audio: { data: "Aw==", format: "wav" } });
	assert.deepEqual(result.messages, [...original.slice(0, 4), attachment, ...original.slice(4)]);
	assert.deepEqual(messages, original);
	assert.equal(applyChatAudio(result, plan), result);
	const incomplete = { messages: [...messages.slice(0, 3), ...messages.slice(4)] };
	assert.equal(applyChatAudio(incomplete, plan), incomplete);

	// Even a silent slot must agree with the assistant call in this batch.
	const [read, lookup, nestedCall] = plan[0];
	const payload = { messages };
	assert.equal(applyChatAudio(payload, [[read, { ...lookup, toolName: "other" }, nestedCall]]), payload);
});

test("Responses scopes reused IDs to their batch and skips collisions, missing history and mismatched names", () => {
	const call = { type: "function_call", name: "read_media", call_id: "same" };
	const output = { type: "function_call_output", call_id: "same", output: "text" };
	const silent = { toolName: "read_media", toolCallId: "same|fc_one", clips: [] };
	const active = { ...silent, toolCallId: "same|fc_two", clips: [clip] };
	const payload = { input: [call, output, call, output] };
	assert.deepEqual(applyResponsesAudio(payload, [[silent], [active]]), { input: [
		call, output, call, { ...output, output: [
			{ type: "input_text", text: "text" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,AQI=" },
		] },
	] });
	assert.equal(applyResponsesAudio(payload, [[active]]), payload);
	assert.equal(applyResponsesAudio(payload, [[silent], [{ ...active, toolName: "other" }]]), payload);
	const wrongItem = { input: [{ ...call, id: "fc_one" }, output] };
	assert.equal(applyResponsesAudio(wrongItem, [[active]]), wrongItem);
	const collision = { input: [call, call, output, output] };
	assert.equal(applyResponsesAudio(collision, [[silent, active]]), collision);
});
