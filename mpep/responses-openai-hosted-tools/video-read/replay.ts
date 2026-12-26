import { isDeepStrictEqual } from "node:util";
import { getSupportedThinkingLevels, type Api, type Model, type StreamOptions } from "@earendil-works/pi-ai";
import type { ContextWithSystemEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { MediaReader } from "../../shared/media/types.ts";
import { bindReplaySpan, issueReplaySpans } from "../../shared/tool-audio.ts";
import { executeVideoCall, type AuthorizedVideos } from "./executor.ts";
import { parseVideoCall, videoReference, type VideoCall } from "./protocol.ts";
import { matchesProjection } from "./projection.ts";

type Item = Record<string, unknown>;
export interface VideoPayload extends Item {
    input: Item[];
    tools: Item[];
}

function record(value: unknown): value is Item {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function clientPayload(value: unknown): value is VideoPayload {
    return record(value) && Array.isArray(value.input) && value.input.every(record) &&
        Array.isArray(value.tools) && value.tools.every(record) &&
        value.tools.some(tool => tool.type === "video_read" && tool.execution === "client") &&
        !value.tools.some(tool => tool.type === "video_read" && tool.execution !== "client");
}

// Inspect wire slots, not arbitrary text, tool arguments or frame request options.
function imagePart(value: unknown): boolean {
    return record(value) && (value.type === "input_image" || value.type === "output_image" ||
        value.type === "computer_screenshot" || value.image_url != null);
}

function carriesImage(item: Item): boolean {
    if (item.type === "image_generation_call" && item.result != null) return true;
    if (item.type === "video_read_call_output" && record(item.output) && Array.isArray(item.output.frames)) {
        return item.output.frames.length > 0;
    }
    return imagePart(item) || (Array.isArray(item.content) && item.content.some(imagePart)) ||
        (Array.isArray(item.output) ? item.output.some(imagePart) : imagePart(item.output));
}

function requireImagesAllowed(imagesBlocked: () => boolean): void {
    if (imagesBlocked()) throw new Error("Video continuation stopped by images.blockImages.");
}

/** Pi retries the same params without rerunning onPayload. Recheck at each SDK JSON encoding. */
export function guardVideoPayload(
    payload: VideoPayload,
    imagesBlocked: () => boolean,
    checkGrants?: () => void,
): VideoPayload {
    const image = payload.input.findIndex(carriesImage);
    if (image < 0 && !checkGrants) return payload;
    if (image >= 0) requireImagesAllowed(imagesBlocked);
    const index = image >= 0 ? image : payload.input.findIndex(item => Array.isArray(item.content) &&
        item.content.some(part => record(part) && part.type === "input_video_reference"));
    if (index < 0) throw alignmentError();

    // One check covers the entire request. Keep it off Pi's source objects and
    // the stored retry snapshot. The audio overlay may copy tool result arrays
    // and their parent items, but retains the individual image parts.
    const item = payload.input[index];
    const output = Array.isArray(item.output) ? item.output : undefined;
    const part = output?.findIndex(imagePart) ?? -1;
    const guarded = { ...(output && part >= 0 ? output[part] : item) };
    Object.defineProperty(guarded, "toJSON", {
        value() {
            checkGrants?.();
            if (image >= 0) requireImagesAllowed(imagesBlocked);
            return this;
        },
    });
    const copy = output && part >= 0 ? { ...item, output: output.with(part, guarded) } : guarded;
    const input = payload.input.with(index, copy);
    // The bridge rechecks the live grants before reaching this point. Bind
    // only the outgoing copy; stored prefixes can outlive a single request.
    if (checkGrants) issueReplaySpans(payload.input, input);
    return { ...payload, input };
}

export function alignmentError(): Error {
    return new Error("Video continuation stopped: the Responses history no longer matches this request.");
}

function native(item: Item): boolean {
    return (item.type === "video_metadata_call" || item.type === "video_read_call") && item.execution === "client";
}

/** One collector per provider request. Never execute a delta, or both copies of a completed item. */
export class VideoStream {
    private readonly done = new Map<number, Item>();
    private readonly started = new Set<number>();
    private readonly inputs = new Map<number, string>();
    private readonly namespaces = new Map<number, string>();
    private responseId?: string;
    private output?: Item[];
    private invalid = false;

    observe(event: unknown): void {
        if (!record(event)) return;
        // Pi retains streamed arguments when the final item omits them. Keep
        // the same fallback by output index, not by completion order. A done
        // value replaces (rather than appends to) the accumulated deltas.
        const slot = event.output_index;
        if (typeof slot === "number" && this.inputs.has(slot)) {
            if (event.type === "response.function_call_arguments.delta" || event.type === "response.custom_tool_call_input.delta") {
                if (typeof event.delta === "string") this.inputs.set(slot, this.inputs.get(slot)! + event.delta);
                return;
            }
            if (event.type === "response.function_call_arguments.done" || event.type === "response.custom_tool_call_input.done") {
                const value = event.type === "response.function_call_arguments.done" ? event.arguments : event.input;
                if (typeof value === "string") this.inputs.set(slot, value);
                return;
            }
        }
        if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
            const index = event.output_index;
            if (!record(event.item) || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
                this.invalid = true;
                return;
            }
            if (native(event.item)) this.started.add(index);
            if (event.item.type === "function_call" || event.item.type === "custom_tool_call") {
                // Pi initializes the namespace on added and retains it when done
                // omits it. Never resolve contradictory snapshots by guessing.
                const namespace = event.item.namespace;
                if (namespace !== undefined) {
                    const known = this.namespaces.get(index);
                    if (typeof namespace !== "string" || (known !== undefined && known !== namespace)) this.invalid = true;
                    else this.namespaces.set(index, namespace);
                }
                const value = event.item.type === "function_call" ? event.item.arguments : event.item.input;
                if (typeof value === "string" && value) this.inputs.set(index, value);
                else if (event.type === "response.output_item.added") this.inputs.set(index, "");
            }
            if (event.type === "response.output_item.done") {
                const previous = this.done.get(index);
                if (previous && !isDeepStrictEqual(previous, event.item)) this.invalid = true;
                this.done.set(index, event.item);
            }
            return;
        }
        if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
            this.invalid = true;
            return;
        }
        if (event.type !== "response.created" && event.type !== "response.completed") return;
        const response = event.response;
        if (!record(response)) {
            this.invalid = true;
            return;
        }
        if (typeof response.id === "string") {
            if (this.responseId && this.responseId !== response.id) this.invalid = true;
            this.responseId = response.id;
        }
        if (event.type !== "response.completed") return;
        if (this.output || (response.status != null && response.status !== "completed")) this.invalid = true;
        // The terminal snapshot can carry encrypted reasoning missing from done.
        // Fall back to indexed final items only when the snapshot is omitted.
        const items = response.output ?? Array.from({ length: this.done.size }, (_, i) => this.done.get(i));
        if (!Array.isArray(items) || !items.every(record)) {
            this.invalid = true;
            return;
        }
        for (const [index, item] of this.done) {
            const final = items[index];
            if (!final || item.type !== final.type || item.id !== final.id || item.call_id !== final.call_id ||
                (native(item) && item.video_id !== final.video_id)) this.invalid = true;
        }
        // Copy only sparse items. Never mutate the adapter's event or replace
        // nonempty terminal arguments that must pass the projection check.
        this.output = items.map((item, index) => {
            const namespace = this.namespaces.get(index);
            if (namespace !== undefined) {
                if (item.type !== "function_call" && item.type !== "custom_tool_call") this.invalid = true;
                else if (item.namespace === undefined) item = { ...item, namespace };
                else if (item.namespace !== namespace) this.invalid = true;
            }
            // Pi retains the opaque handle from output_item.done. The terminal
            // snapshot can omit it or send null. Use only the validated slot and
            // ID above, never the partial added item or any other reasoning field.
            if (!this.invalid && item.type === "reasoning" && item.encrypted_content == null &&
                typeof item.id === "string" && item.id && (item.status === undefined || item.status === "completed")) {
                const done = this.done.get(index);
                if (done && (done.status === undefined || done.status === "completed") &&
                    typeof done.encrypted_content === "string" && done.encrypted_content) {
                    return { ...item, encrypted_content: done.encrypted_content };
                }
            }
            if (item.type === "function_call" && !item.arguments && this.inputs.get(index)) {
                return { ...item, arguments: this.inputs.get(index) };
            }
            if (item.type === "custom_tool_call" && item.input === undefined && this.inputs.has(index)) {
                return { ...item, input: this.inputs.get(index) };
            }
            return item;
        });
        this.inputs.clear();
        this.namespaces.clear();
    }

    finish(event: TurnEndEvent, involved: boolean): Item[] | undefined {
        if (!involved && !this.started.size && !this.output?.some(native)) return;
        if (this.invalid || !this.output || event.message.role !== "assistant" ||
            (this.responseId && this.responseId !== event.message.responseId)) throw alignmentError();
        for (const index of this.started) {
            if (!this.output[index] || !native(this.output[index])) throw alignmentError();
        }
        return this.output;
    }
}

