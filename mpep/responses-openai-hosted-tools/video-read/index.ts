import { isDeepStrictEqual } from "node:util";
import { isContextOverflow, isRetryableAssistantError, type Model, type StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostedToolsModel } from "../config.ts";
import type { HostedVideoBridge } from "../request-routing.ts";
import type { VideoCallReader } from "./executor.ts";
import {
    registerAttachment,
    sameModel,
    VideoRegistry,
    type AttachmentBatch,
    type VideoDependencies,
} from "./registry.ts";
import {
    alignmentError,
    capturePiEffort,
    clientPayload,
    effortSources,
    guardVideoPayload,
    planContinuation,
    prepareVideoRequest,
    VideoStream,
    type Pending,
    type SentRequest,
    type VideoPayload,
} from "./replay.ts";

const marker = "mpep.video-continuation";

// Probing and track reads are separate awaits. An edit during one of them
// must take effect before the next decoder starts, not just at the next turn.
function checkedReader(media: VideoCallReader, check: () => void): VideoCallReader {
    const guarded: VideoCallReader = {
        probe(...args) {
            check();
            return media.probe(...args);
        },
        readFrames(...args) {
            check();
            return media.readFrames(...args);
        },
        readAudio(...args) {
            check();
            return media.readAudio(...args);
        },
    };
    const readTracks = media.readTracks?.bind(media);
    if (readTracks) {
        // The combined reader owns the awaits between stages. Revalidate the
        // grant at its selection and frame checkpoints as well as on return.
        guarded.readTracks = async (path, select, signal) => {
            check();
            const result = await readTracks(path, source => {
                check();
                const tracks = select(source);
                return {
                    ...tracks,
                    validateFrames(frames) {
                        check();
                        tracks.validateFrames?.(frames);
                    },
                };
            }, signal);
            check();
            return result;
        };
    }
    return guarded;
}

interface Request extends AttachmentBatch {
    token: symbol;
    sent: SentRequest;
    payload: VideoPayload;
    stream: VideoStream;
}

// A failed response is never replayed. Keep only the already assembled request
// until Pi either omits this exact failure for retry or settles the operation.
interface Retry extends Pick<Request, "model" | "sent" | "payload"> {
    failedId: string;
    owner: AbortSignal;
    leaf?: string;
}

interface Run {
    ctx: ExtensionContext;
    sessionId: string;
    controller: AbortController;
    owner?: AbortSignal;
    detach: () => void;
    request?: Request;
    pending?: Pending;
    effortSources?: SentRequest["offSources"];
    route?: HostedToolsModel;
    waitingForRoute: boolean;
}

/**
 * Per-extension state, never shared between sessions or child agents. Pi owns
 * transport, tool permissions, message persistence and all ordinary tool calls.
 * Only a real agent request may spend a staged video continuation.
 */
