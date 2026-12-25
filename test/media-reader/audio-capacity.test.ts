import assert from "node:assert/strict";
import { constants } from "node:buffer";
import test, { type TestContext } from "node:test";
import { isContextOverflow, isRetryableAssistantError, normalizeContext, type Model } from "@earendil-works/pi-ai";
import type { ToolAudioPlan, ToolAudioSlot } from "../../mpep/shared/tool-audio.ts";
import { getAudioAdapter } from "../../mpep/media-reader/adapters/index.ts";
import { captureGenerateContentAudio } from "../../mpep/media-reader/adapters/google.ts";
import * as encoding from "../../mpep/media-reader/adapters/wav-encoding.ts";

const blocked = /MPEP_AUDIO_REPLAY_BLOCKED: .*\/m-audio pause/;
const prefix = "data:audio/wav;base64,";
const name = "read_media";
const APIs = ["openai-responses", "openai-completions", "google-generative-ai", "google-vertex", "google-interactions"] as const;

function capacity(t: TestContext, initial: number) {
	let limit = initial;
	const create = encoding.createWavEncoding;
	t.mock.method(encoding, "createWavEncoding", () => create(limit));
	return (characters: number) => { limit = characters; };
}

function slot(id: string, ...buffers: Buffer[]): ToolAudioSlot {
	return {
		toolCallId: id, toolName: name, positionalResult: "success",
		clips: buffers.map(data => ({ data, mimeType: "audio/wav", startSeconds: 0 })),
	};
}

test("audio capacity: padded view sizes use the runtime ceiling, with no raw-byte reserve", () => {
	const data = Buffer.alloc(60).subarray(2, 6);
	let writes = 0;
	const valid = encoding.createWavEncoding(12);
	valid.append(data, () => writes++);
	valid.append(Buffer.alloc(1), () => writes++);
	valid.finish();
	assert.equal(writes, 2);
	// No large strings or buffers: six maximum reads exceed Node's current
	// single-string ceiling even before the JSON envelope is considered.
	const length = 4 * Math.ceil((64 * 1024 * 1024) / 3);
	assert.ok(5 * length < constants.MAX_STRING_LENGTH && 6 * length > constants.MAX_STRING_LENGTH);
	const oversized = encoding.createWavEncoding();
	const virtual = { byteLength: 64 * 1024 * 1024, toString: () => assert.fail("encoded before rejection") } as unknown as Buffer;
	for (let i = 0; i < 6; i++) oversized.append(virtual, () => writes++);
	assert.throws(() => oversized.finish(), blocked);
	assert.equal(writes, 2);
});

test("audio capacity: Responses counts present URLs once, preserves multiplicity and skips unsafe matches", t => {
	const apply = getAudioAdapter("openai-responses")!;
	const bytes = Buffer.from([1]);
	const plan = [[slot("a", bytes, bytes)]];
	const call = { type: "function_call", name, call_id: "a" };
	const result = {
		type: "function_call_output", call_id: "a",
		output: [{ type: "input_audio", audio_url: prefix + "AQ==" }, { type: "input_image", image_url: "x".repeat(500) }],
	};
	const payload = { input: [call, result] };
	const original = structuredClone(payload);
	const exact = 2 * (prefix.length + 4);
	const set = capacity(t, exact);
	const sent = apply(payload, plan);
	assert.equal(JSON.stringify(sent).split("AQ==").length - 1, 2);
	assert.equal(apply(sent, plan), sent);
	set(exact - 1);
	assert.throws(() => apply(payload, plan), blocked);
	assert.throws(() => apply(sent, plan), blocked);
	assert.deepEqual(payload, original);
	set(0);
	const wrong = { input: [call, { ...result, call_id: "elsewhere" }] };
	assert.equal(apply(wrong, plan), wrong);
});

