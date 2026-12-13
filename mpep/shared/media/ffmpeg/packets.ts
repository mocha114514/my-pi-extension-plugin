import type { ProcessOutput } from "./process.ts";

/**
 * FFmpeg emits one numeric record per packet in mux order. Read the rational
 * timestamp, not the rounded human-readable log or nominal frame rate. Packet
 * sizes delimit image2pipe output without guessing at markers in compressed data.
 */
export function* packets({ data, stats }: ProcessOutput) {
	let offset = 0;
	const invalid = new Error("Invalid media packet output");
	const lines = stats.toString("utf8").trim();
	if (!lines || !data.length) throw new Error("No media samples in the requested range");
	for (const line of lines.split(/\r?\n/)) {
		const match = /^(\d+) (\d+)\/(\d+) (\d+)$/.exec(line);
		if (!match) throw invalid;
		const [pts, num, den, size] = match.slice(1).map(Number);
		if (![pts, num, den, size].every(Number.isSafeInteger) || !num || !den || !size || offset + size > data.length) {
			throw invalid;
		}
		yield { timestampSeconds: pts * num / den, data: data.subarray(offset, offset + size) };
		offset += size;
	}
	if (offset !== data.length) throw invalid;
}