interface OrdinaryCall {
    type: "function_call" | "custom_tool_call";
    call_id: string;
}

type ClientCall = VideoCall | OrdinaryCall;

export interface SentRequest {
    /** Pi's projection, before the video bridge added any raw items. */
    baseline: VideoPayload;
    /** A mismatched off boundary cannot serve as evidence for another request. */
    effortMode?: EffortMode;
    /** Historical anchors captured before Pi omitted their effort controls. */
    offSources?: EffortSources;
    /** The actual stateless wire input, including this run's earlier media. */
    input: Item[];
    ids: Set<string>;
    rounds: number;
}

export interface Pending extends SentRequest {
    output: Item[];
    calls: ClientCall[];
    added: string[];
    hasVideoCalls: boolean;
}

/** The agent already ran the ordinary tools. Require their real, persisted outcomes. */
export function planContinuation(
    sent: SentRequest,
    output: Item[],
    added: string[],
    event: TurnEndEvent,
): Pending | undefined {
    // A registered ID alone does not turn an ordinary tool batch into a video
    // continuation. Once we have sent native results, keep them through later
    // tool batches: Pi's transcript cannot reconstruct those results itself.
    if (!added.length && !sent.rounds && !output.some(native)) return;
    requireStateless(sent.baseline);
    const results = new Set(event.toolResults.map(result => result.toolCallId.split("|")[0]));
    if (results.size !== event.toolResults.length) throw alignmentError();
    const calls: ClientCall[] = [];
    const seen = new Set<string>();
    let hasVideoCalls = false;
    for (const item of output) {
        if (native(item)) {
            const call = parseVideoCall(item);
            if (!call || !sent.ids.has(call.video_id)) throw alignmentError();
            hasVideoCalls = true;
            calls.push(call);
        } else if (item.type === "function_call" || item.type === "custom_tool_call") {
            if (typeof item.call_id !== "string" || !results.delete(item.call_id)) throw alignmentError();
            calls.push({ type: item.type, call_id: item.call_id });
        } else continue;
        const id = calls.at(-1)!.call_id;
        if (seen.has(id)) throw alignmentError();
        seen.add(id);
    }
    if (results.size || (added.length && !calls.length)) throw alignmentError();
    if (!calls.length) return;
    return { ...sent, output, calls, added, hasVideoCalls };
}

