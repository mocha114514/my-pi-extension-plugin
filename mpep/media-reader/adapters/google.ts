import type { ApplyToolAudio, ToolAudioPlan, ToolAudioSlot } from "../../shared/tool-audio.ts";
import { createWavEncoding, matchesWav, type WavEncoding } from "./wav-encoding.ts";

type WireObject = Record<string, unknown>;
const WAV = "audio/wav";

function isObject(value: unknown): value is WireObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectList(value: unknown): value is WireObject[] {
	return Array.isArray(value) && value.every(isObject);
}

/**
 * Pi emits calls in assistant order, but the results can arrive in a different
 * order. Keep the ID lookup local to this turn: IDs can recur in later turns.
 * GenerateContent may omit IDs on both sides. In that case the entire ordered
 * batch, including slots without clips, must agree with the transcript.
 */
function matchBatch(
	slots: readonly ToolAudioSlot[] | undefined,
	calls: WireObject[],
	results: WireObject[],
	resultId: "id" | "call_id",
): readonly ToolAudioSlot[] | undefined {
	if (!slots || slots.length !== calls.length) return;
	if (!calls.every((call, i) => call.name === slots[i].toolName)) return;

	const generateContent = resultId === "id";
	if (generateContent && calls.every(call => call.id === undefined) && results.every(result => result.id === undefined)) {
		// Pi appends errors for missing calls. Names, counts and even identical
		// output text cannot prove the remaining responses stayed in order.
		const aligned = slots.length === results.length && results.every((result, i) => {
			const slot = slots[i];
			const value = result.response;
			if (result.name !== slot.toolName || !isObject(value)) return false;
			return "error" in value ? slot.positionalResult === "error"
				: "output" in value && slot.positionalResult === "success";
		});
		// The batch boundary is known. Skip it without losing unrelated turns.
		return aligned ? slots : [];
	}

	if (slots.length !== results.length) return;
	const byId = new Map<string, ToolAudioSlot>();
	for (const [i, call] of calls.entries()) {
		const id = call.id;
		const slot = slots[i];
		if (typeof id !== "string" || !id || byId.has(id)) return;

		// google-shared.ts normalizes foreign-model IDs only. Match the actual
		// wire ID on the response, never a second independently normalized ID.
		if (id !== slot.toolCallId) {
			if (!generateContent || id !== slot.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)) return;
		}
		byId.set(id, slot);
	}

	const ordered: ToolAudioSlot[] = [];
	for (const result of results) {
		const id = result[resultId];
		if (typeof id !== "string") return;
		const slot = byId.get(id);
		if (!slot || result.name !== slot.toolName) return;
		byId.delete(id);
		ordered.push(slot);
	}
	return ordered;
}

/** Deduplicate within one result only, never across separate tool calls. */
function missingWavs(slot: ToolAudioSlot, existing: unknown[], encoding: WavEncoding): Buffer[] {
	const added: Buffer[] = [];
	for (const value of existing) if (typeof value === "string") encoding.existing(value);
	for (const clip of slot.clips) {
		if (clip.mimeType !== WAV || added.some(data => data.equals(clip.data))) continue;
		if (existing.some(value => matchesWav(value, clip.data))) continue;
		added.push(clip.data);
	}
	return added;
}

function withInlineAudio(response: WireObject, slot: ToolAudioSlot, encoding: WavEncoding): WireObject {
	if (!slot.clips.length || !isObject(response.response) || "error" in response.response) return response;
	const parts = response.parts === undefined ? [] : response.parts;
	if (!isObjectList(parts)) return response;

	const existing: unknown[] = [];
	for (const { inlineData } of parts) {
		if (isObject(inlineData) && inlineData.mimeType === WAV) existing.push(inlineData.data);
	}
	const added = missingWavs(slot, existing, encoding);
	if (!added.length) return response;
	const audio = added.map(data => {
		const inlineData = { mimeType: WAV, data: "" };
		encoding.append(data, value => { inlineData.data = value; });
		return { inlineData };
	});
	return { ...response, parts: [...parts, ...audio] };
}

/** Only Pi's detached tool images can separate two groups of parallel results. */
function isToolImageTurn(content: WireObject | undefined): boolean {
	if (content?.role !== "user" || !isObjectList(content.parts)) return false;
	const [caption, ...images] = content.parts;
	if (caption?.text !== "Tool result image:" || Object.keys(caption).length !== 1 || !images.length) return false;
	return images.every(part => {
		const data = part.inlineData;
		return Object.keys(part).length === 1 && isObject(data) && Object.keys(data).length === 2
			&& typeof data.mimeType === "string" && data.mimeType.startsWith("image/")
			&& typeof data.data === "string" && data.data.length > 0;
	});
}

interface BatchOrigin {
	args: unknown[];
	results: { response: WireObject; output: unknown }[];
}

/** Pi has already stripped IDs when earlier request hooks run. Keep the original
 * argument and response identities across those hooks, even for identical text.
 * Nothing is added to the payload or retained beyond this callback. */
