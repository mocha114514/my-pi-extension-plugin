import type { Api, AssistantMessage, FetchFunction, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry, SessionProjection, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { readTipReceipt, type TipReceipt } from "../../tips/receipt.ts";
import { expectResponsesAttempt, type ResponsesReceipt } from "../../shared/responses-observation.ts";
import { authIdentity, cacheHint, cacheProof, type CacheHint, type CacheProof } from "./cache.ts";
import { identify, matchesSnapshotModel, verifyCreate, type MainEffort, type SnapshotModel } from "./evidence.ts";
import { inspectBranch, type SnapshotScope } from "./origin.ts";
import { finalReply, matchesOutput, observeReply, sameReply, type Reply } from "./reply.ts";
import { copyData, fingerprint, omittedReply, project, publicTail, requireEvidence, type Transcript } from "./transcript.ts";

export { matchesSnapshotModel } from "./evidence.ts";
export type { SnapshotScope } from "./origin.ts";

type Manager = SnapshotScope["manager"];

export interface SentRequest {
    readonly model: Model<Api>;
    readonly context: TranscriptContext;
    readonly signal: AbortSignal;
    /** The actual callee before observation, not a transport response header. */
    readonly fetch: FetchFunction;
    /** For the WS adapter only: pass the exact SDK init to the observer and
     * then to fetch unchanged. Never clone it or retain it in a snapshot. */
    readonly init?: RequestInit;
    readonly url: string;
    readonly method: string;
    readonly body: string;
    /** Per-invocation evidence, consumed before publishing any snapshot. */
    readonly effort?: MainEffort;
    /** The provider-specific layer wrapped the original Pi payload callback. */
    readonly decorated: boolean;
}

export interface Snapshot {
    /** The confirmed attempt, never the configured preference or a connection handle. */
    readonly transport: "http" | "websocket";
    readonly model: SnapshotModel;
    readonly messages: readonly Message[];
    readonly hasPublicTail: boolean;
}

// The main key must not become transferable snapshot data. Serialization,
// cloning or attaching a lookalike field cannot confer a routing proof.
const routes = new WeakMap<Snapshot, CacheProof>();

export function cacheDisabled(snapshot: Snapshot): boolean {
    return routes.get(snapshot) === "off";
}

export function verifiedCacheKey(snapshot: Snapshot, registry: SnapshotScope["registry"], headers: Headers) {
    const proof = routes.get(snapshot);
    if (!proof || proof === "off" || proof.registry.deref() !== registry) return;
    return proof.identity === authIdentity(headers) ? proof.key : undefined;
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

/** For the stock session: accept only the live, trusted project and physical
 * route that supplied the checked branch. A caller can always impose a stricter
 * veto. This does not infer permission from a previous delivery of the text. */
export function sessionAccess(scope: SnapshotScope, ctx: ExtensionContext): SnapshotAccess {
    return {
        authorize: snapshot => ctx.isProjectTrusted() && ctx.sessionManager === scope.manager &&
            ctx.modelRegistry === scope.registry && !!ctx.model && matchesSnapshotModel(snapshot.model, ctx.model) &&
            (ctx.signal === scope.signal || (!ctx.signal && ctx.isIdle())),
    };
}

interface Candidate extends Reply {
    ticket: symbol;
    owner: Manager;
    header: ReturnType<Manager["getHeader"]>;
    id: string;
    file?: string;
    leaf: string;
    model: SnapshotModel;
    signal: AbortSignal;
    api: SnapshotScope["api"];
    registry: SnapshotScope["registry"];
    branch: string;
    physical: string;
    hosted: boolean;
    native: boolean;
    beforeTools?: string;
    cacheHint?: CacheHint;
    cacheProof?: CacheProof;
    messages?: Message[];
    tip?: SentTip;
    delegated?: { receipt: Readonly<ResponsesReceipt>; expected: string };
    transport?: Snapshot["transport"];
    final?: { entry: string; digest: string; message: WeakRef<AssistantMessage> };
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
    return (!candidate.delegated || candidate.delegated.receipt.current?.() === true) &&
        candidate.owner === manager && manager.getHeader() === candidate.header &&
        candidate.signal === scope.signal && !scope.signal.aborted && candidate.api === scope.api &&
        candidate.registry === scope.registry &&
        manager.getSessionId() === candidate.id && manager.getSessionFile() === candidate.file &&
        matchesSnapshotModel(candidate.model, model);
}

/** Pi appends a bookmark to the current leaf even when Shift+L targets a
 * sibling. Check that the target exists, but never follow it or copy its
 * content. Only the parent chain below can lead to the confirmed answer. */
function checkBookmark(
    manager: Manager & Partial<Pick<ExtensionContext["sessionManager"], "getEntry">>,
    entry: Extract<SessionEntry, { type: "label" }>,
    parent: SessionEntry,
) {
    const fields = ["type", "id", "parentId", "timestamp", "targetId", "label"];
    requireEvidence(Object.getPrototypeOf(entry) === Object.prototype && Reflect.ownKeys(entry).length === fields.length);
    for (const key of fields) {
        const field = Object.getOwnPropertyDescriptor(entry, key);
        requireEvidence(field?.enumerable && "value" in field);
    }
    requireEvidence(typeof entry.timestamp === "string" && typeof entry.targetId === "string" &&
        entry.targetId !== entry.id && (entry.label === undefined || typeof entry.label === "string"));
    requireEvidence(manager.getEntry && manager.getEntry(entry.id) === entry &&
        manager.getEntry(parent.id) === parent && manager.getEntry(entry.targetId)?.id === entry.targetId);
}

type TipEntry = Extract<SessionEntry, { type: "custom_message" }>;
interface SentTip {
    entry: WeakRef<TipEntry>;
    issue: TipReceipt;
    position: number;
}

function matchesNotice(message: Transcript[number], entry: TipEntry) {
    return message?.role === "custom" && message.customType === entry.customType &&
        message.content === entry.content && message.display === false && message.details === undefined &&
        message.timestamp === Date.parse(entry.timestamp);
}

// A persisted custom entry need not survive Pi's request-time projectors.
// Pin its exact position in the final hook; the physical transcript and POST
// must still be verified below. A missing receipt never blocks ordinary BTW.
function priorTip(scope: SnapshotScope, projection: SessionProjection, hook: Transcript): SentTip | undefined {
    try {
        const row = projection.entries.findLast(({ sourceEntry: e }) =>
            e.type === "custom_message" && e.customType === "tips-reminder");
        const entry = row?.sourceEntry;
        if (!row || row.messages.length !== 1 || entry?.type !== "custom_message") return;
        const issue = readTipReceipt(scope.api, scope.manager, entry);
        if (!issue || !matchesNotice(row.messages[0], entry)) return;
        const index = projection.messages.indexOf(row.messages[0]);
        if (index < 0 || !matchesNotice(hook[index], entry) ||
            hook.findLastIndex(m => m.role === "custom" && m.customType === entry.customType) !== index) return;
        const position = hook.slice(0, index).filter(m => !omittedReply(m)).length;
        return { entry: new WeakRef(entry), issue, position };
    } catch { return; }
}

function checkRepeat(candidate: Candidate, entry: TipEntry) {
    const prior = candidate.tip;
    const original = prior?.entry.deref();
    requireEvidence(prior && original && original !== entry);
    const sent = candidate.messages?.[prior.position];
    requireEvidence(sent?.role === "user" && sent.timestamp === Date.parse(original.timestamp) &&
        Array.isArray(sent.content) && sent.content.length === 1 && sent.content[0].type === "text" &&
        sent.content[0].text === original.content);
    const { api, owner } = candidate;
    requireEvidence(readTipReceipt(api, owner, original) === prior.issue);
    const repeat = readTipReceipt(api, owner, entry);
    requireEvidence(repeat?.milestone && repeat.generation === prior.issue.generation);
}

/** Only a committed reply can have a metadata tail. Pi keeps the raw entries
 * in its projection even when they contribute no messages. Walk the actual
 * parent chain; a search for the last visible message would skip edits, model
 * changes and arbitrary extension state as well. */
function replyPosition(candidate: Candidate, projection: SessionProjection) {
    const { entries, model } = projection;
    let index = entries.length - 1;
    let end = projection.messages.length;
    let entry = candidate.owner.getLeafEntry();
    requireEvidence(entry && entry.id === candidate.owner.getLeafId());
    const { final } = candidate;
    if (!final || entry.id === final.entry) return { entry, index, end };

    requireEvidence(model?.provider === candidate.model.provider && model.modelId === candidate.model.id);
    while (entry.id !== final.entry) {
        const row = entries[index];
        const parent = entries[index - 1]?.sourceEntry;
        requireEvidence(row?.sourceEntry === entry && parent && entry.parentId === parent.id);
        if (entry.type === "custom_message") {
            // A single attested milestone directly after this committed reply
            // belongs to the NEXT main request. It is not zero-message metadata.
            requireEvidence(index === entries.length - 1 && parent.id === final.entry && row.messages.length === 1);
            requireEvidence(row.messages[0] === projection.messages[end - 1] && matchesNotice(row.messages[0], entry));
            checkRepeat(candidate, entry);
            end--;
        } else {
            requireEvidence(row.messages.length === 0);
            if (entry.type === "label") checkBookmark(candidate.owner, entry, parent);
            else requireEvidence(entry.type === "session_info" || entry.type === "thinking_level_change");
        }
        entry = parent;
        index--;
    }
    // The projection must lead back to the very message Pi committed, not a
    // replacement with a matching response ID. Do not retain its private data.
    requireEvidence(entry.type === "message" && entry.message === final.message.deref());
    return { entry, index, end };
}

function verifyPrefix(candidate: Candidate, scope: SnapshotScope) {
    const { manager } = scope;
    let projection = manager.buildSessionProjection();
    let issuer: AssistantMessage | undefined;
    let final: AssistantMessage | undefined;
    if (manager.getLeafId() !== candidate.leaf) {
        // Only this attempt's direct child can extend its input. Results,
        // edits, further user messages and new attempts all need a new ticket.
        const { entry, index, end } = replyPosition(candidate, projection);
        const last = projection.entries[index];
        requireEvidence(entry.type === "message" && entry.parentId === candidate.leaf && last?.sourceEntry.id === entry.id);
        const reply = entry.message;
        requireEvidence(reply.role === "assistant" && sameReply(candidate, candidate.model, reply));
        requireEvidence(last.messages.length === 1 && last.messages[0] === projection.messages[end - 1] && last.messages[0] === reply);
        if (candidate.final) {
            requireEvidence(candidate.final.entry === entry.id);
            const checked = finalReply(candidate, candidate.model, reply);
            requireEvidence(checked.digest === candidate.final.digest);
            final = checked.message;
        } else {
            requireEvidence(reply.stopReason === "toolUse" && matchesOutput(candidate, reply));
            requireEvidence(reply.content.some(block => block.type === "toolCall"));
            issuer = reply;
        }
        projection = {
            ...projection, messages: projection.messages.slice(0, end - 1), entries: projection.entries.slice(0, index),
        };
    } else {
        requireEvidence(!candidate.final);
    }
    const branch = inspectBranch(scope, projection);
    requireEvidence(candidate.messages && branch.digest === candidate.branch && branch.native === candidate.native);
    // Only the checked physical view can supply content. The branch is a
    // revocation/identity witness, never a source of missing declarations.
    return { messages: candidate.messages.slice(), issuer, final };
}

/** One observer per main runtime. Install no hooks and retain no bodies. The
 * integration must invalidate on navigation, cancellation, retries and shutdown. */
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
            requireEvidence(header && leaf && !scope.signal.aborted);
            const projection = manager.buildSessionProjection();
            const branch = inspectBranch(scope, projection);
            const hook = project(messages, model);
            // Pi can stage, withdraw or filter plugin messages before conversion.
            // Compare all non-plugin slots to their source, then bind the FULL
            // converted sequence (including every custom slot) to the POST.
            const core = (input: Transcript, view: Message[]) => view.filter((_, i) => input[i].role !== "custom");
            requireEvidence(fingerprint(core(messages, hook.messages)) ===
                fingerprint(core(projection.messages, branch.hook.messages)));
            requireEvidence(fingerprint(hook.reasoning) === fingerprint(branch.hook.reasoning));
            if (branch.physical !== branch.hook) {
                const index = hook.messages.findIndex(message => message.role === "system");
                const physical = branch.physical.messages.find(message => message.role === "system");
                requireEvidence(index >= 0 && physical);
                hook.messages[index] = physical;
            }
            const ticket = Symbol();
            this.#candidate = {
                ticket, owner: manager, header, leaf,
                id: manager.getSessionId(), file: manager.getSessionFile(),
                model: identify(model), signal: scope.signal, api: scope.api, registry: scope.registry,
                branch: branch.digest, physical: fingerprint(hook), hosted: branch.hosted, native: branch.native,
                tip: priorTip(scope, projection, messages),
            };
            return ticket;
        } catch {
            return undefined;
        }
    }

    #check(ticket: symbol, check: (candidate: Candidate) => void): boolean {
        const candidate = this.#candidate;
        if (!candidate || candidate.ticket !== ticket) return false;
        try {
            requireEvidence(!candidate.signal.aborted && candidate.owner.getHeader() === candidate.header &&
                candidate.owner.getSessionId() === candidate.id && candidate.owner.getSessionFile() === candidate.file);
            check(candidate);
            return this.#candidate === candidate;
        } catch {
            if (this.#candidate === candidate) this.invalidate();
            return false;
        }
    }

    /** Last before_provider_request hook, before any hosted declarations. */
    beforeProvider(ticket: symbol, payload: unknown): boolean {
        return this.#check(ticket, candidate => {
            requireEvidence(!candidate.messages && !candidate.beforeTools);
            const tools = (payload as { tools?: unknown }).tools;
            requireEvidence(tools === undefined || Array.isArray(tools));
            candidate.beforeTools = fingerprint(copyData(tools ?? []));
            if (candidate.header?.id === candidate.id) candidate.cacheHint = cacheHint(payload, candidate.id);
        });
    }

    /** Consume the POST synchronously. A delegated request is only pending:
     * opening still requires an independent write and creation witness. */
    observePost(ticket: symbol, sent: SentRequest): boolean {
        return this.#check(ticket, candidate => {
            requireEvidence(!candidate.messages && candidate.owner.getLeafId() === candidate.leaf);
            requireEvidence(sent.signal === candidate.signal && matchesSnapshotModel(candidate.model, sent.model));
            requireEvidence(sent.method === "POST");
            requireEvidence(sent.url === sent.model.baseUrl.replace(/\/$/, "") + "/responses");
            const physical = project(sent.context.messages, sent.model);
            requireEvidence(fingerprint(physical) === candidate.physical);
            // Keep failed slots aligned through the branch, hook and physical
            // context checks. Only the exact replay verified against the POST
            // below can supply snapshot messages, never the failed records.
            const actual = { ...physical, messages: physical.messages.filter(message => !omittedReply(message)) };
            verifyCreate(sent.model, actual, sent.body, {
                beforeTools: candidate.beforeTools, decorated: sent.decorated, hosted: candidate.hosted, native: candidate.native,
            }, { effort: sent.effort });
            const body = JSON.parse(sent.body);
            candidate.cacheProof = cacheProof(candidate.cacheHint, candidate.id, candidate.registry, sent, body);
            if (sent.fetch !== globalThis.fetch) {
                requireEvidence(candidate.header && candidate.beforeTools && sent.init?.method === sent.method && sent.init.body === sent.body);
                // This is only the expected transformation. It is NOT a send
                // proof. Compare it with the digest taken at physical handoff.
                const { stream, background, ...post } = body;
                const expected = fingerprint({ ...post, type: "response.create" });
                const receipt = expectResponsesAttempt({
                    registry: candidate.registry, manager: candidate.owner, header: candidate.header,
                    signal: candidate.signal, model: sent.model,
                }, sent.fetch, sent.init, sent.url, sent.body);
                candidate.delegated = { receipt, expected };
            }
            candidate.messages = actual.messages;
        });
    }

    /** From the same prepared request's onProviderStreamEvent closure. */
    providerEvent(ticket: symbol, route: Model<Api>, data: unknown): boolean {
        return this.#check(ticket, candidate => {
            requireEvidence(candidate.messages && matchesSnapshotModel(candidate.model, route));
            if (candidate.delegated) {
                const { receipt, expected } = candidate.delegated;
                requireEvidence(receipt.current?.());
                if (!candidate.responseId) {
                    const event = data as { type: string; response?: { id?: string } };
                    const proof = receipt.confirmed;
                    requireEvidence(event.type === "response.created" && proof && proof.id === event.response?.id);
                    requireEvidence(proof.transport === "http" || proof.written === expected);
                    candidate.transport = proof.transport;
                }
            }
            observeReply(candidate, data);
            if (!candidate.delegated) candidate.transport = "http";
        });
    }

    /** The committed turn boundary associates the physical completion with
     * exactly one persisted child. A later leaf alone cannot prove this. */
    finish(ticket: symbol, scope: SnapshotScope, event: TurnEndEvent): boolean {
        return this.#check(ticket, candidate => {
            const leaf = scope.manager.getLeafEntry();
            requireEvidence(!candidate.final && current(candidate, scope) && event.outcome === "completed");
            requireEvidence(!event.toolResults.length && !event.toolResultEntryIds.length && event.message.role === "assistant");
            requireEvidence(leaf?.type === "message" && leaf.id === event.messageEntryId && leaf.parentId === candidate.leaf);
            requireEvidence(leaf.message === event.message);
            const { digest } = finalReply(candidate, candidate.model, event.message);
            candidate.final = { entry: leaf.id, digest, message: new WeakRef(event.message) };
        });
    }

    /** Open or explicit refresh only. Never fall back to the persisted template. */
    open(ticket: symbol, scope: SnapshotScope, access: SnapshotAccess): SnapshotResult {
        const candidate = this.#candidate;
        if (!candidate || candidate.ticket !== ticket || !candidate.responseId || !candidate.transport) {
            return { ok: false, reason: "unavailable" };
        }
        try {
            requireEvidence(current(candidate, scope));
            const leaf = scope.manager.getLeafId();
            const { messages, issuer, final } = verifyPrefix(candidate, scope);
            const { published } = access;
            if (final) {
                requireEvidence(!published);
                messages.push(final);
            } else if (published) {
                const { message, text } = published;
                requireEvidence(sameReply(candidate, candidate.model, message));
                requireEvidence(message.stopReason === "pending" || (issuer && message.stopReason === "toolUse"));
                // Once Pi persisted the issuer its final text supersedes any stale UI delta.
                messages.push(publicTail(issuer ?? message, text));
            }
            const snapshot = freeze({
                model: { ...candidate.model }, transport: candidate.transport, messages, hasPublicTail: !!(final || published),
            });
            if (access.authorize?.(snapshot) !== true) {
                if (this.#candidate === candidate) this.invalidate();
                return { ok: false, reason: "denied" };
            }
            requireEvidence(this.#candidate === candidate && current(candidate, scope) && scope.manager.getLeafId() === leaf);
            if (candidate.cacheProof) routes.set(snapshot, candidate.cacheProof);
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
