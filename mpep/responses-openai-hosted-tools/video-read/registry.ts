import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, ProjectedSessionEntry, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MediaFileVersion, MediaReader, TrackReader } from "../../shared/media/types.ts";
import type { HostedToolsModel } from "../config.ts";
import type { VideoTools } from "../video-tools.ts";
import { videoMetadata } from "./executor.ts";

export interface VideoDependencies {
    media: MediaReader & Partial<TrackReader>;
    enabled: (model: HostedToolsModel | undefined) => boolean;
    videoTools: Pick<VideoTools, "canAttach" | "modelForCall">;
}

export function sameModel(a: HostedToolsModel, b: HostedToolsModel): boolean {
    return a.api === b.api && a.provider === b.provider && a.id === b.id;
}

interface Attachment {
    id: string;
    // A bound attachment has no second, unverified path to fall back to.
    path: string | MediaFileVersion;
    callId: string;
}

export interface AttachmentBatch {
    model: HostedToolsModel;
    signal: AbortSignal;
    staged: Attachment[];
}

// Only the ordinary Pi tool accepts a path. The shared probe checks that its
// resolved target is one local, regular, decodable file (not a directory or URL).
function localFile(path: string, cwd: string): string {
    if (typeof path !== "string" || !path.trim() || /[\x00-\x1f]/.test(path) ||
        /^[\\/]{2}/.test(path.trimStart()) ||
        (/^[a-z][a-z\d+.\-]*:/i.test(path.trimStart()) && !/^[a-z]:[\\/]/i.test(path))) {
        throw new Error("Expected one local video file.");
    }
    return resolve(cwd, path);
}

async function probeAttachment(
    media: VideoDependencies["media"], path: string, signal: AbortSignal,
): Promise<Attachment["path"]> {
    // Only the old injected-reader contract lacks this capability. The default
    // factory always declares it; a broken implementation must fail closed.
    if (!("fileVersions" in media)) {
        videoMetadata(await media.probe(path, signal));
        return path;
    }
    if (media.fileVersions !== true || typeof media.readTracks !== "function") {
        throw new Error("Versioned reads unavailable.");
    }
    // Capture the identity from this exact probe, not a second resolution.
    let version: MediaFileVersion | undefined;
    videoMetadata(await media.probe(path, signal, verified => { version = verified; }));
    if (!version?.file || !version.revision || version.path !== path || version.expired) {
        throw new Error("Missing video file identity.");
    }
    return version;
}

export function registerAttachment(
    pi: ExtensionAPI,
    { media, enabled, videoTools }: VideoDependencies,
    current: (ctx: ExtensionContext) => AttachmentBatch | undefined,
): void {
    pi.registerTool({
        name: "attach_video",
        label: "Attach Video",
        description: "Attach one local video for native video understanding. Returns its video_id, not frames or audio.",
        parameters: Type.Object({
            path: Type.String({ minLength: 1, description: "Path to one local video file." }),
        }, { additionalProperties: false }),
        async execute(toolCallId, input, signal, _update, ctx) {
            const batch = current(ctx);
            const model = videoTools.modelForCall(toolCallId);
            if (!batch || !model || model.api !== "openai-responses" || !sameModel(batch.model, model) ||
                !enabled(model) || !videoTools.canAttach()) throw new Error("Video attachment unavailable.");

            const stop = signal ? AbortSignal.any([batch.signal, signal]) : batch.signal;
            stop.throwIfAborted();
            const requested = localFile(input.path, ctx.cwd);
            let path: Attachment["path"];
            try {
                path = await probeAttachment(media, requested, stop);
            } catch {
                stop.throwIfAborted();
                throw new Error("Cannot open this local video.");
            }
            stop.throwIfAborted();
            if (current(ctx) !== batch || !enabled(model) || !videoTools.canAttach()) {
                throw new Error("Video attachment expired.");
            }
            const id = `vid_${randomUUID()}`;
            batch.staged.push({ id, path, callId: toolCallId });
            return { content: [{ type: "text", text: JSON.stringify({ video_id: id }) }], details: {} };
        },
    });
}

type Manager = ExtensionContext["sessionManager"];
type Result = TurnEndEvent["toolResults"][number];

interface Source {
    path: Attachment["path"];
    issuer: string;
    anchor: string;
    callId: string;
    model: HostedToolsModel;
}

