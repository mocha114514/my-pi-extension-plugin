import { randomUUID } from "node:crypto";
import {
	validateToolArguments, type AssistantMessage, type ToolCall, type ToolResultMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionProjection } from "@earendil-works/pi-coding-agent";
import type { MediaAccess } from "./media/access.ts";
import type { MediaAudio } from "./media/index.ts";

const MAX_BOUND_BYTES = 512 * 1024 * 1024;
type Manager = ExtensionContext["sessionManager"];

/** Pi can bind its UI again on the same manager, or open a different file with
 * the same session ID. Snapshot both values before the manager can change. */
export function captureAudioSession(manager: Manager) {
	const id = manager.getSessionId();
	const file = manager.getSessionFile();
	return {
		id,
		matches: (other: Manager) => manager === other && id === other.getSessionId() && file === other.getSessionFile(),
	};
}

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
	/** Present only for a unique result at this call's original batch position. */
	positionalResult?: "success" | "error";
	/** Text blocks after this call, up to the next call in the same assistant message. */
	assistantTextAfter?: string[];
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

// Pi validates a copy for execution but keeps the original arguments in both
// assistant and nested records. Recheck only the recorded flag with Pi's own
// coercion rules. This never substitutes for the strict live tool_result check.
const audioFlag = {
	name: "read_media",
	description: "",
	parameters: { type: "object", properties: { audio: { type: "boolean" } } },
};

function requestedAudio(value: unknown): boolean {
	if (typeof value !== "string" && typeof value !== "number") return value === true;
	try {
		const args = validateToolArguments(audioFlag, {
			type: "toolCall", name: audioFlag.name, id: "replay", arguments: { audio: value },
		});
		return args.audio === true;
	} catch {
		return false;
	}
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
			(call.arguments === undefined || requestedAudio(call.arguments?.audio))) {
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
function visitBatches(
	messages: SessionProjection["messages"] | TranscriptContext["messages"],
	visit: (
		calls: ToolCall[],
		results: ReadonlyMap<string, ToolResultMessage | undefined>,
		content: AssistantMessage["content"],
	) => void,
): void {
	let content: AssistantMessage["content"] = [];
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

		visit(calls, results, content);
		calls = [];
		results.clear();
	}

	for (const message of messages) {
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			if (!calls.length) continue;
			const id = message.toolCallId;
			results.set(id, results.has(id) ? undefined : message);
			continue;
		}

		closeBatch();
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			content = message.content ?? [];
			calls = content.filter(block => block.type === "toolCall");
		}
	}
	closeBatch();
}