export function captureGenerateContentAudio(payload: unknown): ApplyToolAudio {
	const origins: BatchOrigin[] = [];
	if (isObject(payload) && isObjectList(payload.contents)) {
		for (const { role, parts } of payload.contents) {
			if (!isObjectList(parts)) continue;
			if (role === "model") {
				const args = parts.flatMap(({ functionCall }) => isObject(functionCall) ? [functionCall.args] : []);
				if (args.length) origins.push({ args, results: [] });
			} else if (role === "user") {
				for (const { functionResponse } of parts) {
					if (!isObject(functionResponse) || !isObject(functionResponse.response)) continue;
					const { response } = functionResponse;
					origins.at(-1)?.results.push({ response, output: response.output });
				}
			}
		}
	}
	return (finalized, plan) => applyGenerateContentAudio(finalized, plan, origins);
}

/** Both Pi providers pass SDK parameters to onPayload before @google/genai serializes them. */
export function applyGenerateContentAudio(payload: unknown, plan: ToolAudioPlan, origins?: BatchOrigin[]): unknown {
	if (!plan.length || !isObject(payload) || !isObjectList(payload.contents)) return payload;
	const { contents } = payload;
	const encoding = createWavEncoding();
	let updated: WireObject[] | undefined;
	let batch = 0;

	for (let index = 0; index < contents.length; index++) {
		const { role, parts } = contents[index];
		if (!isObjectList(parts) || parts.some(part => part.functionResponse !== undefined)) return payload;
		const calls = parts.filter(part => part.functionCall !== undefined).map(part => part.functionCall);
		if (!calls.length) continue;
		if (role !== "model" || !isObjectList(calls)) return payload;

		// Pi merges adjacent results until a detached image ends the current user turn.
		// Validate the full batch before writing back to the original result positions.
		const groups: { index: number; parts: WireObject[] }[] = [];
		const results: WireObject[] = [];
		while (results.length < calls.length) {
			if (results.length && !isToolImageTurn(contents[++index])) return payload;
			const user = contents[++index];
			if (user?.role !== "user" || !isObjectList(user.parts)) return payload;
			const responses = user.parts.filter(part => part.functionResponse !== undefined);
			if (!responses.length || user.parts.some(part => part.functionCall !== undefined)) return payload;
			if (responses.length < calls.length && responses.length !== user.parts.length) return payload;
			for (const part of responses) {
				if (!isObject(part.functionResponse)) return payload;
				results.push(part.functionResponse);
			}
			groups.push({ index, parts: user.parts });
		}

		const origin = origins?.[batch];
		const slots = matchBatch(plan[batch++], calls, results, "id");
		if (!slots) return payload;
		if (!slots.length) continue;
		if (origins && calls[0].id === undefined) {
			if (!origin || origin.args.length !== calls.length || origin.results.length !== results.length) continue;
			if (!calls.every((call, i) => call.args === origin.args[i])) continue;
			if (!origin.results.every(({ response, output }, i) =>
				response === results[i].response && response.output === output)) continue;
		}
		let position = 0;
		for (const group of groups) {
			const nextParts = group.parts.map(part => {
				if (part.functionResponse === undefined) return part;
				const response = withInlineAudio(results[position], slots[position], encoding);
				position++;
				return response === part.functionResponse ? part : { ...part, functionResponse: response };
			});
			if (nextParts.some((part, i) => part !== group.parts[i])) {
				updated ??= contents.slice();
				updated[group.index] = { ...contents[group.index], parts: nextParts };
			}
		}
	}

	if (batch !== plan.length) return payload;
	encoding.finish();
	return updated ? { ...payload, contents: updated } : payload;
}

function withResultAudio(step: WireObject, slot: ToolAudioSlot, encoding: WavEncoding): WireObject {
	if (!slot.clips.length || step.is_error) return step;
	// Pi sends a bare string until a result has media. Preserve the original
	// text as a content block when promoting that string to an array.
	let blocks = step.result;
	if (typeof blocks === "string") blocks = blocks ? [{ type: "text", text: blocks }] : [];
	if (!isObjectList(blocks)) return step;

	const existing = blocks
		.filter(block => block.type === "audio" && block.mime_type === WAV)
		.map(block => block.data);
	const added = missingWavs(slot, existing, encoding);
	if (!added.length) return step;
	const audio = added.map(data => {
		const block = { type: "audio", mime_type: WAV, data: "" };
		encoding.append(data, value => { block.data = value; });
		return block;
	});
	return { ...step, result: [...blocks, ...audio] };
}

/** Pi JSON-serializes the top-level Interactions steps directly, without SDK field conversion. */
export const applyInteractionsAudio: ApplyToolAudio = (payload, plan) => {
	if (!plan.length || !isObject(payload) || !isObjectList(payload.input)) return payload;
	const { input } = payload;
	const encoding = createWavEncoding();
	let updated: WireObject[] | undefined;
	let calls: WireObject[] = [];
	let batch = 0;

	for (let i = 0; i < input.length; i++) {
		const step = input[i];
		if (step.type === "function_call") {
			calls.push(step);
			continue;
		}
		if (step.type !== "function_result") {
			if (calls.length && step.type !== "thought" && step.type !== "model_output") return payload;
			continue;
		}

		const start = i;
		while (input[i + 1]?.type === "function_result") i++;
		const results = input.slice(start, i + 1);
		const slots = matchBatch(plan[batch++], calls, results, "call_id");
		if (!slots) return payload;
		calls = [];

		for (const [offset, result] of results.entries()) {
			const next = withResultAudio(result, slots[offset], encoding);
			if (next === result) continue;
			updated ??= input.slice();
			updated[start + offset] = next;
		}
	}

	if (calls.length || batch !== plan.length) return payload;
	encoding.finish();
	return updated ? { ...payload, input: updated } : payload;
};
