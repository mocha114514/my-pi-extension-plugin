import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import type { AskCard } from "../shared/ask.ts";

export const CHILD_NOTICE = "mpep-ask-child";
export const CHILD_HISTORY = "mpep.ask.child-history.v1";

type Message = ContextEvent["messages"][number];
type Payload = AskCard & { source: string; taskId: string };

/** One structured copy of the original payload. Never retain a registration,
 * transport, reply function or a second copy of the rendered question. */
export interface ChildCopy {
	heading: string;
	details: Payload;
	// Number of local batches preceding this child in the same request.
	after: number;
}

function text(value: unknown): value is string {
	return typeof value === "string" && !!value.trim();
}

function payload(value: unknown): value is Payload {
	if (!value || typeof value !== "object") return false;
	const { source, taskId, questionId, question, options } = value as Partial<Payload>;
	return text(source) && text(taskId) && text(questionId) && text(question) &&
		Array.isArray(options) && options.every(text) && Object.keys(value).length === 5;
}

/** Only the original missing FIFO ticket can seed a candidate. Preserve the
 * existing heading instead of introducing a second version of the prompt. */
export function captureChild(message: Message, after: number): ChildCopy | undefined {
	if (message.role !== "custom" || message.customType !== CHILD_NOTICE || message.display !== false ||
		!text(message.content) || !payload(message.details)) return;
	const suffix = "\n" + JSON.stringify(message.details);
	if (!message.content.endsWith(suffix)) return;
	return { heading: message.content.slice(0, -suffix.length), details: structuredClone(message.details), after };
}

export function childNotice(copy: ChildCopy) {
	return {
		customType: CHILD_NOTICE,
		content: copy.heading + "\n" + JSON.stringify(copy.details),
		display: false,
		details: structuredClone(copy.details),
	};
}

export function verifiedChild(copy: ChildCopy, messages: Message[]): boolean {
	const expected = childNotice(copy);
	return messages.some(message => message.role === "custom" && message.customType === CHILD_NOTICE &&
		message.display === false && message.content === expected.content && isDeepStrictEqual(message.details, expected.details));
}

export function childDigest(copy: ChildCopy): string {
	return createHash("sha256").update(JSON.stringify(copy)).digest("hex");
}

/** A saved body has no authority on its own. Its exact payload and position
 * must match the witness recorded before the persisted assistant reply. */
export function provenChildren(rows: unknown, digests: readonly string[]): ChildCopy[] {
	if (!Array.isArray(rows)) return [];
	return rows.filter((row): row is ChildCopy => row && text(row.heading) && payload(row.details) &&
		Number.isSafeInteger(row.after) && row.after >= 0 && digests.includes(childDigest(row)));
}
