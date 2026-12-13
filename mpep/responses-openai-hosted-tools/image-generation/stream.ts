type Raw = Record<string, unknown>;

function object(value: unknown): value is Raw {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Do not retain provider events, revised prompts, partial images or other output items. */
export function imageEvent(data: unknown): Raw | undefined {
    if (!object(data)) return;
    switch (data.type) {
        case "response.created":
        case "response.completed":
        case "response.failed":
        case "response.incomplete":
        case "response.cancelled":
        case "error":
            return data;
        case "response.output_item.done":
            if (object(data.item) && data.item.type === "image_generation_call") return data;
    }
    // In particular, image_generation_call.completed has no final bytes and
    // image_generation_call.partial_image is a preview, even if it looks valid.
}

interface Image {
    index: number;
    result?: string;
}

type Images = Map<string, Image>;

/** Correlate one physical model's events within a single Pi run. */
export class ImageStream {
    private readonly active = new Set<string>();
    private readonly responses = new Map<string, Images>();
    private readonly unassigned: Images = new Map();
    private readonly closed = new Set<string>();
    private readonly terminalItems = new Set<string>();

    observe(event: Raw): void {
        const response = object(event.response) ? event.response : undefined;
        const responseId = nonempty(response?.id) ?? nonempty(event.response_id);
        if (responseId && this.closed.has(responseId)) return;

        if (event.type === "response.created") {
            if (responseId) this.active.add(responseId);
            return;
        }

        if (event.type === "response.output_item.done") {
            // OpenAI's item event has no response_id. Never use "last response"
            // for overlapping requests. The terminal output can still prove
            // ownership by item ID, including when it omits the bytes itself.
            // A late duplicate from A must not become an image of B merely
            // because B is now the only open response on this route.
            if (!responseId && object(event.item) && typeof event.item.id === "string" &&
                this.terminalItems.has(event.item.id)) return;
            const owner = responseId ?? this.onlyActive();
            this.record(owner ? this.images(owner) : this.unassigned, event.item, event.output_index);
            return;
        }

        const owner = responseId ?? this.onlyActive();
        if (!owner) return;
        this.active.delete(owner);
        if (event.type !== "response.completed" || response?.error != null ||
            (response?.status !== undefined && response.status !== "completed")) {
            this.take(owner);
            return;
        }

        if (Array.isArray(response?.output)) {
            const images = this.images(owner);
            response.output.forEach((item, index) => this.record(images, item, index));
        }
        this.markTerminal(owner);
    }

    /** Consume before any I/O. A repeated end or terminal snapshot cannot publish twice. */
    take(responseId: string): Image[] {
        this.active.delete(responseId);
        this.closed.add(responseId);
        this.markTerminal(responseId);
        const images = this.responses.get(responseId);
        this.responses.delete(responseId);
        return images ? [...images.values()].sort((a, b) => a.index - b.index) : [];
    }

    private markTerminal(responseId: string): void {
        const images = this.responses.get(responseId);
        if (!images) return;
        for (const itemId of images.keys()) this.terminalItems.add(itemId);
    }

    private onlyActive(): string | undefined {
        return this.active.size === 1 ? this.active.values().next().value : undefined;
    }

    private images(responseId: string): Images {
        let images = this.responses.get(responseId);
        if (!images) this.responses.set(responseId, images = new Map());
        return images;
    }

    private record(images: Images, item: unknown, index: unknown): void {
        if (!object(item) || item.type !== "image_generation_call") return;
        const itemId = nonempty(item.id);
        if (!itemId) return;

        const previous = images.get(itemId) ?? this.unassigned.get(itemId);
        if (images !== this.unassigned) this.unassigned.delete(itemId);
        if (item.status !== "completed" && item.status !== "failed") {
            images.delete(itemId);
            return;
        }

        // Distinct calls may produce identical bytes. Deduplicate by item, not
        // digest. A sparse completed snapshot can confirm a prior done result.
        images.set(itemId, {
            index: typeof index === "number" && Number.isSafeInteger(index) && index >= 0
                ? index : previous?.index ?? Number.MAX_SAFE_INTEGER,
            result: item.status === "completed" && item.error == null
                ? nonempty(item.result) ?? previous?.result : undefined,
        });
    }
}
