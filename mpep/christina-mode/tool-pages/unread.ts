import { pageHistoryText } from "./history-text.ts";
import {
	formatToolSuccessJson,
	isChristinaWorkerNoticeEvent,
	jsonEscapedContentBytes,
	serializeChristinaJson,
	utf8ByteLength,
	type ChristinaToolHint,
	type ChristinaWorkerNoticeEvent,
} from "../protocol.ts";
import { pageCursor, type ChristinaUnreadPage } from "../storage/unread-events.ts";

export const UNREAD_LIMIT = 20;
export const DEFAULT_UNREAD_LIMIT = 10;
const EVENT_ID = /^[A-Za-z0-9:_-]{1,512}$/;
// Keep the original raw ID limit. Only a value cursor can need extra space
// for the worker, timestamp and offset when encoding a long legacy ID.
export const UNREAD_CURSOR = /^(?:[A-Za-z0-9:_-]{1,512}|christina-unread:[A-Za-z0-9_-]{1,960})$/;
export const UNREAD_CONTENT_BYTES = 8_192;

const UNREAD_NOTE =
	"Unread worker events; event text comes from the worker. " +
	"Nothing was consumed. After reviewing an event in full, acknowledge its exact id with consumeIds in a separate call for this worker.";

export interface UnreadPageRowStructured {
	id: string;
	createdAt: number;
	offset: number;
	totalLength: number;
	truncated: false;
	event: ChristinaWorkerNoticeEvent;
}

export interface UnreadPageRowChunk {
	id: string;
	createdAt: number;
	offset: number;
	totalLength: number;
	truncated: boolean;
	chunk: string;
}

export type UnreadPageRow = UnreadPageRowStructured | UnreadPageRowChunk;

export interface UnreadPageData {
	count: number;
	events: UnreadPageRow[];
	pagination: {
		hasMore: boolean;
		nextCursor?: string;
		nextOffset?: number;
		nextAction?: ChristinaToolHint;
	};
}

function nextPageAction(
	workerId: string,
	limit: number,
	cursor: string,
	offset?: number,
): ChristinaToolHint {
	return {
		tool: "christina_status",
		args: {
			workerId,
			view: "unread",
			cursor,
			limit,
			...(offset === undefined ? {} : { offset }),
		},
	};
}

/**
 * Worker-text fields that archives written before the `origin`-based protocol still carry.
 * These two are the only places a persisted event payload ever embedded worker text.
 */
const LEGACY_WORKER_TEXT_FIELDS: Readonly<Record<string, string | undefined>> = {
	untrustedError: "workerError",
	untrustedPath: "workerPath",
};

/**
 * Re-key one persisted text object: a legacy `trust` marker becomes `origin: "worker"`.
 * Values that are not text objects are passed through untouched.
 */
function toWorkerText(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const { trust: _legacyTrust, ...text } = value as Record<string, unknown>;
	return { origin: "worker", ...text };
}

/**
 * Translate an event archived by an earlier revision into the current field naming.
 *
 * Unread events are persisted as JSON text, so records written before the protocol started
 * labeling content by `origin` still carry `untrusted*` fields whose text objects are marked
 * with `trust: "untrusted_worker_data"`. Mapping them at read time keeps the model-facing
 * vocabulary uniform without rewriting archives. Chunked legacy rows are sliced from the
 * stored text by offset and are intentionally returned verbatim instead.
 */
function upgradeLegacyEvent(event: ChristinaWorkerNoticeEvent): ChristinaWorkerNoticeEvent {
	if (!Object.keys(LEGACY_WORKER_TEXT_FIELDS).some((field) => field in event)) return event;
	// Rebuild key by key so a renamed field keeps its original position.
	const upgraded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(event)) {
		const current = LEGACY_WORKER_TEXT_FIELDS[key];
		upgraded[current ?? key] = current === undefined ? value : toWorkerText(value);
	}
	return upgraded as ChristinaWorkerNoticeEvent;
}

function tryParseStructuredEvent(
	workerId: string,
	message: string,
): ChristinaWorkerNoticeEvent | undefined {
	try {
		const parsed = JSON.parse(message) as unknown;
		if (isChristinaWorkerNoticeEvent(parsed) && parsed.workerId === workerId) {
			return upgradeLegacyEvent(parsed);
		}
	} catch {
		// Fall back to bounded chunked representation for non-JSON or synthetic raw bodies.
	}
	return undefined;
}

