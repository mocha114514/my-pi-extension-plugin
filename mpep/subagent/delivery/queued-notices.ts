import { randomUUID } from "node:crypto";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";

export const NOTICE_TYPE = "mpep-subagent-notice";
const DISCARDED = "mpep-subagent-discarded";

/** Event metadata is supplied by the producer, never parsed from notice text.
 * The payload is data from the child, not part of the plugin's instructions. */
export interface NoticeMetadata {
	eventType: string;
	instance?: string;
	runRef?: string;
	agent?: string;
	requestId?: string;
	handledLocally?: true;
	silenceSeconds?: number;
	message?: { origin: "subagent"; text: string };
}

export interface SubagentNoticeGuard {
	readonly event?: NoticeMetadata;
	key: string;
	/** Keep checking this guard after enqueue until the first accepted model request. */
	recheckOnDelivery?: boolean;
	isLive(): boolean;
}

export type Notice = { event: NoticeMetadata & { summary: string }; guard?: SubagentNoticeGuard };
type Message = ContextEvent["messages"][number];
type Custom = Extract<Message, { role: "custom" }>;

// Dispatcher rows and explicitly opted-in wakes share delivery checks. Other
// guards only govern batching and recovery, even in the same FIFO item.
function deliveryRows(notices: Notice[]): Notice[] | undefined {
	const tracked = ({ guard }: Notice) => guard && (guard.recheckOnDelivery || guard.key.startsWith("delivery:"));
	if (!notices.some(tracked)) return;
	return notices.map(row => tracked(row) ? row : { event: row.event });
}

/** Serialize only live events. Tickets, guards and private route identities
 * remain local even when a queued batch is rebuilt during context projection. */
export function noticeBatch(rows: Notice[]): string {
	return JSON.stringify({
		protocol: "subagent/v1",
		source: "subagent-extension",
		kind: "wakeup_batch",
		origin: "plugin",
		events: rows.map(row => row.event),
	});
}

/** Pi retains the ticket by identity through message_end, then clones details
 * for context. Keep guards local; only a random batch ID crosses that clone.
 * Never infer an event from the text, the task name or another batch's key. */
export class QueuedNotices {
	private lifetime = {};
	private readonly queued = new WeakMap<object, { lifetime: object; rows: Notice[] }>();
	private readonly pending = new Map<string, Notice[]>();
	private readonly projected = new Set<string>();
	// If a row expires AFTER Pi appends it, mask it on this runner's subsequent
	// requests without editing the log or keeping the original guard alive.
	private readonly masks = new Map<string, string | null>();
	// Missing steers live only on a request. Shared receipts own their retries.
	private recovery?: { id: string; rows: Notice[] };

	track(ticket: object, notices: Notice[]): void {
		const rows = deliveryRows(notices);
		if (rows) this.queued.set(ticket, { lifetime: this.lifetime, rows });
	}

	/** A custom message cannot be removed from Pi's FIFO individually. Replace
	 * the finalized message before persistence, leaving other rows in order. */
	consume(message: Custom) {
		const ticket = message.details;
		if (message.customType !== NOTICE_TYPE || !ticket || typeof ticket !== "object") return;
		const batch = this.queued.get(ticket);
		if (!batch) return;
		this.queued.delete(ticket);
		const live = batch.rows.filter(row => !row.guard || (batch.lifetime === this.lifetime && row.guard.isLive()));
		if (!live.length) {
			return { message: { ...message, customType: DISCARDED, content: [], details: undefined } };
		}
		if (!live.some(row => row.guard)) return { message: { ...message, content: noticeBatch(live) } };
		const noticeId = randomUUID();
		this.pending.set(noticeId, live);
		return { message: { ...message, content: noticeBatch(live), details: { noticeId } } };
	}

	/** The first phase supplies any lost steers (including an empty array).
	 * The final phase only rechecks messages still present after other hooks. */
	project(messages: Message[], missing?: Notice[]): Message[] {
		this.projected.clear();
		if (missing) this.recovery = undefined;
		else if (!this.pending.size && !this.masks.size && !this.recovery) return messages;

		let result: Message[] | undefined;
		for (const [index, message] of messages.entries()) {
			const visible = this.visible(message);
			if (visible !== message) result ??= messages.slice(0, index);
			if (visible) result?.push(visible);
		}
		if (missing?.length) {
			const rows = deliveryRows(missing);
			if (rows) this.recovery = { id: randomUUID(), rows };
			result ??= messages.slice();
			result.push({
				role: "custom", customType: NOTICE_TYPE, display: false, content: noticeBatch(missing), timestamp: Date.now(),
				...(this.recovery && { details: { noticeId: this.recovery.id } }),
			});
		}
		return result ?? messages;
	}

	private visible(message: Message): Message | undefined {
		if (message.role !== "custom" || message.display !== false) return message;
		if (message.customType === DISCARDED) return;
		if (message.customType !== NOTICE_TYPE) return message;
		const id = (message.details as { noticeId?: string } | undefined)?.noticeId;
		if (!id) return message;
		const mask = this.inspect(id);
		if (mask === undefined || mask === message.content) return message;
		if (mask !== null) return { ...message, content: mask };
	}

	/** Recheck only unacknowledged batches. A retry may see a different
	 * mailbox state, and another plugin can run between the context hooks. */
	private inspect(id: string): string | null | undefined {
		if (this.recovery?.id === id) {
			const live = this.recovery.rows.filter(row => !row.guard || row.guard.isLive());
			if (live.length === this.recovery.rows.length) return;
			return live.length ? noticeBatch(live) : null;
		}
		const rows = this.pending.get(id);
		if (rows) {
			const live = rows.filter(row => !row.guard || row.guard.isLive());
			if (live.length !== rows.length) {
				this.masks.set(id, live.length ? noticeBatch(live) : null);
				if (live.some(row => row.guard)) this.pending.set(id, live);
				else this.pending.delete(id);
			}
			if (this.pending.has(id)) this.projected.add(id);
		}
		return this.masks.get(id);
	}

	finish(accepted: boolean): void {
		this.recovery = undefined;
		if (accepted) {
			for (const id of this.projected) this.pending.delete(id);
		}
		this.projected.clear();
	}

	clear(): void {
		// An old ticket can still reach message_end after the pool was replaced.
		this.lifetime = {};
		this.recovery = undefined;
		this.pending.clear();
		this.projected.clear();
		this.masks.clear();
	}
}