export function createVideoReadBridge(
    pi: ExtensionAPI,
    dependencies: VideoDependencies,
    hasVideoModels: () => boolean = () => true,
): HostedVideoBridge {
    const { media, enabled } = dependencies;
    const registry = new VideoRegistry();
    const imagesBlocked = () => pi.getSettings().images?.blockImages === true;
    let run: Run | undefined;
    let retry: Retry | undefined;
    let session: { id: string; matches: (next: ExtensionContext) => boolean } | undefined;

    function endRun(): void {
        const previous = run;
        run = undefined;
        if (!previous) return;
        previous.detach();
        previous.request = undefined;
        previous.pending = undefined;
        previous.controller.abort();
    }

    function reset(): void {
        retry = undefined;
        endRun();
        registry.clear();
    }

    function discardRetry(): void {
        if (!retry) return;
        retry = undefined;
        registry.clear();
    }

    function owns(current: Run, ctx: ExtensionContext): boolean {
        return run === current && session?.matches(ctx) === true &&
            !current.controller.signal.aborted && !current.owner?.aborted;
    }

    function bindSession(ctx: ExtensionContext): void {
        // The registry identifies the runner, not the shared model runtime.
        // A new log can reuse the same manager, session ID and file.
        if (session?.matches(ctx)) {
            if (run) run.ctx = ctx;
            return;
        }
        reset();
        const { sessionManager: manager, modelRegistry } = ctx;
        const id = manager.getSessionId();
        const file = manager.getSessionFile();
        const header = manager.getHeader();
        session = header ? {
            id,
            matches: next => next.modelRegistry === modelRegistry && next.sessionManager === manager &&
                manager.getHeader() === header && manager.getSessionId() === id && manager.getSessionFile() === file,
        } : undefined;
    }

    function startRun(ctx: ExtensionContext): void {
        endRun();
        bindSession(ctx);
        if (!session) return;
        const owner = ctx.signal;
        if (owner?.aborted) return reset();
        const cancel = () => reset();
        run = {
            ctx, sessionId: session.id, owner,
            controller: new AbortController(),
            waitingForRoute: false,
            detach: () => owner?.removeEventListener("abort", cancel),
        };
        owner?.addEventListener("abort", cancel, { once: true });
    }

    // The tool is registered exactly once. video-tools owns physical visibility
    // and the tool_call guard, including parent IDs for nested calls.
    registerAttachment(pi, dependencies, ctx => run && owns(run, ctx) ? run.request : undefined);

    pi.on("session_start", (_event, ctx) => bindSession(ctx));
    function closeSession(): void {
        reset();
        session = undefined;
    }
    pi.on("session_shutdown", closeSession);
    pi.on("session_tree", reset);
    pi.on("model_select", (_event, ctx) => {
        const active = run && owns(run, ctx);
        const wasPending = retry || run?.pending || run?.request?.sent.ids.size || run?.request?.staged.length;
        reset();
        if (wasPending) return ctx.abort();
        // Model changes inside an ordinary tool do not emit a new agent_start.
        // Re-arm the same live loop, without keeping its previous physical route.
        if (active) startRun(ctx);
    });
    pi.on("before_agent_start", discardRetry);
    pi.on("agent_start", (_event, ctx) => startRun(ctx));
    pi.on("agent_end", (_event, ctx) => {
        // Extension agent_end has no willRetry. Record the branch tip *before*
        // AgentSession._prepareRetry appends its context_edit, not at turn_end
        // where other boundary drafts may still be waiting to be committed.
        if (retry && run?.owner === retry.owner && owns(run, ctx)) {
            retry.leaf = ctx.sessionManager.getLeafId() ?? undefined;
        } else discardRetry();
        endRun();
    });
    pi.on("message_start", ({ message }) => {
        // Queued prompts can start a low-level loop without before_agent_start.
        if (message.role === "user" || message.role === "custom") discardRetry();
    });
    pi.on("agent_before_settle", discardRetry);
    pi.on("agent_settled", event => {
        if (event.aborted || retry) reset();
        else endRun();
    });

    pi.on("session_before_compact", (event, ctx) => {
        const current = run;
        if (event.reason !== "threshold" || event.willRetry || !current?.pending || !current.route ||
            !current.owner || current.owner !== ctx.signal || !owns(current, ctx) || !enabled(current.route)) return;

        // Every pending splice needs its original prefix, including a new attachment
        // and ordinary tool results following a native round. An idle grant alone
        // creates no plan. A revoked grant must not hold up compaction either.
        const sources = registry.active(ctx.sessionManager, current.route);
        const required = [...current.pending.ids, ...current.pending.added];
        if (required.length && required.every(id => sources.has(id))) return { cancel: true };
    });
    pi.on("session_compact", (_event, ctx) => {
        // There is no safe splice across a rewritten prefix. Never send a
        // continuation stripped of its original calls after a compaction.
        if (retry || run?.pending) {
            reset();
            ctx.abort();
        } else if (session?.matches(ctx)) {
            registry.prune(ctx.sessionManager);
        }
    });

    pi.on("context_with_system", ({ messages }) => {
        if (run) {
            if (retry || run.pending) run.waitingForRoute = true;
            // The physical route and the first attachment are not known yet.
            // Only a rule set without any video model can skip this snapshot.
            run.effortSources = hasVideoModels() ? effortSources(messages) : undefined;
        }
        // Pi needs non-assistant context at its continuation boundary.
        // Remove just our empty marker from the request copy for every API,
        // including later requests after a reload or a physical route change.
        const visible = messages.filter(message => message.role !== "custom" || message.customType !== marker);
        if (visible.length !== messages.length) return { messages: visible };
    });
    pi.on("before_provider_request", (_event, ctx) => {
        // A virtual route can change to a provider that never invokes our
        // wrapper. Only an agent context arms this guard; auxiliary hooks alone
        // cannot arm it. Abort before the adapter sends an incomplete history.
        if (run?.waitingForRoute && (retry || run.pending) && owns(run, ctx)) {
            reset();
            ctx.abort();
            throw alignmentError();
        }
    });

    pi.on("turn_end", (event, ctx) => {
        const current = run;
        const request = current?.request;
        if (!current || !request || !owns(current, ctx)) return;
        current.request = undefined;
        const message = event.message;
        if (message.role === "assistant" && event.outcome === "error" && current.owner &&
            request.sent.ids.size && !event.toolResults.length && !request.staged.length &&
            sameModel(request.model, { api: message.api, provider: message.provider, id: message.model }) &&
            !isContextOverflow(message) && isRetryableAssistantError(message)) {
            const { model, sent, payload } = request;
            retry = { model, sent, payload, failedId: event.messageEntryId, owner: current.owner };
            return;
        }
        if (message.role !== "assistant" || event.outcome !== "completed" ||
            (message.stopReason !== "stop" && message.stopReason !== "toolUse")) {
            reset();
            return;
        }
        try {
            const physical = { api: message.api, provider: message.provider, id: message.model };
            if (!sameModel(request.model, physical) || !enabled(physical)) throw alignmentError();
            const added = registry.commit(request, event, ctx.sessionManager);
            const output = request.stream.finish(event, !!(request.sent.ids.size || added.length));
            if (!output) return;
            const pending = planContinuation(request.sent, output, added, event);
            current.pending = pending;
            if (!pending) return;
            current.route = request.model;
            // Pi naturally advances ordinary tool batches unless the tools
            // terminated the run. Do not override that decision or run them again.
            if (event.toolResults.length) return;
            if (!pending.hasVideoCalls) throw alignmentError();
            if (event.context.canContinue) return { continue: true };
            return {
                entries: [
                    ...event.entries,
                    { type: "custom_message", customType: marker, content: [], display: false },
                ],
                continue: true,
            };
        } catch {
            reset();
            ctx.abort();
            throw alignmentError();
        }
    });

    function wrapOptions<T extends StreamOptions>(model: Model<string>, options: T): T {
        const current = run;
        const onPayload = options.onPayload;
        if (!current || !onPayload || options.disableContinuation || model.api !== "openai-responses" ||
            !enabled(model) || !owns(current, current.ctx) ||
            (options.sessionId !== undefined && options.sessionId !== current.sessionId) ||
            (current.owner && options.signal !== current.owner)) return options;

        const onEvent = options.onProviderStreamEvent;
        const signal = options.signal
            ? AbortSignal.any([options.signal, current.controller.signal])
            : current.controller.signal;
        // A retained options object must not retain a completed request's media.
        const token = Symbol();
        return {
            ...options,
            onPayload: async (payload, requested) => {
                signal.throwIfAborted();
                current.waitingForRoute = false;
                // A hook can edit the payload in place. Its edits alone cannot
                // establish that Pi switched the effort protocol.
                const previous = current.pending;
                const confirmEffort = capturePiEffort(previous, requested, options, payload, current.effortSources);
                current.effortSources = undefined;
                const replacement = await onPayload(payload, requested);
                const finalized = replacement === undefined ? payload : replacement;
                signal.throwIfAborted();
                try {
                    if (!owns(current, current.ctx) || !sameModel(model, requested) || !enabled(requested) ||
                        (current.route && !sameModel(current.route, requested))) throw alignmentError();
                    const session = current.ctx.sessionManager;
                    const sources = registry.active(session, model);
                    if (!clientPayload(finalized)) {
                        if (retry || current.pending || sources.size) throw alignmentError();
                        return finalized;
                    }
                    // The registry only removes grants during a request. Pi appends
                    // edits and compactions, so unchanged leaves need no new projection.
                    const ids = [...sources.keys()];
                    let leaf = session.getLeafId();
                    const check = () => {
                        if (!owns(current, current.ctx) || !enabled(requested)) throw alignmentError();
                        if (leaf !== session.getLeafId()) {
                            registry.prune(session);
                            leaf = session.getLeafId();
                        }
                        if (ids.some(id => !sources.has(id))) throw alignmentError();
                    };
                    let prepared: Pick<Request, "sent" | "payload">;
                    if (retry) {
                        // A new abort signal or a 503 alone proves nothing. Require
                        // Pi's branch-local omission AND the entire pre-video request
                        // to match. In particular, never redo reads or ordinary tools.
                        const { failedId } = retry;
                        const edit = current.ctx.sessionManager.getBranch().findLast(entry =>
                            entry.type === "context_edit" && entry.targetId === failedId);
                        if (!current.owner || current.owner === retry.owner || retry.owner.aborted || !retry.leaf ||
                            edit?.type !== "context_edit" || edit.parentId !== retry.leaf || edit.replacement !== null ||
                            !sameModel(retry.model, requested) || !isDeepStrictEqual(retry.sent.baseline, finalized) ||
                            !isDeepStrictEqual(retry.sent.ids, new Set(sources.keys()))) throw alignmentError();
                        prepared = retry;
                        retry = undefined;
                    } else {
                        if (current.pending !== previous) throw alignmentError();
                        const { pending, effortMode, offSources } = confirmEffort(finalized);
                        const reader = pending?.hasVideoCalls ? checkedReader(media, check) : media;
                        prepared = await prepareVideoRequest(
                            finalized, pending, sources, reader, signal, effortMode, imagesBlocked,
                        );
                        if (effortMode === "off") prepared.sent.offSources = offSources;
                    }
                    signal.throwIfAborted();
                    check();
                    // Both newly decoded media and a previously assembled retry must
                    // still be allowed after all asynchronous work has finished.
                    const outgoing = guardVideoPayload(prepared.payload, imagesBlocked, ids.length ? check : undefined);
                    current.request = {
                        token, model: { api: model.api, provider: model.provider, id: model.id },
                        signal, staged: [], sent: prepared.sent, payload: prepared.payload, stream: new VideoStream(),
                    };
                    current.pending = undefined;
                    return outgoing;
                } catch (error) {
                    if (run === current) reset();
                    throw error;
                }
            },
            onProviderStreamEvent: async (data, physical) => {
                const request = current.request;
                if (request?.token === token && owns(current, current.ctx) && sameModel(model, physical)) {
                    request.stream.observe(data);
                }
                await onEvent?.(data, physical);
            },
        } as T;
    }

    return { wrapOptions, dispose: closeSession };
}