test("audio capacity: Google deduplicates by WAV bytes within one result only and rolls back invalid batches", t => {
	const set = capacity(t, 8);
	for (const api of ["google-generative-ai", "google-interactions"]) {
		const apply = getAudioAdapter(api)!;
		const interactions = api === "google-interactions";
		const calls = ["a", "b"].map(id => ({ name, id, args: {} }));
		const payload = interactions ? { input: [
			...calls.map(call => ({ ...call, type: "function_call" })),
			{ type: "function_result", name, call_id: "a", result: [{ type: "audio", mime_type: "audio/wav", data: "AQ==" }] },
			{ type: "function_result", name, call_id: "b", result: "ok" },
		] } : { contents: [
			{ role: "model", parts: calls.map(functionCall => ({ functionCall })) },
			{ role: "user", parts: calls.map(({ id }) => ({ functionResponse: {
				name, id, response: { output: "ok" },
				parts: id === "a" ? [{ inlineData: { mimeType: "audio/wav", data: "AQ==" } }] : [],
			} })) },
		] };
		const one = () => Buffer.from([1]);
		const plan = [[slot("a", one(), one()), slot("b", one(), one())]];
		set(8);
		const sent = apply(payload, plan);
		assert.equal(JSON.stringify(sent).split("AQ==").length - 1, 2);
		assert.equal(apply(sent, plan), sent);
		set(7);
		assert.throws(() => apply(payload, plan), blocked);
		const extra = [...plan, [slot("absent", one())]];
		assert.equal(apply(payload, extra), payload);
	}
});

test("audio capacity: no full encoding before aggregate admission and no charge for invalidated Google origins", t => {
	const apply = getAudioAdapter("openai-completions")!;
	const data = Buffer.from([1, 2, 3, 4]);
	const spy = t.mock.method(data, "toString");
	const plan = [[slot("a", data)], [slot("b", data)]];
	const payload = { messages: ["a", "b"].flatMap(id => [
		{ role: "assistant", tool_calls: [{ type: "function", function: { name }, id }] },
		{ role: "tool", tool_call_id: id, content: "ok" },
	]) };
	const set = capacity(t, 15);
	assert.throws(() => apply(payload, plan), blocked);
	assert.equal(spy.mock.callCount(), 0);
	set(16);
	const sent = apply(payload, plan);
	assert.equal(spy.mock.callCount(), 2);
	assert.equal(apply(sent, plan), sent);
	assert.equal(spy.mock.callCount(), 2);
	set(0);
	const google = { contents: [
		{ role: "model", parts: [{ functionCall: { name, args: {} } }] },
		{ role: "user", parts: [{ functionResponse: { name, response: { output: "ok" } } }] },
	] };
	const decorate = captureGenerateContentAudio(google);
	const replaced = structuredClone(google);
	assert.equal(decorate(replaced, [plan[0]]), replaced);
	assert.equal(spy.mock.callCount(), 2);
});

for (const api of APIs) {
	test(`audio capacity: Pi ${api} stops before transport and sends the exact-fit control`, async t => {
		const network = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected network"));
		const { stream } = await import(`@earendil-works/pi-ai/api/${api}`);
		const google = api.startsWith("google");
		const model: Model<string> = {
			id: google ? "gemini-3-pro" : "fixture", name: "offline", api, provider: google ? "google" : "openai",
			baseUrl: "https://offline.invalid/v1", input: ["text"], contextWindow: 8192, maxTokens: 1000,
			reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const id = api === "openai-responses" ? "read|fc_read" : "read";
		const context = normalizeContext({ messages: [
			{ role: "user", content: "synthetic", timestamp: 0 },
			{
				role: "assistant", provider: model.provider, api, model: model.id, timestamp: 1, stopReason: "toolUse",
				content: [{ type: "toolCall", id, name, arguments: { audio: true } }],
				usage: { ...model.cost, totalTokens: 0, cost: { ...model.cost, total: 0 } },
			},
			{
				role: "toolResult", toolName: name, toolCallId: id, isError: false, timestamp: 2,
				content: [{ type: "text", text: "ok" }],
			},
		] });
		const plan: ToolAudioPlan = [[slot(id, Buffer.from([1]), Buffer.from([2]))]];
		const exact = 2 * (4 + (api === "openai-responses" ? prefix.length : 0));
		const set = capacity(t, exact - 1);
		const bodies: string[] = [];
		const send = () => stream(model, context, {
			apiKey: "synthetic-offline", headers: { authorization: "Bearer synthetic-offline" },
			onPayload: (payload: unknown) => getAudioAdapter(api)!(payload, plan),
			fetch: async (input: string | Request, init: RequestInit) => {
				bodies.push(await new Request(input, init).text());
				return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		const failure = await send();
		assert.equal(failure.stopReason, "error");
		assert.match(failure.errorMessage, blocked);
		assert.equal(isRetryableAssistantError(failure), false);
		assert.equal(isContextOverflow(failure, model.contextWindow), false);
		assert.equal(bodies.length, 0);
		set(exact);
		await send();
		assert.equal(bodies.length, 1);
		assert.match(bodies[0], /AQ==/);
		assert.match(bodies[0], /Ag==/);
		assert.equal(network.mock.callCount(), 0);
	});
}