function localTool(item: Item): boolean {
    return (item.type === "function" || item.type === "custom") && typeof item.name === "string" && !!item.name;
}

/** Pi's addition-only serializer emits these two items together, not a model-issued tool call. */
function toolLoad(call: Item, result: Item | undefined): boolean {
    if (call.type !== "tool_search_call" || result?.type !== "tool_search_output" ||
        typeof call.call_id !== "string" || !/^pi_tool_load_[a-z0-9]+$/.test(call.call_id) ||
        result.call_id !== call.call_id || call.execution !== "client" || result.execution !== "client" ||
        call.status !== "completed" || result.status !== "completed" ||
        !Array.isArray(result.tools) || !result.tools.length ||
        !result.tools.every(tool => record(tool) && localTool(tool) && tool.defer_loading === true)) return false;
    const names = result.tools.map(tool => tool.name);
    return isDeepStrictEqual(call.arguments, { query: names.join(" "), limit: names.length });
}

function splitToolLoads(items: Item[]) {
    const rest: Item[] = [];
    const loads: Item[] = [];
    for (let i = 0; i < items.length; i++) {
        if (toolLoad(items[i], items[i + 1])) {
            loads.push(items[i], items[i + 1]);
            i++;
        } else {
            rest.push(items[i]);
        }
    }
    return { rest, loads };
}

