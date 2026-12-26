import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	validateToolArguments, type AssistantMessage, type NestedToolCallRecord, type ToolCall, type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionProjection } from "@earendil-works/pi-coding-agent";
import type { MediaAccess } from "./media/access.ts";
import type { MediaAudio } from "./media/index.ts";

const MAX_BOUND_BYTES = 512 * 1024 * 1024;
const MAX_PENDING_BYTES = 512 * 1024 * 1024;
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

type ResponsesItem = Record<string, unknown>;

// Pi 1.11 creates a fresh Jiti graph per extension. Share only the versioned
// protocol, not an index of sessions or receipts. Both the private symbol and
// the class brand must come from the same evaluation of this factory.
function createReplayProtocol() {
	const key = Symbol("aligned Responses output");

	class ReplaySpan {
		readonly #offset: number;
		readonly #items: WeakRef<ResponsesItem>[];
		readonly #digest: string;
		// The same aligned prefix can be emitted on a retry or a later round.
		// A receipt is never a grant for another request reusing the same IDs.
		readonly #requests = new WeakMap<ResponsesItem[], { start: number; batch: WeakRef<ResponsesItem>[] }>();
		readonly #resultCount: number;

		constructor(output: ResponsesItem[], first: number, resultCount: number) {
			this.#offset = first;
			this.#resultCount = resultCount;
			this.#items = output.map(item => new WeakRef(item));
			this.#digest = digest(output);
		}

		static bind(output: ResponsesItem[], first: number, resultCount: number) {
			const anchor = { ...output[first] };
			const copy = output.with(first, anchor);
			Object.defineProperty(anchor, key, { value: new ReplaySpan(copy, first, resultCount) });
			return copy;
		}

		static receipt(item: ResponsesItem) {
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (!descriptor) return;
			const value: unknown = descriptor.value;
			return value !== null && typeof value === "object" && #items in value ? value : false;
		}

		static issue(original: ResponsesItem[], input: ResponsesItem[]) {
			for (const [index, item] of original.entries()) {
				const receipt = ReplaySpan.receipt(item);
				if (!receipt) continue;
				const start = index - receipt.#offset;
				const end = start + receipt.#items.length + receipt.#resultCount;
				if (start < 0 || end > input.length || original.length !== input.length) continue;
				if (receipt.#items.some((ref, i) => ref.deref() !== original[start + i])) continue;

				// Only the bridge may copy an image for its encoding guard. Capture
				// the actual outgoing identities, including the contiguous result run.
				const batch = input.slice(start, end).map(value => new WeakRef(value));
				receipt.#requests.set(input, { start, batch });
			}
		}

		static check(items: ResponsesItem[], first: number) {
			const receipt = ReplaySpan.receipt(items[first]);
			if (!receipt) return receipt;
			const request = receipt.#requests.get(items);
			if (!request || request.start + receipt.#offset !== first) return false;
			const { start, batch } = request;
			const end = start + receipt.#items.length;
			const resultsEnd = start + batch.length;
			if (resultsEnd > items.length || batch.some((ref, i) => ref.deref() !== items[start + i])) return false;
			if (digest(items.slice(start, end)) !== receipt.#digest) return false;
			return { start, end, resultsEnd };
		}
	}

	function digest(items: ResponsesItem[]): string {
		// Do not copy or hash image data, opaque reasoning or native results.
		const hash = createHash("sha256");
		for (const item of items) {
			if (item.type === "message" || item.type === "function_call" || item.type === "custom_tool_call" ||
				item.type === "video_read_call" || item.type === "video_metadata_call") hash.update(JSON.stringify(item));
		}
		return hash.digest("base64");
	}

	Object.freeze(ReplaySpan);
	return Object.freeze({ version: 1, bind: ReplaySpan.bind, issue: ReplaySpan.issue, check: ReplaySpan.check });
}

const REPLAY_SLOT = Symbol.for("mpep.media.replay-span.v1");

function sharedReplayProtocol(): ReturnType<typeof createReplayProtocol> | undefined {
	const slot = Object.getOwnPropertyDescriptor(globalThis, REPLAY_SLOT);
	if (!slot) {
		const value = createReplayProtocol();
		Object.defineProperty(globalThis, REPLAY_SLOT, { value });
		return value;
	}
	// Never overwrite an incompatible installation or invoke an accessor.
	const value = slot.value;
	if (slot.configurable || slot.writable || slot.enumerable || !value || typeof value !== "object" ||
		!Object.isFrozen(value)) return;
	const fields = Object.getOwnPropertyDescriptors(value);
	if (fields.version?.value === 1 && typeof fields.bind?.value === "function" &&
		typeof fields.issue?.value === "function" && typeof fields.check?.value === "function") return value;
}

const replay = sharedReplayProtocol();

/** Called only after the video bridge has matched the entire visible projection. */
export function bindReplaySpan(output: ResponsesItem[], first: number, resultCount: number) {
	return replay?.bind(output, first, resultCount) ?? output;
}

/** Scope the proof to the actual guarded array, never Pi's baseline or transcript. */
export function issueReplaySpans(original: ResponsesItem[], input: ResponsesItem[]): void {
	replay?.issue(original, input);
}

export function checkReplaySpan(input: ResponsesItem[], first: number) {
	return replay?.check(input, first);
}

/** Pi omits native calls, so a video-first gap becomes leading text. Keep
 * only a fingerprint of those ordered blocks, never another transcript. */
export function responsesPrefixDigest(blocks: string[]): string | undefined {
	if (!blocks.length) return;
	const visible = blocks.map(text => text.replace(/[\uD800-\uDFFF]/gu, ""));
	return createHash("sha256").update(JSON.stringify(visible)).digest("base64");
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
	/** Leading public text belongs to the first slot when Pi omits native calls. */
	assistantPrefixDigest?: string;
	/** Text blocks after this call, up to the next call in the same assistant message. */
	assistantTextAfter?: string[];
	/** When present, one originating call ID per clip, in the same order. */
	sourceToolCallIds?: readonly string[];
}

/** One batch per assistant with calls, including empty slots for unrelated tools. */
export type ToolAudioPlan = readonly (readonly ToolAudioSlot[])[];
export type ApplyToolAudio = (payload: unknown, plan: ToolAudioPlan) => unknown;

interface AudioExecution {
	input: object;
	signal?: AbortSignal;
	childSignal?: AbortSignal;
}

export interface ToolAudioStore {
	/** The live tool supplies its issuing execution. Standalone registrations
	 * acquire their run from the first verified tool_result instead. */
	register(toolCallId: string, audio: MediaAudio, source: "audio" | "video", execution?: AudioExecution): ToolAudioRef;
	/** Pending registrations are not replayable until bound to a successful result. */
	hasClips(): boolean;
	/** Affect future plans only, including clips read but not yet bound. */
	setReplayPaused(paused: boolean): void;
	plan(context: TranscriptContext, access: MediaAccess): ToolAudioPlan;
	clear(): void;
}

interface StoredClip {
	paused?: boolean;
	toolCallId: string;
	audio: MediaAudio;
	source: "audio" | "video";
}

interface PendingCall {
	id: string;
	parent?: string;
	key?: string;
}

interface AudioTurn {
	// The assistant records raw arguments, not the validated copy seen by tool_call.
	issued?: Map<string, ToolCall>;
	inputs: WeakMap<object, PendingCall>;
	// Never retain text/images just to recognize a receipt stripped by a later hook.
	outputs: WeakMap<object, string | null>;
}

interface StagedClip extends StoredClip {
	size: number;
	call?: PendingCall;
	signal?: AbortSignal;
	childSignal?: AbortSignal;
	run?: { parent?: string; finished: boolean };
}

// Pi retains the originals in its session entries. A context edit replaces the
// projected content, but preserves the receipt and even the nested metadata.
// Borrow just the values that gave this receipt its meaning, never the history.
interface ReceiptEvidence {
	issued?: WeakRef<ToolCall>;
	content: WeakRef<ToolResultMessage["content"]>;
}

interface BoundClip extends StoredClip {
	evidence: ReceiptEvidence;
	child?: WeakRef<NestedToolCallRecord>;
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
function successfulChildren(result: ToolResultMessage): Map<string, NestedToolCallRecord> {
	const children = new Map<string, NestedToolCallRecord>();
	const seen = new Set<string>();
	const calls = result.nestedCalls?.calls;
	if (!Array.isArray(calls)) return children;
	for (const call of calls) {
		if (!call?.id) continue;
		if (seen.has(call.id)) {
			children.delete(call.id);
			continue;
		}
		seen.add(call.id);
		if (call.name === "read_media" && call.status === "ok" &&
			(call.arguments === undefined || requestedAudio(call.arguments?.audio))) {
			children.set(call.id, call);
		}
	}
	return children;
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
export function createToolAudioStore(
	pi: ExtensionAPI,
	maxBytes = MAX_BOUND_BYTES,
	maxPendingBytes = MAX_PENDING_BYTES,
): ToolAudioStore {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid audio cache budget");
	if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 0) throw new RangeError("Invalid pending WAV budget");
	const pending = new Map<string, StagedClip>();
	const turns = new Map<AbortSignal | undefined, AudioTurn>();
	const watches = new Map<AbortSignal, { keys: Set<string>; abort: () => void }>();
	let pendingBytes = 0;

	// Insertion order is LRU order. A plan already in flight owns its references;
	// eviction must never mutate a buffer or a slot in an existing plan.
	const clips = new Map<string, BoundClip>();
	let bytes = 0;
	let session: ReturnType<typeof captureAudioSession> | undefined;
	let boundaryLeaf: string | null | undefined;

	// Parallel calls share the agent signal. A sandbox may also cancel just one
	// unfinished call. Keep one listener per signal, never one per WAV.
	function watch(signal: AbortSignal | undefined, key: string): void {
		if (!signal) return;
		let group = watches.get(signal);
		if (!group) {
			const keys = new Set<string>();
			const abort = () => {
				turns.delete(signal);
				for (const id of keys) release(id);
			};
			group = { keys, abort };
			watches.set(signal, group);
			signal.addEventListener("abort", abort, { once: true });
		}
		group.keys.add(key);
	}

	function unwatch(signal: AbortSignal | undefined, key: string): void {
		if (!signal) return;
		const group = watches.get(signal);
		if (!group || !group.keys.delete(key) || group.keys.size) return;
		signal.removeEventListener("abort", group.abort);
		watches.delete(signal);
	}

	// The sole exit from pending, whether a receipt is committed or discarded.
	function release(key: string): void {
		const clip = pending.get(key);
		if (!clip) return;
		pending.delete(key);
		pendingBytes -= clip.size;
		unwatch(clip.signal, key);
		unwatch(clip.childSignal, key);
	}

	function clear(): void {
		turns.clear();
		for (const key of pending.keys()) release(key);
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

	function evidenceFor(signal: AbortSignal | undefined, result: ToolResultMessage): ReceiptEvidence {
		// Standalone tool executions may have no issuing assistant event. A live
		// Pi turn always supplies it, including the parent script for nested reads.
		const issued = turns.get(signal)?.issued?.get(result.toolCallId);
		return {
			issued: issued && new WeakRef(issued),
			content: new WeakRef(result.content ?? []),
		};
	}

	function bind(
		key: string, clip: StoredClip, result: ToolResultMessage,
		evidence: ReceiptEvidence, child?: NestedToolCallRecord,
	): ToolAudioRef | undefined {
		const { toolCallId, audio, source } = clip;
		const size = audio.data.byteLength;
		if (size > maxBytes) return;
		for (const oldest of clips.keys()) {
			if (bytes + size <= maxBytes) break;
			evict(oldest);
		}
		// Retain only the original buffer and receipt identity, not the run or signal.
		clips.set(key, {
			toolCallId, audio, source, paused: clip.paused,
			owner: result.toolCallId, tool: result.toolName, timestamp: result.timestamp,
			evidence, child: child && new WeakRef(child),
		});
		bytes += size;
		return { version: 1, key, sourceToolCallId: toolCallId };
	}

	function matchesReceipt(
		evidence: ReceiptEvidence, call: ToolCall, result: ToolResultMessage, request: boolean,
	): boolean {
		const issued = evidence.issued?.deref();
		if (evidence.issued && (!issued || issued.name !== call.name ||
			!isDeepStrictEqual(issued.arguments, call.arguments))) return false;
		const content = evidence.content.deref();
		if (!content) return false;
		if (isDeepStrictEqual(content, result.content)) return true;

		// Pi 1.11 masks images *after* the context hooks. Accept that exact
		// request-only projection, never a replacement in the committed branch.
		if (!request || !content.some(block => block.type === "image") ||
			!pi.getSettings().images?.blockImages) return false;
		const disabled = "Image reading is disabled.";
		const masked = content
			.map(block => block.type === "image" ? { type: "text", text: disabled } : block)
			.filter((block, i, blocks) => block.text !== disabled || blocks[i - 1]?.text !== disabled);
		return isDeepStrictEqual(masked, result.content);
	}

	// Both replay and reachability require a genuine call/result pair. Only
	// replay checks model permissions and promotes hits in the LRU.
	function visitClips(
		call: ToolCall,
		result: ToolResultMessage | undefined,
		visit: (key: string, clip: BoundClip) => void,
		request = false,
	): void {
		if (!call.id || result?.toolName !== call.name || result.isError !== false) return;
		const refs = references(result.details);
		if (!refs.length) return;
		if (call.name !== "codemode" && (call.name !== "read_media" || !requestedAudio(call.arguments?.audio))) return;
		const children = call.name === "codemode" ? successfulChildren(result) : undefined;
		let checked: ReceiptEvidence | undefined;
		let valid = false;
		for (const ref of refs) {
			const clip = clips.get(ref.key);
			if (!clip || clip.owner !== call.id || clip.tool !== call.name || clip.timestamp !== result.timestamp ||
				clip.toolCallId !== ref.sourceToolCallId || (children && !children.has(clip.toolCallId))) continue;
			if (children) {
				const original = clip.child?.deref();
				const current = children.get(clip.toolCallId);
				if (!original || !current || original.argumentsBytes !== current.argumentsBytes ||
					!isDeepStrictEqual(original.arguments, current.arguments)) continue;
			}
			// Siblings share a potentially large parent result. Check it once.
			if (checked !== clip.evidence) {
				checked = clip.evidence;
				valid = matchesReceipt(checked, call, result, request);
			}
			if (valid) visit(ref.key, clip);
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

	function owns(ctx: ExtensionContext): boolean {
		return !session || session.matches(ctx.sessionManager);
	}

	// Pi passes the same validated argument object through tool_call, execute
	// and tool_result. A reused ID is not proof that a late decoder belongs to
	// the new turn, even when the manager or the agent signal is reused.
	function audioTurn(signal?: AbortSignal): AudioTurn {
		let turn = turns.get(signal);
		if (!turn) {
			turn = { inputs: new WeakMap(), outputs: new WeakMap() };
			turns.set(signal, turn);
		}
		return turn;
	}

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "read_media" || event.input.audio !== true || !owns(ctx)) return;
		audioTurn(ctx.signal).inputs.set(event.input, { id: event.toolCallId, parent: event.parentToolCallId });
	});

	function discardPending(ctx: ExtensionContext): void {
		if (!owns(ctx)) return;
		const signal = ctx.signal;
		turns.delete(signal);
		for (const [key, clip] of pending) {
			if (clip.signal === signal) release(key);
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (session?.matches(ctx.sessionManager)) return;
		clear();
		session = captureAudioSession(ctx.sessionManager);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (owns(ctx)) clear();
	});
	pi.on("session_compact", (_event, ctx) => prune(ctx.sessionManager));
	pi.on("session_tree", (_event, ctx) => prune(ctx.sessionManager));
	// Boundary drafts are only previews during turn_end. A later extension can
	// still add or remove a compaction. Check the committed tail if Pi continues
	// before settling, without rescanning the whole history on ordinary turns.
	pi.on("turn_end", (_event, ctx) => {
		discardPending(ctx);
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
	pi.on("agent_end", (_event, ctx) => discardPending(ctx));

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "read_media" || !pending.size || !owns(ctx)) return;
		const signal = ctx.signal;
		const call = turns.get(signal)?.inputs.get(event.input);
		const parent = event.parentToolCallId;
		const refs = references(event.details);
		if (call?.key && !pending.get(call.key)?.run && call.id === event.toolCallId && call.parent === parent &&
			!refs.some(ref => ref.key === call.key && ref.sourceToolCallId === call.id)) {
			// An earlier hook removed the receipt. Only the exact invocation can surrender it.
			release(call.key);
		}
		for (const ref of refs) {
			const clip = pending.get(ref.key);
			if (!clip || clip.run || clip.toolCallId !== event.toolCallId || ref.sourceToolCallId !== event.toolCallId) continue;
			if (clip.call && (clip.call !== call || clip.signal !== signal || clip.call.parent !== parent)) continue;
			// Only an immediate Pi child is eligible, never an ID prefix in isolation.
			if (event.isError !== false || event.input.audio !== true || signal?.aborted ||
				(parent && (!event.toolCallId.startsWith(`${parent}/`) ||
					!/^\/[1-9]\d*$/.test(event.toolCallId.slice(parent.length))))) {
				release(ref.key);
				continue;
			}
			if (!clip.call) {
				clip.signal = signal;
				watch(signal, ref.key);
			}
			clip.run = { parent, finished: false };
			rememberOutput(signal, ref.key, event);
		}
	});

	// Pi forwards content and details by identity unless a hook replaces them.
	// A stripped receipt is disposable only with a surviving witness. If both
	// disappeared, defer to parent/turn cleanup instead of guessing from an ID.
	function rememberOutput(signal: AbortSignal | undefined, key: string, result: { content: object; details?: unknown }): void {
		const { outputs } = audioTurn(signal);
		for (const value of [result.content, result.details]) {
			if (!value || typeof value !== "object") continue;
			const previous = outputs.get(value);
			outputs.set(value, previous === undefined || previous === key ? key : null);
		}
	}

	function finalRefs(
		signal: AbortSignal | undefined,
		id: string,
		result: { content: object; details?: unknown },
		parent?: string,
	): ToolAudioRef[] {
		const refs = references(result.details);
		const outputs = turns.get(signal)?.outputs;
		for (const value of [result.content, result.details]) {
			if (!value || typeof value !== "object") continue;
			const key = outputs?.get(value);
			if (!key || refs.some(ref => ref.key === key)) continue;
			const clip = pending.get(key);
			if (clip?.run && clip.toolCallId === id && clip.run.parent === parent) release(key);
		}
		return refs;
	}

	// Unlike tool_result, this sees the final outcome after all result hooks.
	// Successful children now belong to the parent, not to its sandbox signal.
	pi.on("tool_execution_end", (event, ctx) => {
		if (!pending.size || !owns(ctx)) return;
		const signal = ctx.signal;
		if (event.toolName === "codemode" && event.isError) {
			for (const [key, clip] of pending) {
				if (clip.signal === signal && clip.run?.parent === event.toolCallId) release(key);
			}
		}
		if (event.toolName !== "read_media" || !event.result) return;
		const refs = finalRefs(signal, event.toolCallId, event.result, event.parentToolCallId);
		for (const ref of refs) {
			const clip = pending.get(ref.key);
			if (!clip?.run || clip.run.finished || clip.run.parent !== event.parentToolCallId ||
				clip.signal !== signal || clip.toolCallId !== event.toolCallId) continue;
			if (event.isError !== false || ref.sourceToolCallId !== event.toolCallId) {
				release(ref.key);
				continue;
			}
			clip.run.finished = true;
			if (!clip.run.parent) rememberOutput(signal, ref.key, event.result);
			unwatch(clip.childSignal, ref.key);
			clip.childSignal = undefined;
		}
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant" && owns(ctx)) {
			const issued = new Map<string, ToolCall>();
			for (const block of message.content) {
				if (block.type === "toolCall" && (block.name === "read_media" || block.name === "codemode")) {
					issued.set(block.id, block);
				}
			}
			if (issued.size) audioTurn(ctx.signal).issued = issued;
			return;
		}
		if (message.role !== "toolResult" || !pending.size || !owns(ctx)) return;
		const signal = ctx.signal;
		if (message.toolName === "read_media") {
			const refs = finalRefs(signal, message.toolCallId, message);
			for (const ref of refs) {
				const clip = pending.get(ref.key);
				if (!clip?.run || clip.run.parent || clip.signal !== signal || clip.toolCallId !== message.toolCallId) continue;
				release(ref.key);
				// A real execution also needs a verified final outcome, even if a
				// message hook restores the original details after a tool failure.
				if (clip.call && !clip.run.finished) continue;
				if (message.isError === false && ref.sourceToolCallId === message.toolCallId) {
					bind(ref.key, clip, message, evidenceFor(signal, message));
				}
			}
			return;
		}
		if (message.toolName !== "codemode") return;

		// Pi attaches nestedCalls at message_start, after codemode's own tool_result.
		// Only the real parent message can commit the children, in invocation order.
		const children = new Map<string, [string, StagedClip] | undefined>();
		for (const [key, clip] of pending) {
			if (clip.run?.parent !== message.toolCallId || clip.signal !== signal) continue;
			release(key);
			if (!clip.run.finished) continue;
			const id = clip.toolCallId;
			children.set(id, children.has(id) ? undefined : [key, clip]);
		}
		if (!children.size || message.isError !== false) return;
		const details = message.details;
		if (details != null && (typeof details !== "object" || Array.isArray(details))) return;
		const refs: ToolAudioRef[] = [];
		const evidence = evidenceFor(signal, message);
		for (const [id, record] of successfulChildren(message)) {
			const child = children.get(id);
			if (!child) continue;
			const ref = bind(child[0], child[1], message, evidence, record);
			if (ref) refs.push(ref);
		}
		if (refs.length) return { message: { ...message, details: { ...details, mpepAudio: refs } } };
	});

	return {
		register(toolCallId, audio, source, execution) {
			const signal = execution?.signal;
			const childSignal = execution?.childSignal === signal ? undefined : execution?.childSignal;
			signal?.throwIfAborted();
			childSignal?.throwIfAborted();
			const call = execution && turns.get(signal)?.inputs.get(execution.input);
			if (execution && (!call || call.id !== toolCallId || call.key)) {
				throw new Error("This WAV read no longer belongs to the active turn.");
			}

			// Admission is synchronous and precedes the tool's success result. Waiting
			// here would deadlock a serial child whose parent must commit the batch.
			const size = audio.data.byteLength;
			if (size > maxPendingBytes - pendingBytes) {
				throw new RangeError("Pending WAV audio limit exceeded. Split audio reads into smaller batches across turns.");
			}
			const key = randomUUID();
			if (call) call.key = key;
			pending.set(key, { toolCallId, audio, source, size, signal, childSignal, call });
			pendingBytes += size;
			watch(signal, key);
			watch(childSignal, key);
			return { version: 1, key, sourceToolCallId: toolCallId };
		},

		hasClips: () => clips.size > 0,

		setReplayPaused(paused) {
			// Mark receipts, not buffers or call IDs: a later read can reuse both.
			// Existing plans hold the original audio, never this mutable flag.
			for (const clip of pending.values()) clip.paused = paused;
			for (const clip of clips.values()) clip.paused = paused;
		},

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
						if (clip.paused || (access.mode !== "full" && clip.source !== "audio")) return;
						clips.delete(key);
						clips.set(key, clip);
						allowed.push(clip);
					}, true);
					if (allowed.length) {
						slot.clips = allowed.map(clip => clip.audio);
						slot.sourceToolCallIds = allowed.map(clip => clip.toolCallId);
					}
					return slot;
				});
				// Responses splits a single assistant turn into separate wire items.
				// Preserve the exact gaps, not a blanket permission to cross messages.
				if (replay && access.model.api === "openai-responses" && content.length > calls.length &&
					batch.some(slot => slot.clips.length)) {
					const leading: string[] = [];
					let index = -1;
					for (const block of content) {
						if (block.type === "toolCall") index++;
						else if (block.type === "text") {
							if (index >= 0) (batch[index].assistantTextAfter ??= []).push(block.text);
							else leading.push(block.text);
						}
					}
					if (leading.length) batch[0].assistantPrefixDigest = responsesPrefixDigest(leading);
				}
				batches.push(batch);
			});
			return batches;
		},
		clear,
	};
}
