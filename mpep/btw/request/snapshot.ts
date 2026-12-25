import type { Api, AssistantMessage, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fingerprint, identify, matchesSnapshotModel, verifyCreate, type SnapshotModel } from "./evidence.ts";
import { project, publicTail, requireEvidence, type Transcript } from "./transcript.ts";

export { matchesSnapshotModel } from "./evidence.ts";

type Manager = Pick<ExtensionContext["sessionManager"],
    "getHeader" | "getSessionId" | "getSessionFile" | "getLeafId" | "getLeafEntry" | "buildSessionProjection">;

export interface SnapshotScope {
    readonly manager: Manager;
    /** The current physical route, not a virtual selection. */
    readonly model: Model<Api>;
}

export interface SentRequest {
    readonly model: Model<Api>;
    readonly context: TranscriptContext;
    /** Final create bytes as UTF-8 text, observed at the transport boundary. */
    readonly body: string;
    /** From response.created on this exact attempt, not a historical response. */
    readonly responseId: string;
}

export interface Snapshot {
    readonly model: SnapshotModel;
    readonly messages: readonly Message[];
    readonly hasPublicTail: boolean;
}

export interface SnapshotAccess {
    /** Trusted local policy. Reject unknown provenance, including credentials
     * embedded in arbitrary text. Never infer authorization from prior delivery. */
    readonly authorize: (candidate: Snapshot) => boolean;
    /** Supplied only for text actually rendered on the active main response. */
    readonly published?: { readonly message: AssistantMessage; readonly text: string };
}

export type SnapshotResult =
    | { readonly ok: true; readonly snapshot: Snapshot }
    | { readonly ok: false; readonly reason: "unavailable" | "denied" };

interface Candidate {
    ticket: symbol;
    owner: Manager;
    header: ReturnType<Manager["getHeader"]>;
    id: string;
    file?: string;
    leaf: string;
    model: SnapshotModel;
    digest: string;
    responseId?: string;
}

function freeze<T>(value: T): T {
    if (value && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
    }
    return value;
}

function current(candidate: Candidate, scope: SnapshotScope): boolean {
    const { manager, model } = scope;
    return candidate.owner === manager && manager.getHeader() === candidate.header &&
        manager.getSessionId() === candidate.id && manager.getSessionFile() === candidate.file &&
        matchesSnapshotModel(candidate.model, model);
}

function sameReply(candidate: Candidate, message: AssistantMessage): boolean {
    return message.role === "assistant" && message.responseId === candidate.responseId &&
        message.api === candidate.model.api && message.provider === candidate.model.provider &&
        message.model === candidate.model.id;
}

function activePrefix(candidate: Candidate, manager: Manager): { prefix: Transcript; issuer?: AssistantMessage } {
    const projection = manager.buildSessionProjection();
    if (manager.getLeafId() === candidate.leaf) return { prefix: projection.messages };

    // A tool may be running. The ONLY permitted change is this exact request's
    // newly persisted issuing assistant. Never expose the unfinished batch or
    // synthesize a result, even if its arguments happen to be valid JSON.
    const leaf = manager.getLeafEntry();
    const last = projection.entries.at(-1);
    requireEvidence(leaf?.type === "message" && leaf.parentId === candidate.leaf && last?.sourceEntry.id === leaf.id);
    const reply = leaf.message;
    requireEvidence(reply.role === "assistant" && reply.stopReason === "toolUse" && sameReply(candidate, reply));
    requireEvidence(reply.content.some(block => block.type === "toolCall"));
    requireEvidence(last.messages.length === 1 && last.messages[0] === projection.messages.at(-1));
    return { prefix: projection.messages.slice(0, -1), issuer: reply };
}

/** One observer per main runtime. It installs no hooks, holds no request bodies
 * and receives no frame stream. Every attempt, including retries, needs a fresh
 * ticket. Invalidate on navigation, cancellation, policy changes and shutdown. */
export class ResponsesSnapshots {
    #candidate?: Candidate;
    #disposed = false;

    begin(scope: SnapshotScope, messages: Transcript): symbol | undefined {
        this.invalidate();
        if (this.#disposed) return;
        try {
            const { manager, model } = scope;
            const header = manager.getHeader();
            const leaf = manager.getLeafId();
            requireEvidence(header && leaf);
            const ticket = Symbol();
            this.#candidate = {
                ticket, owner: manager, header, leaf,
                id: manager.getSessionId(), file: manager.getSessionFile(),
                model: identify(model), digest: fingerprint(project(messages)),
            };
            return ticket;
        } catch {
            return undefined;
        }
    }

    confirm(ticket: symbol, sent: SentRequest): boolean {
        const candidate = this.#candidate;
        if (!candidate || candidate.ticket !== ticket) return false;
        try {
            requireEvidence(!candidate.responseId && typeof sent.responseId === "string" && sent.responseId.trim());
            requireEvidence(current(candidate, { manager: candidate.owner, model: sent.model }));
            requireEvidence(candidate.owner.getLeafId() === candidate.leaf);
            const messages = project(sent.context.messages);
            requireEvidence(fingerprint(messages) === candidate.digest);
            verifyCreate(sent.model, messages, sent.body);
            candidate.responseId = sent.responseId;
            return true;
        } catch {
            this.invalidate();
            return false;
        }
    }

    /** Open or explicit refresh only. Reuse Pi's own live projection if it is
     * structurally identical to both observations; never rebuild from raw history. */
    open(ticket: symbol, scope: SnapshotScope, access: SnapshotAccess): SnapshotResult {
        const candidate = this.#candidate;
        if (!candidate || candidate.ticket !== ticket || !candidate.responseId) return { ok: false, reason: "unavailable" };
        try {
            requireEvidence(current(candidate, scope));
            const leaf = scope.manager.getLeafId();
            const { prefix, issuer } = activePrefix(candidate, scope.manager);
            const messages = project(prefix);
            requireEvidence(fingerprint(messages) === candidate.digest);
            const { published } = access;
            if (published) {
                const { message, text } = published;
                requireEvidence(sameReply(candidate, message));
                requireEvidence(message.stopReason === "pending" || (issuer && message.stopReason === "toolUse"));
                // Once Pi persisted the issuer its final text supersedes any stale UI delta.
                messages.push(publicTail(issuer ?? message, text));
            }
            const snapshot = freeze({ model: { ...candidate.model }, messages, hasPublicTail: !!published });
            if (access.authorize?.(snapshot) !== true) {
                if (this.#candidate === candidate) this.invalidate();
                return { ok: false, reason: "denied" };
            }
            requireEvidence(this.#candidate === candidate && current(candidate, scope) && scope.manager.getLeafId() === leaf);
            return { ok: true, snapshot };
        } catch {
            if (this.#candidate === candidate) this.invalidate();
            return { ok: false, reason: "unavailable" };
        }
    }

    invalidate(): void {
        this.#candidate = undefined;
    }

    dispose(): void {
        this.invalidate();
        this.#disposed = true;
    }
}