function effortUpdate(item: Item | undefined): boolean {
    if (item?.type !== "configuration_update" || !record(item.reasoning)) return false;
    const effort = item.reasoning.effort;
    return typeof effort === "string" && !!effort &&
        isDeepStrictEqual(item, { type: "configuration_update", reasoning: { effort } });
}

type EffortMode = "updates" | "off" | "unverified";

/** Pi 1.11 uses a fixed medium baseline with updates. Turning thinking off
 * switches to a single top-level effort and omits even historical updates. */
export function piEffortMode(model: Model<Api>, payload: unknown): EffortMode | undefined {
    const compat = model.compat;
    if (model.api !== "openai-responses" || !model.reasoning || !compat ||
        !("supportsMidConvoEffort" in compat) || compat.supportsMidConvoEffort !== true ||
        !record(payload) || !Array.isArray(payload.input) || !record(payload.reasoning)) return;

    if (payload.reasoning.effort === "medium" && typeof payload.reasoning.summary === "string" &&
        effortUpdate(payload.input.at(-1))) return "updates";
    if (model.provider !== "github-copilot" && model.thinkingLevelMap?.off !== null &&
        isDeepStrictEqual(payload.reasoning, { effort: model.thinkingLevelMap?.off ?? "none" }) &&
        !payload.input.some(item => item?.type === "configuration_update")) return "off";
}

/** Keep only the assistant boundaries and provider levels that Pi hides while
 * thinking is off. Neither a later context hook nor the new request's level
 * can attest to the level of an earlier answer. */
export function effortSources(messages: ContextWithSystemEvent["messages"]) {
    const sources = [];
    for (const message of messages) {
        if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
        const { api, provider, model, providerThinkingLevel, thinkingLevel } = message;
        const blocks: string[] = [];
        for (const block of message.content ?? []) {
            if (block.type === "text") blocks.push("message");
            else if (block.type === "toolCall") blocks.push("call");
            else if (block.thinkingSignature) blocks.push("reasoning");
        }
        if (blocks.length) sources.push({ api, provider, model, providerThinkingLevel, thinkingLevel, blocks });
    }
    return sources;
}

type EffortSources = ReturnType<typeof effortSources>;

function supportedEfforts(model: Model<Api>) {
    const values = new Map<string, string>();
    for (const level of getSupportedThinkingLevels(model)) {
        if (level === "off") continue;
        const value = model.thinkingLevelMap?.[level] ?? level;
        if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(value)) values.set(level, value);
    }
    return values;
}

/** Pi serializes each visible block separately, with one update before the
 * first block of a same-model assistant. Foreign reasoning is not serialized.
 * Abort on an ambiguous mapping rather than searching the raw video span. */
function restoreHistory(previous: Pending, model: Model<Api>) {
    const { baseline, input, offSources } = previous;
    if (!offSources) throw alignmentError();
    const slots = new Map<number, string>();
    let end = 0;
    const supported = supportedEfforts(model);
    const legal = new Set(supported.values());
    let cursor = 0;
    for (const source of offSources) {
        const same = source.api === model.api && source.provider === model.provider && source.model === model.id;
        const level = same ? source.providerThinkingLevel : undefined;
        if (level !== undefined && (!legal.has(level) || (source.thinkingLevel !== undefined &&
            supported.get(source.thinkingLevel) !== level))) throw alignmentError();
        let first = true;
        for (const kind of source.blocks) {
            if (kind === "reasoning" && !same) continue;
            while (cursor < baseline.input.length && !assistantItem(baseline.input[cursor])) cursor++;
            const item = baseline.input[cursor];
            if (!item || assistantItem(item) !== kind) throw alignmentError();
            if (first && level !== undefined) {
                slots.set(cursor, level);
                end = cursor + 1;
            }
            first = false;
            cursor++;
        }
    }
    if (baseline.input.slice(cursor).some(assistantItem)) throw alignmentError();
    if (!slots.size) return previous;

    // Only insert into the prefix shared by Pi and the actual wire. In
    // particular, never rebuild raw calls, references or signed audio spans.
    if (!isDeepStrictEqual(baseline.input.slice(0, end), input.slice(0, end))) throw alignmentError();
    const prefix: Item[] = [];
    for (let i = 0; i < end; i++) {
        const effort = slots.get(i);
        if (effort !== undefined) prefix.push({ type: "configuration_update", reasoning: { effort } });
        prefix.push(input[i]);
    }
    return {
        ...previous,
        baseline: { ...baseline, input: [...prefix, ...baseline.input.slice(end)] },
        input: [...prefix, ...input.slice(end)],
    };
}

