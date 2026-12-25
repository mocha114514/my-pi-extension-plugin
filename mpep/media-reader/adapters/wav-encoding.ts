import { constants } from "node:buffer";
import { t } from "../../shared/i18n/index.ts";

const encodedLength = (data: Buffer) => 4 * Math.ceil(data.byteLength / 3);

/** Compare the exact canonical spelling without decoding a second large buffer
 * or accepting the alternate alphabets and ignored characters of Buffer.from.
 * Full chunks end on a triplet so only the final chunk can contain padding. */
export function matchesWav(encoded: unknown, data: Buffer, prefix = ""): boolean {
	if (typeof encoded !== "string" || encoded.length !== prefix.length + encodedLength(data) ||
		!encoded.startsWith(prefix)) return false;
	const chunk = 3 * 8192;
	for (let offset = 0; offset < data.length; offset += chunk) {
		const part = data.subarray(offset, offset + chunk).toString("base64");
		if (!encoded.startsWith(part, prefix.length + offset / 3 * 4)) return false;
	}
	return true;
}

/** One finalized payload, never a session budget. The WAV fields alone put a
 * hard lower bound on the length of the serialized request. Don't guess the
 * SDK's envelope, token limit, HTTP limits or remaining heap. */
export function createWavEncoding(limit = constants.MAX_STRING_LENGTH) {
	let characters = 0;
	const writes: (() => void)[] = [];
	return {
		existing(value: string) {
			characters += value.length;
		},
		covered(data: Buffer) {
			characters += encodedLength(data);
		},
		append(data: Buffer, write: (value: string) => void, prefix = "") {
			characters += prefix.length + encodedLength(data);
			writes.push(() => write(prefix + data.toString("base64")));
		},
		// Only commit after the entire adapter has accepted its alignment. A
		// later malformed batch can still invalidate earlier tentative edits.
		finish() {
			if (characters > limit) throw new RangeError(`MPEP_AUDIO_REPLAY_BLOCKED: ${t("audio.capacity")}`);
			for (const write of writes) write();
		},
	};
}

export type WavEncoding = ReturnType<typeof createWavEncoding>;
