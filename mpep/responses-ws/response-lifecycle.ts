import type { CooldownAttempt } from "./cooldown.ts";
import { recordCreated, type ResponsesReceipt } from "../shared/responses-observation.ts";
import { ResponsesWsError } from "./ws-client.ts";

export const TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

/** A transport notification such as JSON ping is not a Responses acknowledgement. */
export function isResponseEvent(type: unknown): boolean {
	return typeof type === "string" && type.startsWith("response.");
}

// Pi 1.11 decides whether to replay the whole turn by matching the assistant's
// error text. Never append raw socket errors, their causes or status codes here.
export function acceptedInterruption(): ResponsesWsError {
	return new ResponsesWsError(
		"The server accepted the Responses request, but its result was lost. Automatic resubmission was suppressed.",
	);
}

/**
 * Observe only the fallback SSE lifecycle. Pi's SDK still receives the original
 * bytes and owns event decoding, provider errors and all application callbacks.
 * Keep at most the unfinished record, not a second copy of the response stream.
 */
class FallbackProgress {
	constructor(
		private readonly receipt?: ResponsesReceipt,
		private readonly cooling?: CooldownAttempt,
	) {}

	accepted = false;
	terminal = false;
	private readonly decoder = new TextDecoder();
	private partial = "";
	private afterCR = false;
	private data: string[] = [];
	private errorEvent = false;

	private line(text: string): boolean {
		if (text !== "") {
			if (text.startsWith("data:")) this.data.push(text.slice(text[5] === " " ? 6 : 5));
			if (text.startsWith("event:")) this.errorEvent = text.slice(6).trim() === "error";
			return false;
		}
		const explicitError = this.errorEvent;
		this.errorEvent = false;
		if (!this.data.length) return false;
		const payload = this.data.join("\n");
		this.data = [];
		// The SDK stops reading immediately at [DONE]. It is not a Responses
		// terminal event, so waiting for a later read/EOF would be too late.
		if (payload === "[DONE]") return this.accepted && !this.terminal;
		try {
			const event = JSON.parse(payload);
			if (explicitError || event?.type === "error" || event?.error) {
				this.terminal = true;
			} else if (isResponseEvent(event?.type)) {
				if (this.receipt && !this.accepted && event.type === "response.created") {
					recordCreated(this.receipt, event.response?.id, { transport: "http" });
				}
				this.accepted = true;
				this.terminal = TERMINAL_EVENTS.has(event.type);
				if (this.terminal) this.cooling?.terminal("http", event);
			}
		} catch {
			// Invalid JSON is for the SDK to diagnose, never evidence of acceptance.
		}
		return false;
	}

	/** Return the byte offset of an early [DONE] delimiter, if any. */
	observe(bytes: Uint8Array): number | undefined {
		if (this.terminal) return;
		let start = 0;
		for (let i = 0; i < bytes.length; i++) {
			const byte = bytes[i];
			if (this.afterCR) {
				this.afterCR = false;
				if (byte === 10) {
					start = i + 1;
					continue;
				}
			}
			if (byte !== 10 && byte !== 13) continue;
			this.afterCR = byte === 13;
			const line = this.partial + this.decoder.decode(bytes.subarray(start, i));
			this.partial = "";
			start = i + 1;
			if (this.line(line)) return i;
			if (this.terminal) return;
		}
		this.partial += this.decoder.decode(bytes.subarray(start), { stream: true });
	}

	finish(): void {
		// Pi's pinned SDK also accepts a final record without a blank line.
		if (this.terminal) return;
		this.line(this.partial + this.decoder.decode());
		this.line("");
	}
}

/** Guard only successful streaming creates reached through a failed WS attempt. */
export function guardFallback(
	response: Response,
	signal: AbortSignal | undefined,
	onAccepted: () => void,
	receipt?: ResponsesReceipt,
	cooling?: CooldownAttempt,
): Response {
	if (!response.ok || !response.body) return response;
	const reader = response.body.getReader();
	// A missing or opaque media type disables only cooldown evidence, never the guard.
	let sse = false;
	if (cooling) {
		try {
			sse = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream";
		} catch { /* A custom fetch may not expose ordinary Headers. */ }
	}
	const progress = new FallbackProgress(receipt, sse ? cooling : undefined);
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let chunk: Awaited<ReturnType<typeof reader.read>>;
			try {
				chunk = await reader.read();
			} catch (error) {
				if (signal?.aborted || !progress.accepted) throw error;
				// A broken connection after a complete result cannot invalidate it.
				if (progress.terminal) return controller.close();
				throw acceptedInterruption();
			}
			const previouslyAccepted = progress.accepted;
			if (chunk.done) {
				progress.finish();
				if (!previouslyAccepted && progress.accepted) onAccepted();
				if (progress.accepted && !progress.terminal && !signal?.aborted) throw acceptedInterruption();
				return controller.close();
			}
			const earlyDone = progress.observe(chunk.value);
			if (!previouslyAccepted && progress.accepted) onAccepted();
			if (earlyDone !== undefined && !signal?.aborted) {
				// A single network read can contain several complete events. Deliver
				// the preceding bytes, but not the sentinel's closing blank line.
				if (earlyDone > 0) controller.enqueue(chunk.value.subarray(0, earlyDone));
				void reader.cancel().catch(() => {});
				throw acceptedInterruption();
			}
			controller.enqueue(chunk.value);
		},
		cancel: reason => reader.cancel(reason),
	}, { highWaterMark: 0 });
	return new Response(body, response);
}