function assistantItem(item: Item) {
    if (item.type === "message" && item.role === "assistant") return "message";
    if (item.type === "function_call" || item.type === "custom_tool_call") return "call";
    if (item.type === "reasoning") return "reasoning";
}

/** Sampling fields are applied last by the adapter, before onPayload. An
 * override of the timeline or its baseline is not native effort evidence. */
function nativeLevel(model: Model<Api>, options: StreamOptions) {
    const simple = "reasoning" in options ? options.reasoning : undefined;
    const direct = "reasoningEffort" in options ? options.reasoningEffort : undefined;
    if (simple !== undefined && direct !== undefined) return;
    const level = simple !== undefined ? simple : direct !== undefined ? direct : "off";
    const supported = getSupportedThinkingLevels(model).find(value => value === level);
    if (!supported) return;
    for (const params of [model.samplingParams, model.samplingParamsByThinkingLevel?.[supported], options.samplingParams]) {
        if (params && ("input" in params || "reasoning" in params)) return;
    }
    return supported;
}

/** Capture the adapter's side of the hook boundary. A hook may change the
 * payload in place, including on the request that first attaches a video.
 * Never let such a change seed a later, apparently matching timeline. */
export function capturePiEffort(
    previous: Pending | undefined, model: Model<Api>, options: StreamOptions,
    payload: unknown, sources: EffortSources | undefined,
) {
    const before = piEffortMode(model, payload);
    const restoring = previous?.effortMode === "off" && before !== "off";
    const level = restoring || before === "off" ? nativeLevel(model, options) : undefined;
    const effort = restoring && level ? supportedEfforts(model).get(level) : undefined;
    const matchesModel = record(payload) && payload.model === model.id;
    const offSources = before === "off" && level === "off" && matchesModel ? sources : undefined;

    // Only snapshot the rare reverse transition. Never use this comparison
    // copy as wire input: raw video and audio anchors must retain identity.
    const baseline = { effort: "medium", summary: "auto" };
    const native = restoring && before === "updates" && effort && matchesModel && Array.isArray(payload.input) &&
        isDeepStrictEqual(payload.reasoning, baseline) &&
        isDeepStrictEqual(payload.input.at(-1), { type: "configuration_update", reasoning: { effort } })
        ? structuredClone(payload.input) : undefined;

    return (finalized: VideoPayload): {
        pending?: Pending; effortMode?: EffortMode; offSources?: EffortSources;
    } => {
        const after = piEffortMode(model, finalized);
        if (previous?.effortMode === "unverified") throw alignmentError();
        if (restoring) {
            if (!native || after !== "updates" || finalized.model !== model.id ||
                !isDeepStrictEqual(finalized.reasoning, baseline) || !isDeepStrictEqual(finalized.input, native)) {
                throw alignmentError();
            }
            // align() still verifies the complete prefix, visible output and results.
            return { pending: restoreHistory(previous, model), effortMode: after };
        }
        if ((before === "off" || after === "off") && (before !== after || finalized.model !== model.id)) {
            if (previous) throw alignmentError();
            return { effortMode: "unverified" };
        }
        return { pending: previous, effortMode: before === after ? before : undefined, offSources };
    };
}

