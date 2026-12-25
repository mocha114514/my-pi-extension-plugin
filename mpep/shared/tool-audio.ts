import { randomUUID } from "node:crypto";
import type { ToolCall, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MediaAccess } from "./media/access.ts";
import type { MediaAudio } from "./media/index.ts";

/** The only audio state carried by a Pi message. No bytes, paths or replay permissions. */
export type ToolAudioRef = {
	version: 1;
	key: string;
	sourceToolCallId: string;
};

export interface ToolAudioSlot {
	toolCallId: string;
	toolName: string;
	clips: readonly MediaAudio[];
	/** When present, one originating call ID per clip, in the same order. */
	sourceToolCallIds?: readonly string[];
}

/** One batch per assistant with calls, including empty slots for unrelated tools. */
export type ToolAudioPlan = readonly (readonly ToolAudioSlot[])[];
export type ApplyToolAudio = (payload: unknown, plan: ToolAudioPlan) => unknown;

export interface ToolAudioStore {
	register(toolCallId: string, audio: MediaAudio, source: "audio" | "video"): ToolAudioRef;
	/** Pending registrations are not replayable until bound to a successful result. */
	hasClips(): boolean;
	plan(context: TranscriptContext, access: MediaAccess): ToolAudioPlan;
	clear(): void;
}

interface StoredClip {
	toolCallId: string;
	audio: MediaAudio;
	source: "audio" | "video";
}

interface StagedClip extends StoredClip {
	run?: { parent?: string; signal?: AbortSignal; finished: boolean };
}

interface BoundClip extends StoredClip {
	owner: string;
	tool: string;
	timestamp: number;
}

/** Read only our structured references. The owner and source kind come from memory. */
function references(details: unknown): ToolAudioRef[] {
	if (!details || typeof details !== "object" || !("mpepAudio" in details)) return [];
	if (!Array.isArray(details.mpepAudio)) return [];
	const refs = new Map<string, ToolAudioRef>();
	for (const ref of details.mpepAudio) {
		if (ref?.version === 1 && typeof ref.key === "string" && typeof ref.sourceToolCallId === "string") {
			refs.set(ref.key, ref);
		}
	}
	return [...refs.values()];
}

/** Pi records children in invocation order, not completion order. Its bounded record
 * may omit arguments; in that case the live child hook still has to prove audio:true. */
function successfulChildren(result: ToolResultMessage): Set<string> {
	const ids = new Set<string>();
	const seen = new Set<string>();
	const calls = result.nestedCalls?.calls;
	if (!Array.isArray(calls)) return ids;
	for (const call of calls) {
		if (!call?.id) continue;
		if (seen.has(call.id)) {
			ids.delete(call.id);
			continue;
		}
		seen.add(call.id);
		if (call.name === "read_media" && call.status === "ok" &&
			(call.arguments === undefined || call.arguments?.audio === true)) {
			ids.add(call.id);
		}
	}
	return ids;
}

/**
 * Mirror Pi's tool batches before provider-specific ID rewrites. A system update may
 * interrupt a batch; a user or another assistant closes it. Missing results still
 * occupy their call slots because Pi can synthesize an error during serialization.
 */
function planBatches(
	context: TranscriptContext,
	resolve: (call: ToolCall, result: ToolResultMessage) => StoredClip[],
): ToolAudioPlan {
	const batches: ToolAudioSlot[][] = [];
	let calls: ToolCall[] = [];
	const results = new Map<string, ToolResultMessage | undefined>();

	function closeBatch(): void {
		if (!calls.length) return;
		// Duplicate IDs on either side are ambiguous, even for identical tool names.
		const seen = new Set<string>();
		for (const call of calls) {
			if (seen.has(call.id)) results.delete(call.id);
			seen.add(call.id);
		}

		batches.push(calls.map(call => {
			const toolCallId = call.id ?? "";
			const result = results.get(toolCallId);
			const clips = toolCallId && result?.toolName === call.name && result.isError === false
				? resolve(call, result)
				: [];
			return {
				toolCallId,
				toolName: call.name,
				clips: clips.map(clip => clip.audio),
				...(clips.length ? { sourceToolCallIds: clips.map(clip => clip.toolCallId) } : {}),
			};
		}));
		calls = [];
		results.clear();
	}

	for (const message of context.messages) {
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			if (!calls.length) continue;
			const id = message.toolCallId;
			results.set(id, results.has(id) ? undefined : message);
			continue;
		}

		closeBatch();
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			calls = (message.content ?? []).filter(block => block.type === "toolCall");
		}
	}
	closeBatch();
	return batches;
}