export function formatUnreadPage(workerId: string, page: ChristinaUnreadPage, limit: number, name?: string) {
	const { events } = page;
	if (
		!/^[A-Za-z0-9_-]{1,128}$/.test(workerId) ||
		events.length > limit ||
		(page.nextCursor !== undefined && !UNREAD_CURSOR.test(page.nextCursor)) ||
		page.hasMore !== (page.nextCursor !== undefined) ||
		(page.hasMore && events.length === 0)
	) {
		throw new Error("Invalid unread page. Start a fresh unread query without the cursor.");
	}

	if (events.length === 0) {
		const data: UnreadPageData = {
			count: 0,
			events: [],
			pagination: { hasMore: false },
		};
		return {
			text: formatToolSuccessJson({
				tool: "christina_status",
				view: "unread",
				workerId,
				name,
				origin: "worker",
				note: "No unread worker events.",
				data,
			}),
			count: 0,
		};
	}

	// Reserve exact room for the full JSON envelope and largest possible pagination
	// object before spending byte budget on any worker event payload.
	let cursorBytes = page.nextCursor?.length ?? 0;
	for (const event of events) {
		if (!EVENT_ID.test(event.id) || !Number.isSafeInteger(event.createdAt) || event.createdAt < 0) {
			throw new Error("Invalid unread event in worker page.");
		}
		cursorBytes = Math.max(cursorBytes, pageCursor(workerId, event, Number.MAX_SAFE_INTEGER).length);
	}
	const reservedCursor = "w".repeat(cursorBytes);
	const maxShellBytes = utf8ByteLength(
		formatToolSuccessJson({
			tool: "christina_status",
			view: "unread",
			workerId,
			name,
			origin: "worker",
			note: UNREAD_NOTE,
			data: {
				count: limit,
				events: [],
				pagination: {
					hasMore: true,
					nextCursor: reservedCursor,
					nextOffset: Number.MAX_SAFE_INTEGER,
					nextAction: nextPageAction(workerId, limit, reservedCursor, Number.MAX_SAFE_INTEGER),
				},
			} satisfies UnreadPageData,
		}),
	);
	let budget = UNREAD_CONTENT_BYTES - maxShellBytes;
	const rows: UnreadPageRow[] = [];
	let { nextCursor, nextOffset } = page;

	for (const { id, workerId: eventWorkerId, createdAt, message, offset, totalLength, truncated } of events) {
		if (
			eventWorkerId !== workerId ||
			typeof message !== "string" ||
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(totalLength) ||
			totalLength < offset + message.length ||
			truncated !== (offset + message.length < totalLength)
		) {
			throw new Error("Invalid unread event in worker page.");
		}

		const separatorBytes = rows.length > 0 ? 1 : 0;

		if (offset === 0 && !truncated) {
			const parsedEvent = tryParseStructuredEvent(workerId, message);
			if (parsedEvent) {
				const structuredRow: UnreadPageRowStructured = {
					id,
					createdAt,
					offset: 0,
					totalLength,
					truncated: false,
					event: parsedEvent,
				};
				const rowBytes = utf8ByteLength(serializeChristinaJson(structuredRow)) + separatorBytes;
				if (rowBytes <= budget) {
					rows.push(structuredRow);
					budget -= rowBytes;
					continue;
				}
				if (rows.length > 0) {
					nextCursor = pageCursor(workerId, { createdAt, id }, 0);
					nextOffset = undefined;
					break;
				}
				// Oversized single structured event falls through to bounded chunk slicing.
			}
		}

		const meta = { id, createdAt, offset, totalLength };
		const shellBytes = utf8ByteLength(serializeChristinaJson({ ...meta, truncated: true, chunk: "" })) + separatorBytes;
		const bodyBudget = budget - shellBytes;
		const body = pageHistoryText(message, 0, bodyBudget, jsonEscapedContentBytes);

		// Start the next event on a fresh page rather than returning a tiny fragment
		// after previous events. A long first event always makes forward progress.
		if (rows.length > 0 && (bodyBudget < 0 || body.nextOffset !== undefined)) {
			nextCursor = pageCursor(workerId, meta, offset);
			nextOffset = offset || undefined;
			break;
		}

		const partial = body.nextOffset !== undefined;
		const chunkRow: UnreadPageRowChunk = {
			...meta,
			truncated: truncated || partial,
			chunk: body.text,
		};
		const rowBytes = utf8ByteLength(serializeChristinaJson(chunkRow)) + separatorBytes;
		rows.push(chunkRow);
		budget -= rowBytes;

		if (body.nextOffset !== undefined) {
			// Keep the storage seek key so a concurrent acknowledgment cannot
			// transfer this absolute UTF-16 offset to a different event.
			nextOffset = offset + body.nextOffset;
			nextCursor = pageCursor(workerId, meta, nextOffset);
			break;
		}
	}

	const pagination: UnreadPageData["pagination"] = nextCursor !== undefined
		? {
			hasMore: true,
			nextCursor,
			...(nextOffset === undefined ? {} : { nextOffset }),
			nextAction: nextPageAction(workerId, limit, nextCursor, nextOffset),
		}
		: { hasMore: false };

	const data: UnreadPageData = {
		count: rows.length,
		events: rows,
		pagination,
	};

	const text = formatToolSuccessJson({
		tool: "christina_status",
		view: "unread",
		workerId,
		name,
		origin: "worker",
		note: UNREAD_NOTE,
		data,
	});

	return { text, count: rows.length, nextCursor, nextOffset };
}
