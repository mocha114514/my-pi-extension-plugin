import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { decodeReport, reportBytes, reportPin, statReportPath, syncReportDirectory, withReportFile } from "./report-files.ts";

/** The owner may offer this optimization only while it can keep the original
 * transcript append-only until collection (including across reopen). */
export interface ReportTranscript {
	name: string;
	pin: string;
	minimumOffset: number;
}

/** The exact LF-terminated append observed by the worker, not a search for text. */
export interface ReportEntry {
	entryId: string;
	offset: number;
	bytes: number;
}

export interface ReportReference extends ReportEntry {
	digest: string;
}

function transcriptFile(slot: string, name: string, sessionId: string): string {
	if (!/^[a-zA-Z0-9._-]+\.jsonl$/.test(name) ||
		(name !== `${sessionId}.jsonl` && !name.endsWith(`_${sessionId}.jsonl`))) {
		throw new Error("Invalid report transcript name.");
	}
	return path.join(slot, name);
}

function checkHeader(fd: number, size: number, sessionId: string): void {
	const prefix = reportBytes(fd, 0, Math.min(size, 64 * 1024));
	const end = prefix.indexOf(10);
	if (end < 0) throw new Error("Incomplete report transcript header.");
	const header = JSON.parse(decodeReport(prefix.subarray(0, end)));
	if (header?.type !== "session" || header.version !== 3 || header.id !== sessionId) {
		throw new Error("Report transcript belongs to another session.");
	}
}

export function pinReportTranscript(slot: string, sessionId: string, file: string): ReportTranscript | undefined {
	try {
		const name = path.basename(file);
		if (transcriptFile(slot, name, sessionId) !== file) return;
		const pin = reportPin(statReportPath(file));
		return withReportFile(file, pin, false, (fd, size) => {
			checkHeader(fd, size, sessionId);
			return { name, pin, minimumOffset: size };
		});
	} catch {
		// An unprovable source is never a reason to lose a deliverable.
		return;
	}
}

/** Re-read only the pinned entry. Other messages may follow it, including a
 * torn tail from a subsequent task. Never take a pathname from a child frame. */
export function readReportEntry(
	slot: string,
	sessionId: string,
	transcript: ReportTranscript,
	entry: ReportEntry,
	truncated: boolean,
	publishing: boolean,
): { text: string; reference: ReportReference } {
	const file = transcriptFile(slot, transcript.name, sessionId);
	const { entryId, offset, bytes } = entry;
	if (typeof entryId !== "string" || !entryId || !Number.isSafeInteger(offset) || offset < transcript.minimumOffset ||
		!Number.isSafeInteger(bytes) || bytes < 2 || !Number.isSafeInteger(offset + bytes)) {
		throw new Error("Invalid report entry range.");
	}
	return withReportFile(file, transcript.pin, publishing, (fd, size) => {
		if (offset + bytes > size || reportBytes(fd, offset - 1, 1)[0] !== 10) throw new Error("Incomplete report entry.");
		checkHeader(fd, size, sessionId);
		if (publishing) {
			// Pi's synchronous append alone is not a durable handoff.
			fs.fsyncSync(fd);
			syncReportDirectory(slot);
		}
		const raw = reportBytes(fd, offset, bytes);
		if (raw.indexOf(10) !== raw.length - 1) throw new Error("Expected one complete report line.");
		const row = JSON.parse(decodeReport(raw));
		const message = row?.message;
		if (row?.type !== "message" || row.id !== entryId || message?.role !== "assistant" ||
			message.stopReason !== (truncated ? "length" : "stop") || !Array.isArray(message.content)) {
			throw new Error("Report entry does not match the terminal message.");
		}
		const parts: string[] = [];
		for (const block of message.content) {
			if (block?.type === "toolCall") throw new Error("Tool turns cannot be report references.");
			if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
		const digest = createHash("sha256").update(raw).digest("hex");
		return { text: parts.join("\n"), reference: { entryId, offset, bytes, digest } };
	});
}
