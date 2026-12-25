import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MediaReader } from "../../shared/media/types.ts";
import type { HostedToolsModel } from "../config.ts";
import type { VideoTools } from "../video-tools.ts";
import { videoMetadata } from "./executor.ts";

export interface VideoDependencies {
    media: MediaReader;
    enabled: (model: HostedToolsModel | undefined) => boolean;
    videoTools: Pick<VideoTools, "canAttach" | "modelForCall">;
}

export function sameModel(a: HostedToolsModel, b: HostedToolsModel): boolean {
    return a.api === b.api && a.provider === b.provider && a.id === b.id;
}

interface Attachment {
    id: string;
    path: string;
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
            const path = localFile(input.path, ctx.cwd);
            try {
                videoMetadata(await media.probe(path, stop));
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

interface Source {
    path: string;
    anchor: string;
    model: HostedToolsModel;
}

// An outer script can catch an inner failure. Pi records each nested call's
// final status after tool_result hooks, even when only the outer result persists.
function confirmedAttachment(result: TurnEndEvent["toolResults"][number], callId: string): boolean {
    if (callId === result.toolCallId) return !result.isError;
    if (result.isError !== false) return false;
    const calls = result.nestedCalls?.calls;
    let id = callId;
    while (id !== result.toolCallId) {
        const record = calls?.find(call => call.id === id);
        if (record?.status !== "ok" || (id === callId && record.name !== "attach_video")) return false;
        id = id.slice(0, id.lastIndexOf("/"));
    }
    return true;
}

/** In-memory only. A failed/intercepted batch cannot grant a native read. */
export class VideoRegistry {
    private readonly files = new Map<string, Source>();

    commit(batch: AttachmentBatch, event: TurnEndEvent): string[] {
        const added: string[] = [];
        for (const { id, path, callId } of batch.staged) {
            // A codemode call is persisted under its outer tool's result. Only
            // Pi-generated numeric path segments may identify a nested call.
            const index = event.toolResults.findIndex(({ toolCallId }) => callId === toolCallId ||
                (callId.startsWith(`${toolCallId}/`) && /^(?:\/\d+)+$/.test(callId.slice(toolCallId.length))));
            if (index < 0) continue;
            const result = event.toolResults[index];
            if (!confirmedAttachment(result, callId)) continue;
            const anchor = event.toolResultEntryIds[index] ?? event.messageEntryId;
            this.files.set(id, { path, anchor, model: batch.model });
            added.push(id);
        }
        return added;
    }

    active(ctx: ExtensionContext, model: HostedToolsModel): ReadonlyMap<string, Source> {
        if (this.files.size) {
            // Virtual selections can change physical routes without a model_select event.
            const branch = new Set(ctx.sessionManager.getBranch().map(entry => entry.id));
            for (const [id, source] of this.files) {
                if (!branch.has(source.anchor) || !sameModel(source.model, model)) this.files.delete(id);
            }
        }
        return this.files;
    }

    clear(): void {
        this.files.clear();
    }
}
