import assert from "node:assert/strict";
import test from "node:test";
import { applyGenerateContentAudio, applyInteractionsAudio } from "../../mpep/media-reader/adapters/google.ts";
import type { ToolAudioSlot } from "../../mpep/shared/tool-audio.ts";

const name = "read_media";

// Single-byte markers distinguish clips on the wire without creating audio.
function slot(toolCallId: string, ...markers: number[]): ToolAudioSlot {
	return {
		toolCallId,
		toolName: name,
		positionalResult: "success",
		clips: markers.map(marker => ({ startSeconds: 0, mimeType: "audio/wav", data: Buffer.from([marker]) })),
	};
}

function call(id?: string) {
	return { functionCall: { name, args: {}, ...(id && { id }) } };
}

function reply(id?: string) {
	return { functionResponse: { name, response: { output: "kept" }, ...(id && { id }) } };
}

const inline = (data: string) => ({ inlineData: { mimeType: "audio/wav", data } });
const audio = (data: string) => ({ type: "audio", mime_type: "audio/wav", data });

test("Google GenerateContent / Vertex: match reordered results by wire ID and preserve SDK parts", () => {
	const plan = [[slot("first|foreign", 1, 2), slot("second")]];
	const image = { inlineData: { mimeType: "image/png", data: "Aw==" } };
	const model = { role: "model", parts: [{ ...call("first_foreign"), thoughtSignature: "sig" }, call("second")] };
	const response = { ...reply("first_foreign").functionResponse, parts: [image, inline("AQ==")] };
	const user = { role: "user", parts: [reply("second"), { functionResponse: response }] };
	const payload = { model: "physical-model", config: { temperature: 0 }, contents: [model, user] };
	const before = structuredClone(payload);

	const updated = applyGenerateContentAudio(payload, plan);
	assert.deepEqual(payload, before);
	assert.deepEqual(updated, {
		...payload,
		contents: [model, {
			...user,
			parts: [reply("second"), {
				functionResponse: { ...response, parts: [image, inline("AQ=="), inline("Ag==")] },
			}],
		}],
	});
	assert.equal(applyGenerateContentAudio(updated, plan), updated);
});

test("Google GenerateContent: ID-less batches count earlier calls and silent parallel slots", () => {
	const plan = [[slot("old")], [slot("silent"), slot("current", 2)]];
	const history = [
		{ role: "model", parts: [call()] },
		{ role: "user", parts: [reply()] },
		{ role: "model", parts: [{ text: "checking" }, call(), call()] },
	];
	const payload = { contents: [...history, { role: "user", parts: [reply(), reply()] }] };
	assert.deepEqual(applyGenerateContentAudio(payload, plan), {
		contents: [...history, {
			role: "user",
			parts: [reply(), { functionResponse: { ...reply().functionResponse, parts: [inline("Ag==")] } }],
		}],
	});
	assert.equal(applyGenerateContentAudio(payload, plan.slice(1)), payload);
});

test("Google GenerateContent: silent slots also need positional evidence, including the outcome", () => {
	const model = { role: "model", parts: [call(), call()] };
	const payload = { contents: [model, { role: "user", parts: [reply(), reply()] }] };
	const clip = slot("second", 2);
	for (const positionalResult of [undefined, "error"] as const) {
		const silent = { ...slot("first"), positionalResult };
		assert.equal(applyGenerateContentAudio(payload, [[silent, clip]]), payload);
	}
	const error = { functionResponse: { name, response: { error: "failed" } } };
	const failed = { contents: [model, { role: "user", parts: [error, reply()] }] };
	const plan: ToolAudioSlot[][] = [[{ ...slot("first"), positionalResult: "error" }, clip]];
	assert.deepEqual(applyGenerateContentAudio(failed, plan), {
		contents: [model, { role: "user", parts: [
			error, { functionResponse: { ...reply().functionResponse, parts: [inline("Ag==")] } },
		] }],
	});
});

