import { createHash } from "node:crypto";
import type { FetchFunction } from "@earendil-works/pi-ai";

/** Identity comes from both ends of a prepared request. Never publish bodies,
 * headers or callbacks to subscribers on a process-wide event bus. */
export interface ResponsesOrigin {
    registry: object;
    manager: object;
    header: object;
    model: object;
    signal: AbortSignal;
}

type Handoff = { transport: "websocket"; written: string } | { transport: "http" };

export interface ResponsesReceipt {
    current?: () => boolean;
    confirmed?: Handoff & { id: string };
}

interface Pending {
    origin: ResponsesOrigin;
    call: FetchFunction;
    url: string;
    post: string;
    receipt: ResponsesReceipt;
}

// Independent Pi module caches must meet on the exact SDK invocation. The
// weak key is deliberately not in the value or in the transferable receipt.
const key = Symbol.for("mpep.responses-attempt.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<RequestInit, Pending | null> };
const pending = shared[key] ??= new WeakMap<RequestInit, Pending | null>();

export function wireDigest(bytes: string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export function expectResponsesAttempt(
    origin: ResponsesOrigin, call: FetchFunction, init: RequestInit, url: string, body: string,
): Readonly<ResponsesReceipt> {
    const receipt: ResponsesReceipt = {};
    // Ambiguous observations cannot lend one owner another owner's evidence.
    if (pending.has(init)) pending.set(init, null);
    else pending.set(init, { origin, call, url, post: wireDigest(body), receipt });
    return receipt;
}

/** Called only inside the repository adapter. A miss costs a weak lookup;
 * no observer code, parsing or additional I/O runs on an unobserved request. */
export function claimResponsesAttempt(
    call: FetchFunction, init: RequestInit | undefined, request: Request,
    owner?: () => (ResponsesOrigin & { current: () => boolean }) | undefined,
): ResponsesReceipt | undefined {
    try {
        if (!init || !owner) return;
        const entry = pending.get(init);
        if (!entry) return;
        pending.delete(init);
        const a = entry.origin;
        const b = owner();
        if (!b || entry.call !== call || a.registry !== b.registry || a.manager !== b.manager ||
            a.header !== b.header || a.model !== b.model || a.signal !== b.signal || a.signal.aborted || !b.current()) return;
        if (request.method !== "POST" || request.url !== entry.url || typeof init.body !== "string" ||
            wireDigest(init.body) !== entry.post) return;
        entry.receipt.current = b.current;
        return entry.receipt;
    } catch {
        return;
    }
}

/** A broken or retired receipt must never affect response delivery. */
export function recordCreated(receipt: ResponsesReceipt, id: unknown, handoff: Handoff): void {
    try {
        if (typeof id === "string" && id) receipt.confirmed = { ...handoff, id };
    } catch { /* Observation is optional. */ }
}
