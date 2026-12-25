// Ring buffer holding captured stderr log entries across the current session.

import { StringDecoder } from "node:string_decoder";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export interface StderrLogEntry {
	id: number;
	timestamp: number;
	timeStr: string;
	raw: string;
	plain: string;
}

const MAX_BUFFER_LINES = 1000;

function formatTimestamp(timeMs: number): string {
	const date = new Date(timeMs);
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	const ss = String(date.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

export class StderrLogBuffer {
	private readonly entries: StderrLogEntry[] = [];
	private nextId = 1;
	private readonly listeners = new Set<(addedCount: number) => void>();
	private decoder?: StringDecoder;
	private afterCR = false;
	private openLine?: StderrLogEntry;
	private pendingEscape?: { prefix: string; suffix: string };

	/** Publish partial lines immediately. Only the first fragment counts as a new log. */
	append(chunk: string | Uint8Array): number {
		if (!chunk.length) return 0;
		const text = this.decode(chunk);
		if (!text) return 0;

		// A CR already ended its line, even if the matching LF arrives in another write.
		let start = this.afterCR && text.startsWith("\n") ? 1 : 0;
		this.afterCR = text.endsWith("\r");
		if (start === text.length) return 0;

		// Count the entire batch, but retain only the last window of line starts.
		// No splitting, ANSI stripping or entry construction for discarded lines.
		const starts: number[] = [];
		const breaks = /\r\n?|\n/g;
		breaks.lastIndex = start;
		let count = 0;
		while (start < text.length) {
			starts[count % MAX_BUFFER_LINES] = start;
			count++;
			if (!breaks.test(text)) break;
			start = breaks.lastIndex;
		}

		const continued = this.openLine ? 1 : 0;
		const added = count - continued;
		const firstId = this.nextId - continued;
		this.nextId += added;
		const overflow = this.entries.length + added - MAX_BUFFER_LINES;
		if (overflow > 0) this.entries.splice(0, overflow);

		const now = Date.now();
		const timeStr = added ? formatTimestamp(now) : "";
		for (let i = Math.max(0, count - MAX_BUFFER_LINES); i < count; i++) {
			const from = starts[i % MAX_BUFFER_LINES];
			let end = i + 1 === count ? text.length : starts[(i + 1) % MAX_BUFFER_LINES];
			if (text[end - 1] === "\n") end--;
			if (text[end - 1] === "\r") end--;

			let entry = i === 0 ? this.openLine : undefined;
			if (!entry) {
				entry = { id: firstId + i, timestamp: now, timeStr, raw: "", plain: "" };
				this.entries.push(entry);
			}
			this.appendFragment(entry, text.slice(from, end), end === text.length);
		}

		// A continuation still changes the visible row in an open modal.
		for (const listener of this.listeners) {
			try {
				listener(added);
			} catch {
				// Ignore listener exceptions
			}
		}
		return added;
	}

	private appendFragment(entry: StderrLogEntry, fragment: string, remainsOpen: boolean): void {
		// Revisit only an unfinished terminal sequence, not the full growing line.
		// Keep the stable prefix separately so repeated split colors need no copying.
		const pending = entry === this.openLine ? this.pendingEscape : undefined;
		const prefix = pending?.prefix ?? entry.plain;
		const plain = stripTerminalSequences((pending?.suffix ?? "") + fragment);
		entry.raw += fragment;
		entry.plain = prefix + plain;
		this.openLine = remainsOpen ? entry : undefined;
		this.pendingEscape = undefined;

		// Only incomplete CSI/OSC/APC prefixes can be continued by another write.
		// An unrecognized but complete escape must not pin all subsequent text.
		if (!remainsOpen) return;
		const partial = /\x1b(?:\[[0-?]*[ -/]*|(?:\]|_)[^\x1b\x07]*)?$/.exec(plain);
		if (partial) {
			this.pendingEscape = { prefix: prefix + plain.slice(0, partial.index), suffix: partial[0] };
		}
	}

	private decode(chunk: string | Uint8Array): string {
		if (typeof chunk !== "string") {
			this.decoder ??= new StringDecoder("utf8");
			return this.decoder.write(chunk);
		}
		// A string cannot supply missing continuation bytes from a previous write.
		if (!this.decoder) return chunk;
		const prefix = this.decoder.end();
		this.decoder = undefined;
		return prefix + chunk;
	}

	getEntries(): readonly StderrLogEntry[] {
		return this.entries;
	}

	getCount(): number {
		return this.entries.length;
	}

	/** Disconnect the stream without removing logs that have already been published. */
	endStream(): void {
		this.decoder = undefined;
		this.afterCR = false;
		this.openLine = undefined;
		this.pendingEscape = undefined;
	}

	clear(): void {
		this.endStream();
		this.entries.length = 0;
	}

	/**
	 * Export full text for clipboard copying.
	 */
	toPlainText(): string {
		return this.entries.map((e) => `[${e.timeStr}] ${e.plain}`).join("\n");
	}

	subscribe(listener: (addedCount: number) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