/** One owner per extension instance. Registration is not permission to replay a clip. */
export function createToolAudioStore(pi: ExtensionAPI): ToolAudioStore {
	const pending = new Map<string, StagedClip>();
	const clips = new Map<string, BoundClip>();

	function clear(): void {
		pending.clear();
		clips.clear();
	}

	function bind(key: string, clip: StoredClip, result: ToolResultMessage): ToolAudioRef {
		const { toolCallId, audio, source } = clip;
		// Move the one buffer into the session cache. Do not retain the event,
		// signal, tool arguments or any other part of the transcript.
		pending.delete(key);
		clips.set(key, {
			toolCallId, audio, source,
			owner: result.toolCallId, tool: result.toolName, timestamp: result.timestamp,
		});
		return { version: 1, key, sourceToolCallId: toolCallId };
	}

	// Unclaimed registrations (aborts, removed details, non-codemode parents)
	// must not be matched by the next batch if Pi reuses the same call IDs.
	function discardPending(signal?: AbortSignal): void {
		for (const [key, clip] of pending) {
			if (!clip.run || clip.run.signal === signal) pending.delete(key);
		}
	}

	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);
	pi.on("turn_end", (_event, ctx) => discardPending(ctx.signal));
	pi.on("agent_end", (_event, ctx) => discardPending(ctx.signal));

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "read_media") return;
		for (const ref of references(event.details)) {
			const clip = pending.get(ref.key);
			if (!clip || clip.toolCallId !== event.toolCallId || ref.sourceToolCallId !== event.toolCallId) continue;
			if (event.isError !== false || event.input.audio !== true) {
				pending.delete(ref.key);
				continue;
			}
			const parent = event.parentToolCallId;
			// Only an immediate Pi child is eligible, never an ID prefix in isolation.
			if (parent && (!event.toolCallId.startsWith(`${parent}/`) ||
				!/^\/[1-9]\d*$/.test(event.toolCallId.slice(parent.length)))) {
				pending.delete(ref.key);
				continue;
			}
			clip.run ??= { parent, signal: ctx.signal, finished: false };
		}
	});

	// Unlike tool_result, this event sees the final outcome after all result hooks.
	// Nested results have no message of their own, so verify their references here.
	pi.on("tool_execution_end", (event, ctx) => {
		if (event.toolName !== "read_media" || !event.parentToolCallId || event.isError !== false) return;
		for (const ref of references(event.result?.details)) {
			const clip = pending.get(ref.key);
			if (clip?.run?.parent === event.parentToolCallId && clip.run.signal === ctx.signal &&
				clip.toolCallId === event.toolCallId && ref.sourceToolCallId === event.toolCallId) {
				clip.run.finished = true;
			}
		}
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "toolResult" || !pending.size) return;
		if (message.toolName === "read_media") {
			for (const ref of references(message.details)) {
				const clip = pending.get(ref.key);
				if (!clip?.run || clip.run.parent || clip.run.signal !== ctx.signal ||
					clip.toolCallId !== message.toolCallId) continue;
				if (message.isError === false && ref.sourceToolCallId === message.toolCallId) bind(ref.key, clip, message);
				else pending.delete(ref.key);
			}
			return;
		}
		if (message.toolName !== "codemode") return;

		// Pi attaches nestedCalls at message_start, after codemode's own tool_result.
		// Only the real parent message can commit the children, in invocation order.
		const children = new Map<string, [string, StagedClip] | undefined>();
		for (const [key, clip] of pending) {
			if (clip.run?.parent !== message.toolCallId || clip.run.signal !== ctx.signal) continue;
			pending.delete(key);
			if (!clip.run.finished) continue;
			const id = clip.toolCallId;
			children.set(id, children.has(id) ? undefined : [key, clip]);
		}
		if (!children.size || message.isError !== false) return;
		const details = message.details;
		if (details != null && (typeof details !== "object" || Array.isArray(details))) return;
		const refs: ToolAudioRef[] = [];
		for (const id of successfulChildren(message)) {
			const child = children.get(id);
			if (child) refs.push(bind(child[0], child[1], message));
		}
		if (refs.length) return { message: { ...message, details: { ...details, mpepAudio: refs } } };
	});

	return {
		register(toolCallId, audio, source) {
			const key = randomUUID();
			pending.set(key, { toolCallId, audio, source });
			return { version: 1, key, sourceToolCallId: toolCallId };
		},

		hasClips: () => clips.size > 0,

		plan(context, access) {
			return planBatches(context, (call, result) => {
				if (!clips.size || (access.mode !== "full" && access.mode !== "audio-only")) return [];
				if (call.name !== "codemode" && (call.name !== "read_media" || call.arguments?.audio !== true)) return [];
				const refs = references(result.details);
				if (!refs.length) return [];
				const children = call.name === "codemode" ? successfulChildren(result) : undefined;
				const allowed: StoredClip[] = [];
				for (const ref of refs) {
					const clip = clips.get(ref.key);
					if (!clip || clip.owner !== call.id || clip.tool !== call.name || clip.timestamp !== result.timestamp ||
						clip.toolCallId !== ref.sourceToolCallId || (children && !children.has(clip.toolCallId))) continue;
					if (access.mode === "full" || clip.source === "audio") allowed.push(clip);
				}
				return allowed;
			});
		},
		clear,
	};
}