function validateTail(tail: Item[], calls: ClientCall[]): void {
    const ids = new Set(calls.map(call => call.call_id));
    for (let i = 0; i < tail.length; i++) {
        const item = tail[i];
        if (item.type === "tool_search_call") {
            const id = item.call_id;
            if (typeof id !== "string" || ids.has(id) || !toolLoad(item, tail[i + 1])) throw alignmentError();
            ids.add(id);
            i++;
        } else if (item.type === "additional_tools" && item.role === "developer" &&
            Array.isArray(item.tools) && item.tools.length && item.tools.every(t => record(t) && localTool(t))) {
            continue;
        } else if (i === tail.length - 1 && effortUpdate(item)) {
            continue;
        } else if ((item.type !== undefined && item.type !== "message") ||
            (item.role !== "user" && item.role !== "system" && item.role !== "developer")) {
            throw alignmentError();
        }
    }
}

/**
 * Locate only Pi's projection of the last response. Pi omits hosted items,
 * reconstructs message annotations and serializes tool results itself. Replacing
 * this one span (not the entire new request) preserves queued user/system items.
 */
function align(previous: Pending, payload: VideoPayload, effortMode?: EffortMode) {
    const { baseline, output } = previous;
    const { input } = payload;
    // Pi owns the live local loadout. Never union it with the old declarations:
    // tool_search may add tools and a loadout change may also revoke them.
    const hosted = (tools: Item[]) => tools.filter(tool => !localTool(tool));
    if (baseline.model !== payload.model || !isDeepStrictEqual(hosted(baseline.tools), hosted(payload.tools))) {
        throw alignmentError();
    }

    let history = baseline.input;
    let wire = previous.input;
    if (previous.effortMode === "updates" && effortMode === "off") {
        // Mirror only this serializer transition. Keep the ordinary prefix
        // comparison below intact and do not replay stale effort on the wire.
        history = history.filter(item => !effortUpdate(item));
        wire = wire.filter(item => !effortUpdate(item));
    }
    if (history.some(item => item.type === "tool_search_call") && !input.some(item => item.type === "tool_search_call")) {
        // On removal/redefinition Pi folds all earlier synthetic loads into the
        // current top-level tools. Remove exactly the same pairs from the wire.
        const folded = splitToolLoads(history);
        const replay = splitToolLoads(wire);
        if (!isDeepStrictEqual(folded.loads, replay.loads)) throw alignmentError();
        history = folded.rest;
        wire = replay.rest;
    }

    const projected = output.filter(item => item.type === "reasoning" || item.type === "message" ||
        item.type === "function_call" || item.type === "custom_tool_call");
    let cursor = history.length;
    // Pi writes an effort update before each *serialized* assistant and one
    // at the request end. An invisible video-only reply leaves no historical
    // update in Pi. Keep its actual effort on the wire before the raw output;
    // the new terminal update belongs after the results and any queued text.
    const hadEffort = effortUpdate(history.at(-1));
    const invisible = hadEffort && projected.every(item => item.type === "reasoning") &&
        input[cursor]?.type !== "reasoning";
    if (invisible) cursor--;
    if (!isDeepStrictEqual(history.slice(0, cursor), input.slice(0, cursor))) throw alignmentError();
    for (const original of invisible ? [] : projected) {
        const item = input[cursor];
        // Pi may omit a reasoning-only assistant via context_edit. The original
        // encrypted item is still required and remains in previous.output.
        if (original.type === "reasoning" && item?.type !== "reasoning") continue;
        if (!item || !matchesProjection(original, item)) throw alignmentError();
        cursor++;
    }
    const ordinary = new Map<string, Item>();
    while (cursor < input.length) {
        const result = input[cursor];
        if (result.type !== "function_call_output" && result.type !== "custom_tool_call_output") break;
        if (typeof result.call_id !== "string" || ordinary.has(result.call_id)) throw alignmentError();
        ordinary.set(result.call_id, result);
        cursor++;
    }
    for (const call of previous.calls) {
        if (call.type !== "function_call" && call.type !== "custom_tool_call") continue;
        if (ordinary.get(call.call_id)?.type !== `${call.type}_output`) throw alignmentError();
    }
    if (ordinary.size !== previous.calls.filter(call => !("video_id" in call)).length) throw alignmentError();
    const tail = input.slice(cursor);
    if (hadEffort && !effortUpdate(tail.at(-1))) throw alignmentError();
    validateTail(tail, previous.calls);
    return { wire, ordinary, tail };
}

