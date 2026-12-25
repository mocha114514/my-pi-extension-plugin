import {
	getAgentDir,
	SessionManager,
	type ExtensionContext,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { open, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { bucketKey, dateFormatter, isLocalPricingApi, isObject, rowBucket } from "./data.ts";
import { UncertainUsageWrite } from "./ledger/recorder.ts";
import { errorCode } from "./storage.ts";
import type { Bucket, UsageRow } from "./types.ts";
import { fields } from "./types.ts";

const SESSION_KIND_PREFIX = "session:";
// Keep the original bucket schema. Older assistant rows, provider aliases and
// standalone charges do not prove which chat catalog entry priced the request.
const CHAT_KIND_PREFIX = "assistant:chat:";
type SessionReader = ExtensionContext["sessionManager"];

export function isModelUsage(kind: string): boolean {
	return kind === "assistant" || kind.startsWith(CHAT_KIND_PREFIX) || kind.startsWith(SESSION_KIND_PREFIX);
}

export function pricingApi(kind: string): string | undefined {
	if (!kind.startsWith(CHAT_KIND_PREFIX)) return undefined;
	const api = kind.slice(CHAT_KIND_PREFIX.length);
	return isLocalPricingApi(api) ? api : undefined;
}

export function makeUsageRow(
	usage: unknown,
	kind: string,
	provider: string,
	model: string,
	timestamp: number,
): UsageRow | undefined {
	if (!isObject(usage)) return undefined;
	const numeric = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
	return {
		type: "usage",
		timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
		kind,
		provider,
		model,
		calls: 1,
		input: numeric(usage.input),
		output: numeric(usage.output),
		cacheRead: numeric(usage.cacheRead),
		cacheWrite: numeric(usage.cacheWrite),
		cost: numeric(isObject(usage.cost) ? usage.cost.total : 0),
	};
}

interface SessionSample {
	key: string;
	row: UsageRow;
	standalone: boolean;
}

// Branching may re-chain parentId around labels, but preserves both fields.
function entryKey(id: string, timestamp: string): string {
	return JSON.stringify([id, timestamp]);
}

export function sessionUsageSample(entry: unknown): SessionSample | undefined {
	if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.timestamp !== "string") return undefined;

	const timestamp = Date.parse(entry.timestamp);
	if (!Number.isFinite(timestamp)) return undefined;
	let row: UsageRow | undefined;
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (!isObject(message)) return undefined;
			const time = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
				? message.timestamp : timestamp;
			if (message.role === "assistant" && typeof message.provider === "string" && typeof message.model === "string") {
				const model = typeof message.responseModel === "string" ? message.responseModel : message.model;
				// Pi groups by the concrete response, but may price the requested alias instead.
				// Only a direct, catalog-priced chat request provides an unambiguous edit target.
				const direct = model === message.model && isLocalPricingApi(message.api) &&
					isObject(message.usage) && isObject(message.usage.cost) &&
					message.usage.cost.totalFromProvider !== true;
				const kind = direct ? CHAT_KIND_PREFIX + message.api : "assistant";
				row = makeUsageRow(message.usage, kind, message.provider, model, time);
			} else if (message.role === "toolResult") {
				row = makeUsageRow(message.usage, "tool", "Tools", "summaries", time);
			}
			break;
		}
		case "usage":
			if (typeof entry.kind === "string" && typeof entry.provider === "string" && typeof entry.model === "string") {
				row = makeUsageRow(entry.usage, `${SESSION_KIND_PREFIX}${entry.kind}`, entry.provider, entry.model, timestamp);
			}
			break;
		case "compaction":
		case "branch_summary":
			row = makeUsageRow(entry.usage, entry.type === "compaction" ? "compaction" : "branch", "Tools", "summaries", timestamp);
			break;
	}

	return row ? { key: entryKey(entry.id, entry.timestamp), row, standalone: entry.type === "usage" } : undefined;
}

type Entries = ReturnType<SessionReader["getEntries"]>;
type Append = (row: UsageRow) => Promise<void>;
type TurnEntries = Pick<TurnEndEvent, "messageEntryId" | "toolResultEntryIds">;