test("Google GenerateContent: only Pi tool image turns may split a parallel result batch", () => {
	const plan = [[slot("first", 1), slot("silent"), slot("last", 2)]];
	const model = { role: "model", parts: [call(), call(), call()] };
	const first = { role: "user", parts: [reply()] };
	const rest = { role: "user", parts: [reply(), reply()] };
	const image = { inlineData: { mimeType: "image/png", data: "Aw==" } };
	const caption = { text: "Tool result image:" };
	const detached = { role: "user", parts: [caption, image] };
	const payload = { contents: [model, first, detached, rest] };
	const before = structuredClone(payload);
	const withAudio = (data: string) => ({ functionResponse: { ...reply().functionResponse, parts: [inline(data)] } });

	const updated = applyGenerateContentAudio(payload, plan);
	assert.deepEqual(payload, before);
	assert.deepEqual(updated, { contents: [
		model,
		{ ...first, parts: [withAudio("AQ==")] },
		detached,
		{ ...rest, parts: [reply(), withAudio("Ag==")] },
	] });
	assert.equal(applyGenerateContentAudio(updated, plan), updated);

	for (const parts of [[{ text: "user image" }, image], [caption], [caption, inline("AQ==")]]) {
		const interrupted = { contents: [model, first, { role: "user", parts }, rest] };
		assert.equal(applyGenerateContentAudio(interrupted, plan), interrupted);
	}
	const incomplete = { contents: [model, first, detached, { role: "user", parts: [reply()] }] };
	assert.equal(applyGenerateContentAudio(incomplete, plan), incomplete);
});

test("Google GenerateContent: never fall back to position on conflicting IDs or ambiguous batches", () => {
	const plan = [[slot("a|b", 1), slot("a_b")]];
	for (const [calls, results] of [
		[[call(), call()], [reply()]],
		[[call(), call()], [reply(), { functionResponse: { name: "other", response: {} } }]],
		[[call(), call()], [reply("a|b"), reply()]],
		[[call("a|b"), call("a_b")], [reply("wrong"), reply("a_b")]],
		[[call("a_b"), call("a_b")], [reply("a_b"), reply("a_b")]],
	]) {
		const payload = { contents: [{ role: "model", parts: calls }, { role: "user", parts: results }] };
		assert.equal(applyGenerateContentAudio(payload, plan), payload);
	}
});

test("Google Interactions: serialize audio in top-level result arrays, preserving text and images", () => {
	const plan = [[slot("a", 1), slot("b", 2)]];
	const history = [
		{ type: "user_input", content: [{ type: "text", text: "request" }] },
		{ type: "thought", signature: "sig" },
		{ type: "function_call", id: "a", name, arguments: {} },
		{ type: "function_call", id: "b", name, arguments: {} },
	];
	const image = { type: "image", mime_type: "image/png", data: "Aw==" };
	const b = { type: "function_result", name, call_id: "b", result: [image] };
	const a = { type: "function_result", name, call_id: "a", result: "kept" };
	const payload = { store: false, stream: true, input: [...history, b, a] };
	const before = structuredClone(payload);

	const updated = applyInteractionsAudio(payload, plan);
	assert.deepEqual(payload, before);
	assert.deepEqual(JSON.parse(JSON.stringify(updated)), {
		...payload,
		input: [
			...history,
			{ ...b, result: [image, audio("Ag==")] },
			{ ...a, result: [{ type: "text", text: "kept" }, audio("AQ==")] },
		],
	});
	assert.equal(applyInteractionsAudio(updated, plan), updated);
});

test("Google Interactions: reject missing, duplicate and mismatched result identities", () => {
	const plan = [[slot("a", 1), slot("b")]];
	const calls = ["a", "b"].map(id => ({ type: "function_call", id, name, arguments: {} }));
	const first = { type: "function_result", name, call_id: "a", result: "one" };
	const second = { type: "function_result", name, result: "two" };
	for (const result of [second, first, { ...second, call_id: "x" }, { ...second, call_id: "b", name: "other" }]) {
		const payload = { input: [...calls, first, result] };
		assert.equal(applyInteractionsAudio(payload, plan), payload);
	}
});
