import type { ToolCall } from "@earendil-works/pi-ai";
import type { MessageState, ToolActivity, ToolKey, ToolRecord } from "../extension-types.ts";

// A wire ID identifies a pending call, not a transcript row. The current call
// advances as messages arrive; mounted renderers and their clicks never do.
const latest = new Map<string, ToolActivity | undefined>();
const executing = new Map<string, ToolKey>();
const awaitingMessage = new Map<string, ToolKey>();
let rendererKeys = new WeakMap<object, ToolKey>();
let executionArgs = new WeakMap<object, ToolKey>();
let completedContent = new WeakMap<object, ToolKey>();
let replay: Map<string, ToolKey> | undefined;

export function resetToolInstances(): void {
	latest.clear();
	executing.clear();
	awaitingMessage.clear();
	rendererKeys = new WeakMap();
	executionArgs = new WeakMap();
	completedContent = new WeakMap();
	replay = undefined;
}

export function registerCall(id: string): ToolActivity {
	const key = !id || latest.has(id) ? Symbol(id) : id;
	const activity: ToolActivity = { type: "tool", toolCallId: id, key };
	latest.set(id, activity);
	return activity;
}

export function createToolRecord(id: ToolKey, block: ToolCall): ToolRecord {
	return {
		id,
		name: block.name,
		args: block.arguments,
		output: "",
		isPartial: true,
		isError: false,
		isExpanded: false,
	};
}

export function retireCall(activity: ToolActivity): void {
	// Reserve the wire ID. Deleting it would let a later call reuse an older
	// transcript key; routing back to the preceding call is equally unsafe.
	if (latest.get(activity.toolCallId) === activity) latest.set(activity.toolCallId, undefined);
}

// Some streaming adapters publish an empty ID until a later delta. Keep
// the row, but let the completed ID route all subsequent protocol events.
export function completeStreamId(activity: ToolActivity, id: string): void {
	if (activity.toolCallId || !id) return;
	if (latest.get("") === activity) latest.delete("");
	activity.toolCallId = id;
	latest.set(id, activity);
}

export function latestCall(id: string): ToolKey | undefined {
	return latest.get(id)?.key;
}

// Pi replays the whole index before constructing any tool components. Each
// addMessageToChat(assistant) is followed by that message's native constructors.
// Stage only this message, never a FIFO of results (a result may be missing).
export function stageReplayTools(state?: MessageState): void {
	replay = undefined;
	if (!state) return;
	for (const block of state.blocks.values()) {
		if (block !== "text" && block.type === "tool") {
			(replay ??= new Map()).set(block.toolCallId, block.key);
		}
	}
}

export function bindRenderer(state: object, id: string): ToolKey | undefined {
	const bound = rendererKeys.get(state);
	if (bound !== undefined) return bound;
	const key = replay?.get(id) ?? latestCall(id);
	replay?.delete(id);
	if (key !== undefined) rendererKeys.set(state, key);
	return key;
}

export function rendererKey(state: object): ToolKey | undefined {
	return rendererKeys.get(state);
}

// A new streamed call can already exist when the previous result is delivered.
// Route execution events by start and its persisted copy by end, not by the
// newest assistant slot. Pi starts even failed/invalid calls before ending them.
export function startExecution(id: string, args?: object): void {
	const call = latest.get(id);
	if (!call) return;
	call.started = true;
	const key = call.key;
	executing.set(id, key);
	if (args && typeof args === "object") executionArgs.set(args, key);
}

export function executingKey(id: string, args?: object): ToolKey | undefined {
	const current = executing.get(id);
	// Pi forwards toolCall.arguments on both start and update. A deferred
	// partial from a superseded call must never write to its successor.
	const origin = args && executionArgs.get(args);
	return origin !== undefined && origin !== current ? undefined : current;
}

export function finishExecution(id: string, result: unknown): ToolKey | undefined {
	const key = executing.get(id);
	if (key === undefined) return undefined;
	executing.delete(id);
	awaitingMessage.set(id, key);
	// Pi builds the persisted ToolResultMessage with the same content array.
	// Use that identity if available; extensions may also replace the message.
	if (result && typeof result === "object" && "content" in result && Array.isArray(result.content)) {
		completedContent.set(result.content, key);
	}
	return key;
}

export function endedKey(id: string): ToolKey | undefined {
	return awaitingMessage.get(id);
}

export function resultMessageKey(id: string, content: object): ToolKey | undefined {
	const key = completedContent.get(content) ?? awaitingMessage.get(id);
	if (awaitingMessage.get(id) === key) awaitingMessage.delete(id);
	return key;
}
