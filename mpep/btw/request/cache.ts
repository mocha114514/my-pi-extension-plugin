import { createHmac, randomBytes } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import type { SentRequest, SnapshotScope } from "./snapshot.ts";

// Pi 1.11 generates UUIDv7 session IDs, but also accepts arbitrary caller IDs.
// Never promote a custom string, a truncated ID or a key from another session.
const sessionKey = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type CacheHint = "own" | "independent" | "off";
export type CacheProof = "off" | {
    readonly key: string;
    readonly registry: WeakRef<SnapshotScope["registry"]>;
    readonly identity: string;
};

/** Pi can omit the key for cacheRetention:none without emitting a separate
 * off flag. The native payload still has an undefined own data property. */
export function cacheHint(payload: unknown, id: string): CacheHint {
    const key = Object.getOwnPropertyDescriptor(payload, "prompt_cache_key");
    if (!key || !("value" in key)) return "independent";
    if (key.value == null) return "off";
    return key.value === id && sessionKey.test(id) ? "own" : "independent";
}

// Equality only, never a source of outgoing headers or of the cache key.
// A fresh process-local secret keeps the witness opaque even for a low-entropy
// credential. Neither the original headers nor a credential is retained.
const secret = randomBytes(32);
export function authIdentity(headers: Headers): string | undefined {
    try {
        const bearer = headers.get("authorization");
        const gateway = headers.get("cf-aig-authorization");
        if (!bearer && !gateway) return;
        return createHmac("sha256", secret).update(JSON.stringify([
            bearer, gateway, headers.get("api-key"), headers.get("x-api-key"),
            headers.get("openai-organization"), headers.get("openai-project"),
        ])).digest("hex");
    } catch {
        // Cache evidence is optional, not a reason to fail an authorized chat.
        return undefined;
    }
}

/** Stage only a narrow witness. It cannot be redeemed until the physical
 * attempt is confirmed and the exact snapshot has passed authorization. */
export function cacheProof(
    hint: CacheHint | undefined, id: string, registry: SnapshotScope["registry"],
    sent: SentRequest, post: Record<string, unknown>,
): CacheProof | undefined {
    const compat = (sent.model as Model<"openai-responses">).compat;
    const options = post.prompt_cache_options as { mode?: unknown } | undefined;
    if (hint === "off" || compat?.promptCacheKeyMode === "disabled" || options?.mode === "explicit" ||
        post.prompt_cache_key === null) return "off";
    if (hint !== "own" || !Object.hasOwn(post, "prompt_cache_key") || post.prompt_cache_key !== id ||
        sent.init?.body !== sent.body ||
        sent.init.method !== sent.method || !(sent.init.headers instanceof Headers)) return;
    const identity = authIdentity(sent.init.headers);
    if (identity) return { key: post.prompt_cache_key, registry: new WeakRef(registry), identity };
}