interface RecordingState {
	sessionId: string;
	file: string | undefined;
	seen: Set<string>;
	// Neither committed nor retryable. Keep the fence across a recorder reload.
	uncertain?: Map<string, UncertainUsageWrite>;
	// getEntries() returns the entire append-only log, not the path to the leaf.
	// The tail guards the cursor; a branch change can move the leaf arbitrarily.
	cursor?: { length: number; tail: Entries[number] | undefined };
	lastLeaf?: Entries[number];
	idleTicks: number;
	// Keep uncommitted rows, not a full session snapshot per queued event.
	buffer: Map<string, UsageRow>;
	// Present only on the last drain, including an in-memory session's shutdown.
	retirement?: Entries;
	queue: Promise<void>;
	scheduled?: Promise<void>;
	writing: boolean;
}

const SAMPLE_STATE = Symbol.for("mpep.usage.recorded-entries");
const FORK_USAGE = Symbol.for("mpep.usage.fork-entries");
const state = globalThis as typeof globalThis & {
	[SAMPLE_STATE]?: WeakMap<SessionReader, RecordingState>;
	[FORK_USAGE]?: Map<string, Set<string>>;
};
// Reload replaces the recorder, not the session manager or its successfully recorded IDs.
const recordedByManager = state[SAMPLE_STATE] ??= new WeakMap();
// A persisted fork replaces both the manager and the extension instance. Pass
// only entry identities through the destination path supplied by Pi, never a
// parent file handle, message or usage payload.
const forkUsage = state[FORK_USAGE] ??= new Map<string, Set<string>>();

function recordingState(manager: SessionReader, fork = false): RecordingState {
	const existing: RecordingState | undefined = recordedByManager.get(manager);
	const sessionId = manager.getSessionId();
	const file = manager.getSessionFile();
	if (existing && existing.sessionId === sessionId && existing.file === file) return existing;

	// Pi forks an in-memory session in place, copying entries with their original
	// identities. A fresh session on the same manager must not inherit that fence.
	// Older installations sharing this symbol stored only seen and queue.
	const legacy = existing && existing.sessionId === undefined;
	const inheritedState = existing && (legacy || (fork && !file && !existing.file)) ? existing : undefined;
	const seen = new Set(inheritedState?.seen);
	// The existing ledger has no per-entry IDs. Do not backfill old file-backed
	// messages or summaries on resume/fork: some were already charged by older versions.
	if (file && !legacy) {
		const inherited = fork ? forkUsage.get(file) : undefined;
		if (fork) forkUsage.delete(file);
		for (const entry of manager.getEntries()) {
			const sample = sessionUsageSample(entry);
			if (!sample) continue;
			if (sample.standalone) {
				// Earlier session_start handlers can append usage even in the same
				// millisecond as a copied entry. An empty handoff means none were
				// inherited. Without an outgoing recorder, retain the old duplicate
				// guard rather than guessing by time or reading a parent file.
				if (!fork || (inherited && !inherited.has(sample.key))) continue;
			}
			seen.add(sample.key);
		}
	}
	const initial: RecordingState = {
		sessionId,
		file,
		seen,
		uncertain: inheritedState?.uncertain && new Map(inheritedState.uncertain),
		idleTicks: 0,
		buffer: new Map(),
		queue: existing?.queue ?? Promise.resolve(),
		writing: false,
	};
	recordedByManager.set(manager, initial);
	return initial;
}

/**
 * Pi allocates the path before its first write. A later prompt flushes all entries,
 * so a reload or a normal sample must not move those charges to the ledger.
 * A missing file after a conversation is not evidence of a never-flushed session.
 */
async function hasUnflushedUsage(file: string, entries: Entries): Promise<boolean> {
	if (!entries.some(entry => entry.type === "usage")) return false;
	if (entries.some(entry => entry.type === "message" &&
		(entry.message.role === "user" || entry.message.role === "assistant"))) return false;
	try {
		await stat(file);
		return false;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return true;
		throw error;
	}
}

function bufferEntry(state: RecordingState, entry: Entries[number]): void {
	if (state.file && entry.type === "usage") return;
	const sample = sessionUsageSample(entry);
	if (sample && !state.seen.has(sample.key) && !state.uncertain?.has(sample.key)) {
		state.buffer.set(sample.key, sample.row);
	}
}