// A reference is media, not synthesized instructions. An attachment may follow
// a tool result with no subsequent user text: a reference-only user item is legal.
function appendReferences(input: Item[], ids: readonly string[]): Item[] {
    if (!ids.length) return input;
    const refs = ids.map(videoReference);
    const last = input.at(-1);
    if (last?.role === "user" && Array.isArray(last.content)) {
        return [...input.slice(0, -1), { ...last, content: [...last.content, ...refs] }];
    }
    return [...input, { role: "user", content: refs }];
}

const MAX_VIDEO_ROUNDS = 32;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

function checkBudget(input: Item[]): void {
    let bytes = 0;
    for (const item of input) {
        if (item.type !== "video_read_call_output" || !record(item.output)) continue;
        const { frames, audio } = item.output;
        if (Array.isArray(frames)) for (const frame of frames) {
            if (record(frame) && typeof frame.image_url === "string") bytes += frame.image_url.length;
        }
        if (record(audio) && typeof audio.audio_url === "string") bytes += audio.audio_url.length;
    }
    if (bytes > MAX_MEDIA_BYTES) throw new Error("Video continuation exceeded the media budget.");
}

function requireStateless(payload: VideoPayload): void {
    if (payload.previous_response_id != null || payload.conversation != null || payload.store === true ||
        payload.background === true || payload.stream === false || (payload.include != null && !Array.isArray(payload.include))) {
        throw alignmentError();
    }
}

export async function prepareVideoRequest(
    payload: VideoPayload,
    previous: Pending | undefined,
    sources: AuthorizedVideos,
    reader: MediaReader,
    signal: AbortSignal,
    effortMode?: EffortMode,
    imagesBlocked?: () => boolean,
): Promise<{ sent: SentRequest; payload: VideoPayload }> {
    signal.throwIfAborted();
    if (!previous && !sources.size) {
        // No media to splice. Leave even the transport and include options to Pi.
        // If this reply attaches a file, planContinuation checks the baseline then.
        return { sent: { baseline: payload, effortMode, input: payload.input, ids: new Set(), rounds: 0 }, payload };
    }
    requireStateless(payload);
    // Pi filters its own projection before onPayload. Never splice an older
    // image back in, or remove one side of an already completed call pair.
    if (previous && imagesBlocked && (previous.input.some(carriesImage) ||
        previous.output.some(carriesImage) || payload.input.some(carriesImage))) {
        requireImagesAllowed(imagesBlocked);
    }
    let input: Item[];
    let rounds = 0;
    if (!previous) {
        // The terminal effort belongs to the next reply, after all user media.
        const last = payload.input.at(-1);
        const ids = [...sources.keys()];
        input = last && effortUpdate(last)
            ? [...appendReferences(payload.input.slice(0, -1), ids), last]
            : appendReferences(payload.input, ids);
    } else {
        rounds = previous.rounds + Number(previous.hasVideoCalls);
        if (rounds > MAX_VIDEO_ROUNDS) throw new Error("Video continuation limit reached.");
        for (const id of [...previous.ids, ...previous.added]) if (!sources.has(id)) throw alignmentError();
        const { wire, ordinary, tail } = align(previous, payload, effortMode);
        // Only this validated span may use the raw provider's message shape.
        // Bind before awaiting any media read; do not tag Pi's baseline or stream items.
        let output = previous.output;
        if (ordinary.size && output.some(item => item.type === "message")) {
            const first = output.findIndex(item => native(item) || item.type === "function_call" ||
                item.type === "custom_tool_call");
            output = bindReplaySpan(output, first, previous.calls.length);
        }
        input = [...wire, ...output];
        for (const call of previous.calls) {
            if ("video_id" in call) {
                input.push({ ...await executeVideoCall(call, sources, reader, signal, imagesBlocked) });
                signal.throwIfAborted();
                checkBudget(input);
            } else {
                input.push(ordinary.get(call.call_id)!);
            }
        }
        input = [...appendReferences(input, previous.added), ...tail];
    }
    const include = new Set(Array.isArray(payload.include) ? payload.include : []);
    include.add("reasoning.encrypted_content");
    return {
        sent: { baseline: payload, effortMode, input, ids: new Set(sources.keys()), rounds },
        payload: { ...payload, store: false, include: [...include], input },
    };
}