/** One owner per extension instance. Registration is not permission to replay a clip. */
export function createToolAudioStore(pi: ExtensionAPI, maxBytes = MAX_BOUND_BYTES): ToolAudioStore {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid audio cache budget");
	const pending = new Map<string, StagedClip>();
	// Insertion order is LRU order. A plan already in flight owns its references;
	// eviction must never mutate a buffer or a slot in an existing plan.
	const clips = new Map<string, BoundClip>();
	let bytes = 0;
	let session: ReturnType<typeof captureAudioSession> | undefined;
	let boundaryLeaf: string | null | undefined;

	function clear(): void {
		pending.clear();
		clips.clear();
		bytes = 0;
		boundaryLeaf = undefined;
		session = undefined;
	}

	function evict(key: string): void {
		const clip = clips.get(key);
		if (!clip) return;
		bytes -= clip.audio.data.byteLength;
		clips.delete(key);
	}

	function bind(key: string, clip: StoredClip, result: ToolResultMessage): ToolAudioRef | undefined {
		const { toolCallId, audio, source } = clip;
		pending.delete(key);
		const size = audio.data.byteLength;
		if (size > maxBytes) return;
		for (const oldest of clips.keys()) {
			if (bytes + size <= maxBytes) break;
			evict(oldest);
		}
		// Retain only the original buffer and receipt identity, not the run or signal.
		clips.set(key, {
			toolCallId, audio, source,
			owner: result.toolCallId, tool: result.toolName, timestamp: result.timestamp,
		});
		bytes += size;
		return { version: 1, key, sourceToolCallId: toolCallId };
	}

	// Both replay and reachability require a genuine call/result pair. Only
	// replay checks model permissions and promotes hits in the LRU.
	function visitClips(
		call: ToolCall,
		result: ToolResultMessage | undefined,
		visit: (key: string, clip: BoundClip) => void,
	): void {
		if (!call.id || result?.toolName !== call.name || result.isError !== false) return;
		const refs = references(result.details);
		if (!refs.length) return;
		if (call.name !== "codemode" && (call.name !== "read_media" || !requestedAudio(call.arguments?.audio))) return;
		const children = call.name === "codemode" ? successfulChildren(result) : undefined;
		for (const ref of refs) {
			const clip = clips.get(ref.key);
			if (!clip || clip.owner !== call.id || clip.tool !== call.name || clip.timestamp !== result.timestamp ||
				clip.toolCallId !== ref.sourceToolCallId || (children && !children.has(clip.toolCallId))) continue;
			visit(ref.key, clip);
		}
	}

	function prune(manager: Manager): void {
		if (session && !session.matches(manager)) return;
		boundaryLeaf = undefined;
		if (!clips.size) return;
		const live = new Set<string>();
		visitBatches(manager.buildSessionProjection().messages, (calls, results) => {
			for (const call of calls) visitClips(call, results.get(call.id), key => live.add(key));
		});
		for (const key of clips.keys()) if (!live.has(key)) evict(key);
	}

	// Unclaimed registrations (aborts, removed details, non-codemode parents)
	// must not be matched by the next batch if Pi reuses the same call IDs.
	function discardPending(signal?: AbortSignal): void {
		for (const [key, clip] of pending) {
			if (!clip.run || clip.run.signal === signal) pending.delete(key);
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (session?.matches(ctx.sessionManager)) return;
		clear();
		session = captureAudioSession(ctx.sessionManager);
	});
	pi.on("session_shutdown", clear);
	pi.on("session_compact", (_event, ctx) => prune(ctx.sessionManager));
	pi.on("session_tree", (_event, ctx) => prune(ctx.sessionManager));
	// Boundary drafts are only previews during turn_end. A later extension can
	// still add or remove a compaction. Check the committed tail if Pi continues
	// before settling, without rescanning the whole history on ordinary turns.
	pi.on("turn_end", (_event, ctx) => {
		discardPending(ctx.signal);
		if (clips.size && session?.matches(ctx.sessionManager)) boundaryLeaf = ctx.sessionManager.getLeafId();
	});
	pi.on("context_with_system", (_event, ctx) => {
		const manager = ctx.sessionManager;
		if (boundaryLeaf === undefined || !session?.matches(manager)) return;
		const before = boundaryLeaf;
		boundaryLeaf = undefined;
		for (let id = manager.getLeafId(); id !== null && id !== before;) {
			const entry = manager.getEntry(id);
			if (!entry || entry.type === "compaction" || entry.type === "context_edit") {
				prune(manager);
				break;
			}
			id = entry.parentId;
		}
	});
	// Also covers agent_before_settle drafts with no subsequent request.
	pi.on("agent_settled", (_event, ctx) => prune(ctx.sessionManager));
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
			if (!child) continue;
			const ref = bind(child[0], child[1], message);
			if (ref) refs.push(ref);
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
			const batches: ToolAudioSlot[][] = [];
			const replay = clips.size > 0 && (access.mode === "full" || access.mode === "audio-only");
			visitBatches(context.messages, (calls, results, content) => {
				// Map iteration preserves the real result order before Pi fills gaps.
				// Keep this evidence separate from ID lookup, which allows reordering.
				const ordered = results.size === calls.length ? results.values() : undefined;
				const batch = calls.map(call => {
					const slot: ToolAudioSlot = { toolCallId: call.id ?? "", toolName: call.name, clips: [] };
					if (!replay) return slot;
					const atPosition = ordered?.next().value;
					if (call.id && atPosition?.toolCallId === call.id && atPosition.toolName === call.name) {
						slot.positionalResult = atPosition.isError ? "error" : "success";
					}
					const allowed: BoundClip[] = [];
					visitClips(call, results.get(call.id), (key, clip) => {
						if (access.mode !== "full" && clip.source !== "audio") return;
						clips.delete(key);
						clips.set(key, clip);
						allowed.push(clip);
					});
					if (allowed.length) {
						slot.clips = allowed.map(clip => clip.audio);
						slot.sourceToolCallIds = allowed.map(clip => clip.toolCallId);
					}
					return slot;
				});
				// Responses splits a single assistant turn into separate wire items.
				// Preserve the exact gaps, not a blanket permission to cross messages.
				if (replay && access.model.api === "openai-responses" && content.length > calls.length) {
					let index = -1;
					for (const block of content) {
						if (block.type === "toolCall") index++;
						else if (block.type === "text" && index >= 0) {
							(batch[index].assistantTextAfter ??= []).push(block.text);
						}
					}
				}
				batches.push(batch);
			});
			return batches;
		},
		clear,
	};
}
