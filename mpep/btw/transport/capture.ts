import { randomUUID } from "node:crypto";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { BtwCapture, BtwRequest, BtwResult, BtwSnapshot } from "../core/contracts.ts";
import type { Snapshot, SnapshotResult } from "../request/snapshot.ts";
import { physical, type Access } from "./access.ts";
import { respond } from "./respond.ts";

export interface ResponsesHost extends Access {
    /** Call ResponsesSnapshots.open with the current ticket, scope and access.
     * This is the only operation allowed to read the active conversation. */
    readonly open: () => SnapshotResult;
}

class Lease implements BtwSnapshot {
    #binding?: { access: Access; snapshot: Snapshot; sessionId: string };
    #pending?: AbortController;

    constructor(access: Access, snapshot: Snapshot) {
        // The transport identity is always private. Cache routing, if attested,
        // is a body-only decision made after fresh authentication.
        this.#binding = { access, snapshot, sessionId: randomUUID() };
    }

    async respond(request: BtwRequest): Promise<BtwResult> {
        const binding = this.#binding;
        if (!binding || request.signal.aborted) return { kind: "cancelled" };
        if (this.#pending || binding.access.revoked.aborted) return { kind: "failed" };
        const pending = this.#pending = new AbortController();
        const { access, snapshot, sessionId } = binding;
        const signal = AbortSignal.any([request.signal, access.revoked, pending.signal]);
        const stopped = (): BtwResult => ({ kind: access.revoked.aborted ? "failed" : "cancelled" });
        // Auth resolution and third-party fetch implementations may settle late.
        // Unblock the controller immediately and fence the abandoned operation.
        const abort = Promise.withResolvers<BtwResult>();
        const stop = () => {
            if (this.#pending === pending) this.#pending = undefined;
            abort.resolve(stopped());
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
            const result = await Promise.race([respond(access, snapshot, sessionId, request, signal), abort.promise]);
            return signal.aborted ? stopped() : result;
        } catch {
            return signal.aborted ? stopped() : { kind: "failed" };
        } finally {
            signal.removeEventListener("abort", stop);
            if (this.#pending === pending) this.#pending = undefined;
            pending.abort();
        }
    }

    release(): void {
        const pending = this.#pending;
        this.#binding = undefined;
        this.#pending = undefined;
        pending?.abort();
    }
}

/** No network, credential resolution, warm-up or hook registration on open.
 * Keep the main ticket reader out of the transferred lease. */
export function createResponsesCapture(host: ResponsesHost): BtwCapture {
    const { registry, isProjectTrusted, revoked } = host;
    const access = { registry, isProjectTrusted, revoked };
    return signal => {
        try {
            if (signal.aborted || revoked.aborted || !isProjectTrusted()) return;
            const result = host.open();
            if (!result.ok || !Object.isFrozen(result.snapshot) || !Object.isFrozen(result.snapshot.messages)) return;
            const { transport } = result.snapshot;
            if (transport !== "http" && transport !== "websocket") return;
            const model = physical(access, result.snapshot.model);
            // Pi 1.11.0 requests encrypted reasoning on this route even with
            // reasoning off. checkedFetch rejects that include on both transports,
            // so never offer this lease as a replacement for a usable chat.
            if (VERSION === "1.11.0" && model.api === "openai-responses" &&
                model.provider === "xai" && model.reasoning === true) return;
            if (!signal.aborted) return new Lease(access, result.snapshot);
        } catch {
            return undefined;
        }
    };
}
