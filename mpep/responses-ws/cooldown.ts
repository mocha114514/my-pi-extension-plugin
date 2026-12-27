import { createHash } from "node:crypto";

const WINDOW_MS = 30 * 60_000;

interface Slot {
    until: number;
    probing: boolean;
}

/** Results must agree at both ends: the wire terminal and Pi's successful
 * assistant message. No request, headers or response body lives in the map. */
export interface CooldownAttempt {
    sse: boolean;
    probe: boolean;
    unavailable(): void;
    terminal(transport: "http" | "websocket", event: unknown): void;
    confirm(id: string): void;
    release(): void;
}

/** Owned by one live WS installation, like its pool. An expired slot is a
 * permission to try WS on the next real request, not a scheduled action. */
export class WsCooldown {
    private readonly slots = new Map<string, Slot>();

    begin(provider: string, model: string, url: string, switched: boolean): CooldownAttempt {
        const key = createHash("sha256").update(JSON.stringify([provider, model, url])).digest("hex");
        const previous = this.slots.get(key);
        const cooling = !!previous?.until;
        const direct = cooling && (previous.probing || previous.until > Date.now() || switched);
        const probe = cooling && !direct;
        const slot = { until: previous?.until ?? 0, probing: probe };
        // Direct SSE never acquires ownership or extends a deadline.
        // Object identity also fences late completions from superseded attempts.
        if (!direct) this.slots.set(key, slot);
        const owns = () => this.slots.get(key) === slot;
        const cool = () => this.slots.set(key, { until: Date.now() + WINDOW_MS, probing: false });
        let fallback = switched;
        let completed: string | undefined;

        return {
            sse: direct || switched,
            probe,
            unavailable() {
                if (!owns()) return;
                // An expired, previously proven outage needs just one failed
                // probe. Initial failures still need a successful HTTP result.
                if (probe) cool();
                else fallback = true;
            },
            terminal(transport, event) {
                if (!owns() || !(transport === "http" ? fallback : probe)) return;
                try {
                    const frame = event as { type?: string; response?: { id?: string; status?: string; error?: unknown } };
                    const result = frame?.response;
                    if (frame?.type === "response.completed" && result?.status === "completed" &&
                        !result.error && typeof result.id === "string" && result.id) completed = result.id;
                } catch { /* The parser, not this observer, owns malformed events. */ }
            },
            confirm: id => {
                if (!owns() || !completed || completed !== id) return;
                if (probe) this.slots.delete(key);
                else if (fallback) cool();
            },
            release: () => {
                if (!owns()) return;
                if (probe) this.slots.set(key, { until: slot.until, probing: false });
                else this.slots.delete(key);
            },
        };
    }
}
