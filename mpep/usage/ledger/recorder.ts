import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	bucketKey,
	dateFormatter,
	isObject,
	rowBucket,
	validTotals,
} from "../data.ts";
import { errorCode, validOwner } from "../storage.ts";
import type {
	Bucket,
	Owner,
	PriceEndpoint,
	SourceHeader,
	SourceSnapshot,
	UsageRow,
} from "../types.ts";
import { fields, sourceIdPattern } from "../types.ts";

/** The row may already be present. Never replay it, even through another recorder. */
export class UncertainUsageWrite extends AggregateError {
	constructor(id: string, failures: unknown[]) {
		super(failures, `Uncertain usage write (${id}): ${failures.map(String).join("; ")}`);
		this.name = "UncertainUsageWrite";
	}
}

/** A complete JSON line can still belong to a failed sync. Keep the original for inspection. */
export function quarantinePath(source: string): string {
	return `${source}.uncertain`;
}

/** Truncation does not rewind the handle's current position. Always start the
 * next row at the last synced boundary, including after a partial write. */
async function writeRow(handle: FileHandle, data: Buffer, offset: number): Promise<void> {
	let written = 0;
	while (written < data.length) {
		const { bytesWritten } = await handle.write(data, written, data.length - written, offset + written);
		if (bytesWritten === 0) throw new Error("Usage write made no progress");
		written += bytesWritten;
	}
}

// The source name advertises the publication rule even when there is no
// quarantine file. It stays inside the legacy source ID grammar and directory.
const syncedPrefix = "lf1-";
const newline = Buffer.from("\n");

export function usesSyncedRows(id: string): boolean {
	return id.startsWith(syncedPrefix);
}

export class Recorder {
	readonly id: string;
	readonly path: string;
	private handle: FileHandle | undefined;
	private queue = Promise.resolve();
	private ended = false;
	private header: SourceHeader;
	private offset = 0;
	private failure?: UncertainUsageWrite;

	constructor(
		root: string,
		owner: Owner,
		id = `${syncedPrefix}${Date.now()}-${randomUUID()}`,
		notify?: PriceEndpoint,
	) {
		if (!sourceIdPattern.test(id)) throw new Error("Invalid source ID");
		this.id = id;
		this.path = join(root, "now", `${id}.jsonl`);
		this.header = {
			type: "header",
			version: 1,
			id,
			owner,
			...(notify ? { notify } : {}),
		};
	}

	async start(): Promise<void> {
		if (this.failure) throw this.failure;
		await mkdir(join(this.path, ".."), { recursive: true });
		// Windows append-only handles cannot truncate a failed row. This file
		// still has exactly one writer, created exclusively and serialized below.
		this.handle = await open(this.path, "wx");
		const data = Buffer.from(`${JSON.stringify(this.header)}\n`);
		try {
			await this.handle.writeFile(data);
			await this.handle.sync();
		} catch (error) {
			await this.handle.close();
			this.handle = undefined;
			throw error;
		}
		this.offset = data.length;
	}

	private async quarantine(...failures: unknown[]): Promise<never> {
		try {
			// Never rewind an ambiguous tail. The sidecar still names the last
			// fully acknowledged boundary for inspection and dead-owner cleanup.
			await writeFile(quarantinePath(this.path), String(this.offset), { flag: "wx" });
		} catch (markerError) {
			failures.push(markerError);
		}
		this.failure = new UncertainUsageWrite(this.id, failures);
		throw this.failure;
	}

	append(row: UsageRow): Promise<void> {
		if (this.ended) return Promise.reject(new Error("Recorder is closed"));
		if (!validTotals(row) || !Number.isFinite(row.timestamp))
			return Promise.reject(new Error("Invalid usage"));
		const operation = this.queue.then(async () => {
			// Check inside the queue: later rows may already be waiting when rollback fails.
			// They have not been attempted, so do not classify them as uncertain too.
			if (this.failure) throw new Error("Usage recorder is quarantined", { cause: this.failure });
			if (!this.handle) throw new Error("Recorder not started");
			// A single writer owns this source. JSON.stringify escapes embedded LFs,
			// so even old readers cannot accept this row while it is still retryable.
			const body = Buffer.from(JSON.stringify(row));
			try {
				await writeRow(this.handle, body, this.offset);
				await this.handle.sync();
			} catch (error) {
				try {
					await this.handle.truncate(this.offset);
					await this.handle.sync();
				} catch (rollbackError) {
					return this.quarantine(error, rollbackError);
				}
				throw error;
			}

			// Publish the confirmed body with one byte. From this point on a peer
			// may have billed it, even if writing the LF or syncing it reports an
			// error. Never truncate or replay across this boundary.
			try {
				await writeRow(this.handle, newline, this.offset + body.length);
				await this.handle.sync();
			} catch (error) {
				return this.quarantine(error);
			}
			this.offset += body.length + newline.length;
		});
		this.queue = operation.catch(() => {});
		return operation;
	}