async function drain(
	state: RecordingState,
	append: Append,
	retirement: Entries | undefined,
): Promise<void> {
	async function persist(key: string, row: UsageRow): Promise<void> {
		if (state.seen.has(key) || state.uncertain?.has(key)) return;
		try {
			await append(row);
		} catch (error) {
			if (error instanceof UncertainUsageWrite) {
				(state.uncertain ??= new Map()).set(key, error);
				state.buffer.delete(key);
			}
			throw error;
		}
		state.seen.add(key);
		state.buffer.delete(key);
	}

	// Snapshot only pending rows. A confirmed rollback leaves the row buffered.
	for (const [key, row] of [...state.buffer]) await persist(key, row);

	// File-backed standalone charges normally belong to history. Revisit
	// the entire retirement snapshot, including rows behind the cursor.
	if (!retirement || !state.file || !(await hasUnflushedUsage(state.file, retirement))) return;
	for (const entry of retirement) {
		if (entry.type !== "usage") continue;
		const sample = sessionUsageSample(entry);
		if (sample) await persist(sample.key, sample.row);
	}
}

/** A burst can schedule at most one more drain behind the running one. */
function scheduleWrite(state: RecordingState, append: Append): Promise<void> {
	if (state.scheduled) return state.scheduled;
	const operation = state.queue.then(async () => {
		state.scheduled = undefined;
		state.writing = true;
		const retirement = state.retirement;
		state.retirement = undefined;
		try {
			await drain(state, append, retirement);
		} catch (error) {
			if (!retirement || error instanceof UncertainUsageWrite) throw error;
			// There is no next sample on shutdown. Retry once from the captured
			// snapshot, never by rereading a manager that may have been reused.
			await drain(state, append, retirement);
		} finally {
			state.writing = false;
		}
	});
	state.scheduled = operation;
	state.queue = operation.catch(() => {});
	return operation;
}

/** Account from finalized session entries, never from an event's provisional payload. */
export class SessionUsageRecorder {
	/** Publish only on actual fork shutdown: a before-fork handler can cancel. */
	handoffFork(manager: SessionReader, entryId: string, destination: string): void {
		// Pi copies getBranch(entryId) for "at". "before" excludes just the
		// selected user message, so the standalone usage set is identical.
		const keys = new Set<string>();
		for (const entry of manager.getBranch(entryId)) {
			if (entry.type === "usage") keys.add(entryKey(entry.id, entry.timestamp));
		}
		forkUsage.set(destination, keys);
	}

	observe(manager: SessionReader, fork = false): void {
		// A reload keeps committed identities and failed rows but rechecks the log.
		recordingState(manager, fork).cursor = undefined;
	}

	/** A fresh writer can service unrelated rows, but not certify a partial report. */
	assertComplete(manager: SessionReader): void {
		const uncertain = recordedByManager.get(manager)?.uncertain;
		if (uncertain?.size) throw uncertain.values().next().value;
	}

	/** Only the idle timer may skip a snapshot. An append followed by navigation
	 * can restore the same leaf, so periodically reconcile even when it is stable. */
	shouldPoll(manager: SessionReader): boolean {
		const state = recordingState(manager);
		if (state.scheduled || state.writing) return false;
		if (state.buffer.size || !state.cursor || manager.getLeafEntry() !== state.lastLeaf) return true;
		return ++state.idleTicks >= 30;
	}

	/** Persist the known turn immediately without copying the log per tool step.
	 * This must not advance the log cursor: unrelated and boundary-draft entries
	 * are reconciled by settlement, navigation, reports and shutdown. */
	recordTurn(manager: SessionReader, append: Append, turn: TurnEntries): Promise<void> {
		const state = recordingState(manager);
		for (const id of [turn.messageEntryId, ...turn.toolResultEntryIds]) {
			const entry = manager.getEntry(id);
			if (!entry) return this.record(manager, append);
			bufferEntry(state, entry);
		}
		return scheduleWrite(state, append);
	}

