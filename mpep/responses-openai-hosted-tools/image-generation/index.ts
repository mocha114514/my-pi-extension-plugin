import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionContext, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";
import { ImageStream, imageEvent } from "./stream.ts";
import { createImageStore } from "./storage.ts";

interface ImageContext {
    sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getSessionFile">;
    signal?: AbortSignal;
}

interface Session {
    id: string;
    file: string | undefined;
    runs: Map<AbortSignal | undefined, Map<string, ImageStream>>;
}

interface ImageLinks extends TextContent {
    mpepImageGeneration: { version: 1 };
}

interface ImageResult {
    message?: AssistantMessage;
    /** Native absolute paths of closed, successful writes. Never reconstructed from display text. */
    savedPaths?: readonly string[];
    /** The caller can localize one notification without logging provider data or filesystem errors. */
    failed: number;
}

// Only the directory token survives agent_end. In-memory sessions with the same
// custom ID but different Pi session managers must never share a directory.
const temporarySessions = new WeakMap<ImageContext["sessionManager"], { id: string; token: string }>();

function ephemeralToken(manager: ImageContext["sessionManager"], id: string): string {
    const previous = temporarySessions.get(manager);
    if (previous?.id === id) return previous.token;
    const token = randomUUID();
    temporarySessions.set(manager, { id, token });
    return token;
}

function modelKey({ provider, model }: ProviderStreamEvent | AssistantMessage): string {
    return JSON.stringify([provider, model]);
}

function isImageLinks(block: AssistantMessage["content"][number]): boolean {
    return block.type === "text" && block.textSignature === undefined &&
        (block as Partial<ImageLinks>).mpepImageGeneration?.version === 1;
}

/** Run unconditionally in context_with_system, even after disabling the model flag or resuming. */
export function restoreImageGeneration(message: AssistantMessage): AssistantMessage {
    if (!message.content.some(isImageLinks)) return message;
    return { ...message, content: message.content.filter(block => !isImageLinks(block)) };
}

/** One instance per extension runtime. The caller gates observation by the physical model's flag. */
export class ImageGenerationCollector {
    private sessions = new WeakMap<ImageContext["sessionManager"], Session>();

    observe(event: ProviderStreamEvent, ctx: ImageContext): void {
        if (event.api !== "openai-responses") return;
        const raw = imageEvent(event.data);
        if (!raw) return;

        const { sessionManager: manager, signal } = ctx;
        if (signal?.aborted) return;
        const id = manager.getSessionId();
        const file = manager.getSessionFile();
        let session = this.sessions.get(manager);
        if (!session || session.id !== id || session.file !== file) {
            session = { id, file, runs: new Map() };
            this.sessions.set(manager, session);
        }
        let run = session.runs.get(signal);
        if (!run) session.runs.set(signal, run = new Map());
        const key = modelKey(event);
        let stream = run.get(key);
        if (!stream) run.set(key, stream = new ImageStream());
        stream.observe(raw);
    }

    /** Call at assistant message_end, after citation repair. Pi now knows the final stop reason. */
    async apply(message: AssistantMessage, ctx: ImageContext): Promise<ImageResult> {
        if (message.api !== "openai-responses" || !message.responseId) return { failed: 0 };
        const { sessionManager: manager, signal } = ctx;
        const session = this.sessions.get(manager);
        if (!session) return { failed: 0 };
        const current = () => this.sessions.get(manager) === session && !signal?.aborted &&
            session.id === manager.getSessionId() && session.file === manager.getSessionFile();
        if (!current()) {
            if (signal?.aborted) session.runs.delete(signal);
            else this.sessions.delete(manager);
            return { failed: 0 };
        }
        const stream = session.runs.get(signal)?.get(modelKey(message));
        if (!stream) return { failed: 0 };

        const images = stream.take(message.responseId);
        if (!images.length || message.content.some(isImageLinks) ||
            (message.stopReason !== "stop" && message.stopReason !== "toolUse")) return { failed: 0 };

        const store = createImageStore(
            session.id,
            session.file,
            session.file ? undefined : ephemeralToken(manager, session.id),
        );
        const savedPaths: string[] = [];
        let failed = 0;
        for (const { result } of images) {
            if (!current()) return { failed: 0 };
            try {
                // Decode and write one image at a time, outside the provider stream.
                const path = result && await store(result, current);
                if (!path) {
                    failed++;
                    continue;
                }
                savedPaths.push(path);
            } catch {
                // Keep both the provider text and any other successful images.
                failed++;
            }
        }
        if (!current()) return { failed: 0 };
        if (!savedPaths.length) return { failed };

        // The UI gets file URLs; only the internal receipt gets literal native paths.
        const links = savedPaths.map(path => `[${basename(path)}](<${pathToFileURL(path).href}>)`);

        // Pi does not emit a text block for an image-only answer. Never borrow a
        // signed text block or a citation's sourceText to display local metadata.
        const block: ImageLinks = {
            type: "text",
            text: links.join("\n\n"),
            mpepImageGeneration: { version: 1 },
        };
        return { message: { ...message, content: [...message.content, block] }, savedPaths, failed };
    }

    /** Invalidate in-flight publications and drop pending bytes. Never remove saved images. */
    clear(): void {
        this.sessions = new WeakMap();
    }
}
