import type { CompletionRoute } from "../../shared/subagent-continuation.ts";
import { NOTICE_TYPE, type Notice, type QueuedNotices, type SubagentNoticeGuard } from "./queued-notices.ts";

type Row = { content: string; guard: SubagentNoticeGuard };
type Batch = {
	rows: Row[];
	offered: boolean;
	cancel?(): void;
	start?: AbortController;
};

/** One live tool, one notice queue. Never retain a list of completed tasks.
 * The original mailbox remains authoritative, including after an ambiguous
 * pipe failure. A queued steer must also survive the normal delivery checks. */
export function completionQueue(
	queued: QueuedNotices, blocked: () => boolean, streaming: () => boolean, steer: (rows: Notice[]) => void,
) {
	let route: CompletionRoute | undefined;
	let managed = false;
	let batch: Batch | undefined;
	let scheduled: ReturnType<typeof setImmediate> | undefined;
	const pending = new Set<Row>();
	const seen = new WeakSet<object>();

	function classify(owner: CompletionRoute, row: Row) {
		try {
			if (owner === route && row.guard.isLive()) return owner.inspect(row.guard);
		} catch { /* A retired runner cannot admit new work. */ }
		return "stale";
	}

	// Keep the original guard for the private reader. Only the ordinary
	// projection receives the extra branch fence, through first acceptance.
	function tracked(owner: CompletionRoute, rows: Row[]): Notice[] {
		return rows.map(row => ({
			content: row.content,
			guard: {
				key: row.guard.key, recheckOnDelivery: true,
				isLive: () => classify(owner, row) !== "stale",
			},
		}));
	}

	function changed() {
		if (scheduled || (!pending.size && !batch)) return;
		// Coalesce one burst. A later event, not an elapsed interval, is
		// required to revisit a blocked batch. Never await Pi from its hooks.
		scheduled = setImmediate(() => {
			scheduled = undefined;
			flush();
		});
	}

	function release(current: Batch) {
		if (batch !== current) return;
		batch = undefined;
		current.cancel?.();
	}

	async function start(owner: CompletionRoute, current: Batch) {
		const controller = current.start = new AbortController();
		const ticket = {};
		const { rows } = current;
		let lostMember = false;
		queued.track(ticket, tracked(owner, rows));
		try {
			const result = await owner.run(rows.map(row => row.guard), {
				customType: NOTICE_TYPE, display: false, details: ticket,
				content: rows.map(row => row.content).join("\n"),
			}, controller.signal);
			if (batch !== current) return;
			if (result === "unavailable" || result === "withdrawn") {
				for (const row of rows) {
					if (classify(owner, row) === "stale") lostMember = true;
					else pending.add(row);
				}
				return;
			}
			// A claim is a take, not a seal. Unknown is not a refusal. Neither
			// case permits re-enqueuing any of the submitted rows.
			if (result === "claimed" && pending.size) changed();
		} catch { /* Do not guess whether a private write reached the peer. */ }
		finally {
			release(current);
			// The mailbox change may already have flushed during preparation.
			// Recheck survivors and new arrivals once, never retry an unchanged batch.
			if (lostMember && pending.size) changed();
		}
	}

	function flush() {
		const owner = route;
		if (!owner) return;
		if (batch && !batch.start && batch.rows.some(row => classify(owner, row) === "stale")) {
			for (const row of batch.rows) pending.add(row);
			release(batch);
		}
		const active: Row[] = [];
		const idle: Row[] = [];
		const held = blocked();
		for (const row of pending) {
			const phase = classify(owner, row);
			if (phase === "stale") pending.delete(row);
			else if (!held && phase === "steer" && streaming()) {
				pending.delete(row);
				active.push(row);
			} else if (!held && phase === "idle") idle.push(row);
		}
		if (active.length) steer(tracked(owner, active));
		if (held || batch?.start) return;
		if (!batch && idle.length) {
			const next: Batch = { rows: idle, offered: false };
			batch = next;
			try {
				next.cancel = owner.reserve(idle.map(row => row.guard), () => {
					if (batch !== next) return;
					next.offered = true;
					changed();
				});
			} catch { /* No bare fallback on a failed reservation. */ }
			if (!next.cancel) {
				batch = undefined;
				return;
			}
			for (const row of idle) pending.delete(row);
		}
		if (batch?.offered && batch.rows.every(row => classify(owner, row) === "idle")) void start(owner, batch);
	}

	function clear() {
		if (scheduled) clearImmediate(scheduled);
		scheduled = undefined;
		pending.clear();
		if (batch) {
			batch.start?.abort();
			release(batch);
		}
	}

	return {
		connect(owner: CompletionRoute) {
			clear();
			managed = true;
			route = owner;
			return { changed, dispose() {
				if (route !== owner) return;
				route = undefined;
				clear();
			} };
		},
		accept(content: string, guard: SubagentNoticeGuard) {
			if (!managed) return false;
			if (!route || seen.has(guard)) return true;
			seen.add(guard);
			pending.add({ content, guard });
			if (streaming()) flush();
			else changed();
			return true;
		},
		clear, changed, flush,
	};
}