	record(manager: SessionReader, append: Append, retiring = false): Promise<void> {
		const state = recordingState(manager);
		// Snapshot before yielding: Pi may invalidate the context or reuse the
		// manager for an in-memory fork after shutdown. Never walk just the branch.
		const entries = manager.getEntries();
		const cursor = state.cursor;
		const continuous = cursor && entries.length >= cursor.length &&
			entries[cursor.length - 1] === cursor.tail;
		const from = continuous && !retiring ? cursor.length : 0;
		for (let i = from; i < entries.length; i++) bufferEntry(state, entries[i]);
		state.cursor = { length: entries.length, tail: entries.at(-1) };
		state.lastLeaf = manager.getLeafEntry();
		state.idleTicks = 0;
		if (retiring) state.retirement = entries;
		return scheduleWrite(state, append);
	}
}

interface CachedUsage {
	stamp: string;
	samples: SessionSample[];
}

/** Read Pi's persisted standalone usage separately from the extension's event ledger. */
export class SessionUsageHistory {
	private cache = new Map<string, CachedUsage>();

	async collect(manager: SessionReader, timeZone: string, signal?: AbortSignal): Promise<Bucket[]> {
		// Shutdown may have started while the report was still committing the ledger.
		signal?.throwIfAborted();
		const active = manager.getSessionFile();
		const sessionDir = manager.getSessionDir();
		const defaultRoot = resolve(getAgentDir(), "sessions");
		const lists = await Promise.all([
			SessionManager.listAll(undefined, signal),
			sessionDir && dirname(resolve(sessionDir)) !== defaultRoot
				? SessionManager.listAll(sessionDir, undefined, signal)
				: [],
		]);
		signal?.throwIfAborted();
		const files = new Set(lists.flat().map(({ path }) => resolve(path)));
		if (active) files.add(resolve(active));

		// Reuse unchanged entries, but publish additions and evictions together. A
		// cancelled scan must not replace even part of the previous complete cache.
		const nextCache = new Map<string, CachedUsage>();

		const formatter = dateFormatter(timeZone);
		const seen = new Set<string>();
		const totals = new Map<string, Bucket>();
		const add = ({ key, row }: SessionSample) => {
			if (seen.has(key)) return;
			seen.add(key);
			const bucket = rowBucket(row, formatter);
			const group = bucketKey(bucket);
			const prior = totals.get(group);
			if (prior) for (const field of fields) prior[field] += bucket[field];
			else totals.set(group, bucket);
		};

		for (const file of files) {
			const result = await this.read(file, signal);
			signal?.throwIfAborted();
			if (!result) continue;
			nextCache.set(file, result);
			for (const sample of result.samples) add(sample);
		}
		// A file-backed Pi session may not have flushed its first conversation yet.
		// --no-session has no Pi file and is recorded by the normal event ledger instead.
		if (active) {
			for (const entry of manager.getEntries()) {
				// All other kinds are already owned by the event ledger.
				if (entry.type !== "usage") continue;
				const sample = sessionUsageSample(entry);
				if (sample) add(sample);
			}
		}
		signal?.throwIfAborted();
		this.cache = nextCache;
		return [...totals.values()];
	}

	private async read(file: string, signal?: AbortSignal): Promise<CachedUsage | undefined> {
		try {
			const handle = await open(file, "r");
			try {
				signal?.throwIfAborted();
				const { dev, ino, size, mtimeMs, ctimeMs } = await handle.stat();
				signal?.throwIfAborted();
				const stamp = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
				const cached = this.cache.get(file);
				if (cached?.stamp === stamp) return cached;

				const samples: SessionSample[] = [];
				// Like Pi's listAll, check between lines rather than aborting a stream
				// after readline may already have detached its error handler.
				for await (const line of handle.readLines()) {
					signal?.throwIfAborted();
					if (!/"type"\s*:\s*"usage"/.test(line)) continue;
					let value: unknown;
					try { value = JSON.parse(line); } catch { continue; }
					const sample = sessionUsageSample(value);
					// The prefilter can also match nested tool details. Only top-level usage belongs here.
					if (sample?.standalone) samples.push(sample);
				}
				return { stamp, samples };
			} finally {
				await handle.close();
			}
		} catch (error) {
			if (errorCode(error) !== "ENOENT") throw error;
			return undefined;
		}
	}
}