// An outer script can catch an inner failure. Pi records each nested call's
// final status after tool_result hooks, even when only the outer result persists.
function confirmedAttachment(result: Result, callId: string): boolean {
    if (result.isError !== false) return false;
    if (callId === result.toolCallId) return result.toolName === "attach_video";
    if (!callId.startsWith(result.toolCallId + "/") || !/^(?:\/\d+)+$/.test(callId.slice(result.toolCallId.length))) {
        return false;
    }
    const calls = result.nestedCalls?.calls;
    let id = callId;
    while (id !== result.toolCallId) {
        const record = calls?.find(call => call.id === id);
        if (record?.status !== "ok" || (id === callId && record.name !== "attach_video")) return false;
        id = id.slice(0, id.lastIndexOf("/"));
    }
    return true;
}

// Check the original pair before request-only tool hiding. An omitted entry can
// still have a sourceEntry, and a replacement inherits even the nested metadata.
function retained(source: Source, entries: ReadonlyMap<string, ProjectedSessionEntry>): boolean {
    const receipt = entries.get(source.anchor);
    const result = receipt?.messages[0];
    if (receipt?.sourceEntry.type !== "message" || receipt.sourceEntry.message.role !== "toolResult" ||
        result?.role !== "toolResult" || !confirmedAttachment(result, source.callId) ||
        !isDeepStrictEqual(result.content, receipt.sourceEntry.message.content)) return false;

    const issuer = entries.get(source.issuer);
    const assistant = issuer?.messages[0];
    if (issuer?.sourceEntry.type !== "message" || issuer.sourceEntry.message.role !== "assistant" ||
        assistant?.role !== "assistant") return false;
    const original = issuer.sourceEntry.message.content.find(block =>
        block.type === "toolCall" && block.id === result.toolCallId && block.name === result.toolName);
    return !!original && assistant.content.some(block => block.type === "toolCall" && isDeepStrictEqual(block, original));
}

/** In-memory only. A failed/intercepted batch cannot grant a native read. */
export class VideoRegistry {
    private readonly files = new Map<string, Source>();

    commit(batch: AttachmentBatch, event: TurnEndEvent, manager: Manager): string[] {
        if (!batch.staged.length) return [];
        // Pi 1.11 appends the actual result object and can omit unresolved IDs
        // from toolResultEntryIds. Neither position nor the assistant is a receipt.
        const anchors = new Map<Result, string>();
        for (const id of event.toolResultEntryIds) {
            const entry = manager.getEntry(id);
            if (entry?.type === "message" && entry.message.role === "toolResult") anchors.set(entry.message, id);
        }
        const added: string[] = [];
        for (const { id, path, callId } of batch.staged) {
            const result = event.toolResults.find(item => confirmedAttachment(item, callId));
            const anchor = result && anchors.get(result);
            if (!anchor) continue;
            this.files.set(id, { path, issuer: event.messageEntryId, anchor, callId, model: batch.model });
            added.push(id);
        }
        return added;
    }

    prune(manager: Manager): void {
        if (!this.files.size) return;
        const anchors = new Set<string>();
        for (const source of this.files.values()) {
            anchors.add(source.issuer);
            anchors.add(source.anchor);
        }
        const entries = new Map<string, ProjectedSessionEntry>();
        for (const entry of manager.buildSessionProjection().entries) {
            const raw = entry.sourceEntry;
            if (anchors.has(raw.id)) entries.set(raw.id, entry);
            // Edits follow their target. Pi shows only the last replacement,
            // but a previous omission already ended this in-memory grant.
            if (raw.type === "context_edit" && raw.replacement === null) entries.delete(raw.targetId);
        }
        for (const [id, source] of this.files) {
            if (!retained(source, entries)) this.files.delete(id);
        }
    }

    active(manager: Manager, model: HostedToolsModel): ReadonlyMap<string, Source> {
        // Virtual selections can change physical routes without a model_select event.
        for (const [id, source] of this.files) {
            const expired = typeof source.path !== "string" && source.path.expired;
            if (expired || !sameModel(source.model, model)) this.files.delete(id);
        }
        this.prune(manager);
        return this.files;
    }

    clear(): void {
        this.files.clear();
    }
}
