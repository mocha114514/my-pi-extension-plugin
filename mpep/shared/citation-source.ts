import type { ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";

// Pi may load the producer and consumer in separate module graphs. Share
// only a read predicate, never a way to mint receipts or retrieve text.
type Check = (manager: object, entry: SessionEntry, slot: number, block: object, metadata: object) => boolean;
const key = Symbol.for("mpep.citation-source.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakMap<ModelRegistry, Check> };
const readers = shared[key] ??= new WeakMap();

export function registerCitationSource(registry: ModelRegistry, check: Check): () => void {
    readers.set(registry, check);
    return () => {
        if (readers.get(registry) === check) readers.delete(registry);
    };
}

export function isCommittedCitation(registry: ModelRegistry, ...args: Parameters<Check>): boolean {
    return readers.get(registry)?.(...args) === true;
}