	async flush(): Promise<void> {
		await this.queue;
		if (this.failure) throw this.failure;
	}

	async close(): Promise<void> {
		this.ended = true;
		await this.queue;
		await this.handle?.close();
		this.handle = undefined;
	}
}

export class InvalidSource extends Error {}

const maxLineBytes = 1048576;

/** Locate a published LF before parsing. A concurrent rollback only changes
 * bytes beyond that position. A short read can mean the unconfirmed tail
 * disappeared after stat; defer instead of permanently invalidating the source. */
async function publishedEnd(handle: FileHandle, size: number): Promise<number | undefined> {
	const tail = Buffer.alloc(Math.min(4096, size));
	let end = size;
	while (end > 0 && size - end <= maxLineBytes) {
		const length = Math.min(tail.length, end);
		end -= length;
		const { bytesRead } = await handle.read(tail, 0, length, end);
		if (bytesRead !== length) return undefined;
		const last = tail.subarray(0, length).lastIndexOf(10);
		if (last !== -1) return end + last + 1;
	}
	return undefined;
}

export async function readSnapshot(
	root: string,
	id: string,
	timeZone: string,
	// The scanner may have already captured a shorter, confirmed byte boundary.
	readThrough?: number,
): Promise<SourceSnapshot | undefined> {
	if (!sourceIdPattern.test(id)) throw new Error("Invalid source ID");
	const file = join(root, "now", `${id}.jsonl`);
	let handle: FileHandle;
	try {
		handle = await open(file, "r");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		const limit = readThrough ?? (await handle.stat()).size;
		const size = usesSyncedRows(id) ? await publishedEnd(handle, limit) : limit;
		if (size === undefined) return undefined;
		const formatter = dateFormatter(timeZone);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const totals = new Map<string, Bucket>();
		let header: SourceHeader | undefined;
		let pending = Buffer.alloc(0);
		let position = 0;
		let endOffset = 0;
		while (position < size) {
			const buffer = Buffer.alloc(Math.min(65536, size - position));
			const { bytesRead } = await handle.read(
				buffer,
				0,
				buffer.length,
				position,
			);
			if (!bytesRead) throw new InvalidSource("Source truncated while reading");
			position += bytesRead;
			pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
			let start = 0;
			for (
				let newline = pending.indexOf(10, start);
				newline !== -1;
				newline = pending.indexOf(10, start)
			) {
				const line = pending.subarray(start, newline);
				let value: unknown;
				try {
					value = JSON.parse(decoder.decode(line));
				} catch {
					throw new InvalidSource("Invalid complete source line");
				}
				if (!header) {
					if (
						!isObject(value) ||
						value.type !== "header" ||
						value.version !== 1 ||
						value.id !== id ||
						!validOwner(value.owner)
					) {
						throw new InvalidSource("Invalid source header");
					}
					header = value as unknown as SourceHeader;
				} else {
					if (
						!isObject(value) ||
						value.type !== "usage" ||
						!validTotals(value) ||
						typeof value.timestamp !== "number" ||
						!Number.isFinite(value.timestamp) ||
						!["kind", "provider", "model"].every(
							(key) => typeof value[key] === "string",
						)
					)
						throw new InvalidSource("Invalid usage row");
					const bucket = rowBucket(value as unknown as UsageRow, formatter);
					const key = bucketKey(bucket);
					const previous = totals.get(key);
					if (!previous) totals.set(key, bucket);
					else for (const field of fields) previous[field] += bucket[field];
				}
				endOffset += newline + 1 - start;
				start = newline + 1;
			}
			pending = Buffer.from(pending.subarray(start));
			if (pending.length > maxLineBytes)
				throw new InvalidSource("Source line exceeds 1 MiB");
			await setImmediate();
		}
		if (!header) return undefined;
		return { id, owner: header.owner, endOffset, totals: [...totals.values()] };
	} finally {
		await handle.close();
	}
}

export async function sourceExists(root: string, id: string): Promise<boolean> {
	if (!sourceIdPattern.test(id)) throw new Error("Invalid source ID");
	try {
		await stat(join(root, "now", `${id}.jsonl`));
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}
