/**
 * Per-request fetch that translates a Responses POST into a WebSocket stream.
 * Pi still owns payload hooks, HTTP response hooks, and SSE event normalization.
 */

import { isProxy } from "node:util/types";
import type { FetchFunction } from "@earendil-works/pi-ai";
import { claimResponsesAttempt, recordCreated, type ResponsesOrigin, type ResponsesReceipt } from "../shared/responses-observation.ts";
import type { CooldownAttempt } from "./cooldown.ts";
import type { RetryRoute } from "./retry-route.ts";
import { acceptedInterruption, guardFallback, isResponseEvent, TERMINAL_EVENTS } from "./response-lifecycle.ts";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	ResponsesWsError,
	WsConnectFault,
	WsNotSentError,
	type ResponsesWsPool,
	type ResponsesStreamMessage,
	type WsLease,
	type WsWrite,
	type WsRequestContext,
} from "./ws-client.ts";

const encoder = new TextEncoder();
const LARGE_POST_CHARS = 64 * 1024;

type ResponseMessage = Extract<ResponsesStreamMessage, { type: "message" }>["message"];

/** An upstream rejection is not a transport failure and must not be resubmitted over HTTP. */
class WsProviderRejection extends ResponsesWsError {}

/** Only an SDK reconnect notification, never an error message match. */
class WsReconnect extends ResponsesWsError {}

export function createWsFetch(
	pool: Pick<ResponsesWsPool, "acquire">,
	context: WsRequestContext,
	httpFetch: FetchFunction = globalThis.fetch,
	owner?: () => (ResponsesOrigin & { current: () => boolean }) | undefined,
	retry?: RetryRoute,
): FetchFunction {
	let firstPost = true;
	let httpRoute: FetchFunction | undefined;
	let accepted = false;
	const fallback = async (
		input: Parameters<FetchFunction>[0], init?: RequestInit, receipt?: ResponsesReceipt, cooling?: CooldownAttempt,
	) => {
		const response = await httpFetch(input, init);
		const signal = linkSignals([context.signal, init?.signal ?? (input instanceof Request ? input.signal : undefined)]);
		return guardFallback(response, signal, () => { accepted = true; }, receipt, cooling);
	};
	const adapter: FetchFunction = async (input, init) => {
		// Acknowledgement on either transport commits this logical create. HTTP
		// errors before that point retain Pi's native status and retry policy.
		if (accepted) return failedResponse(acceptedInterruption());
		if (httpRoute) return httpRoute(input, init);
		const serialized = sdkPostBody(input, init, !!retry);
		const request = new Request(input, init);
		const receipt = claimResponsesAttempt(adapter, init, request, owner);
		// Only the first POST on a fresh adapter can attest a delegated HTTP exit.
		const httpReceipt = firstPost && httpFetch === globalThis.fetch ? receipt : undefined;
		firstPost = false;
		const stop = linkSignals([request.signal, context.signal]);
		let route: ReturnType<RetryRoute["begin"]>;
		let lease: WsLease | undefined;
		let eligible = false;
		try {
			if (stop?.aborted) throw abortedError(stop);
			// Keep the real, unread Request for HTTP. Only the JSON read can take a shortcut.
			const source = serialized !== undefined && serialized.length >= LARGE_POST_CHARS &&
				request.headers.get("content-type") === "application/json"
				? serialized : request.clone();
			const payload = await readCreatePayload(request, source);
			eligible = true;
			if (stop?.aborted) throw abortedError(stop);
			route = retry?.begin(request, serialized);
			const cooling = route?.cooldown;
			// This is a new invocation by Pi. Let its original HTTP failure reach
			// Pi directly; never catch it here and issue a second POST.
			if (route?.sse) return fallback(request, { signal: stop }, httpReceipt, cooling);
			lease = await pool.acquire(new URL(request.url), request.headers, context, stop);
			if (stop?.aborted) throw abortedError(stop);

			const idleMs = positive(context.timeoutMs, DEFAULT_STREAM_IDLE_TIMEOUT_MS);
			const write: WsWrite | undefined = receipt ? { received: new WeakSet() } : undefined;
			if (write) lease.send(payload, write);
			else lease.send(payload);
			// An upgrade/open alone says nothing about this create. The first
			// response event (even created, queued or in_progress) commits it.
			// Return immediately so Pi's SDK leaves its HTTP retry boundary and
			// its request timer cannot turn a later stall into a fresh fetch.
			let first: ResponseMessage | undefined;
			do {
				first = await nextResponseMessage(lease, stop, idleMs, () => false);
				if (!first) throw new ResponsesWsError("Missing Responses acknowledgement.");
			} while (!isResponseEvent(first.type));
			accepted = true;
			if (stop?.aborted) throw abortedError(stop);
			if (receipt && write?.digest && first.type === "response.created" && write.received.has(first)) {
				recordCreated(receipt, first.response?.id, { transport: "websocket", written: write.digest });
			}
			return streamWsResponse(lease, stop, idleMs, first, cooling);
		} catch (error) {
			const rejection = error instanceof WsProviderRejection && lease ? redactLeaseError(lease, error) : undefined;
			lease?.release(false, !rejection && lease.interrupted.aborted && !stop?.aborted);
			if (stop?.aborted) throw abortedError(stop);
			if (rejection) return failedResponse(rejection);
			if (accepted) return failedResponse(acceptedInterruption());
			// Only the pre-ack read after send can produce this notification.
			// Count it for Pi's next call, never replay this ambiguous write.
			if (lease && error instanceof WsReconnect) route?.interrupted();
			if (lease && !(error instanceof WsNotSentError)) throw redactLeaseError(lease, error);
			const cooling = route?.cooldown;
			if (error instanceof WsConnectFault || error instanceof WsNotSentError) cooling?.unavailable();
			// Unsupported requests were never WS creates. Do not observe their
			// HTTP bodies. A real fallback keeps its guard across SDK retries.
			httpRoute = eligible ? (next, options) => fallback(next, options, undefined, cooling) : httpFetch;
			// Only the first proven pre-send fallback forwards this exact Request.
			// A retry, an arbitrary delegate or an unsupported create has no witness.
			if (eligible && httpReceipt) {
				return fallback(request, { signal: stop }, httpReceipt, cooling);
			}
			return httpRoute(request, { signal: stop });
		}
	};
	return adapter;
}

function streamWsResponse(
	lease: WsLease,
	stop: AbortSignal | undefined,
	idleMs: number,
	first: ResponseMessage,
	cooling?: CooldownAttempt,
): Response {
	let buffered: ResponseMessage | undefined = first;
	let finished = false;
	let controller: ReadableStreamDefaultController<Uint8Array>;
	const finish = (reusable: boolean, error?: unknown, recoverConnection = false) => {
		if (finished) return;
		finished = true;
		stop?.removeEventListener("abort", onCallerAbort);
		lease.release(reusable && !stop?.aborted, recoverConnection && !stop?.aborted);
		if (error !== undefined) {
			// Keep explicit provider refusals and caller cancellation distinct from
			// losing an accepted result. Only the latter suppresses Pi's turn retry.
			const failure = stop?.aborted || error instanceof WsProviderRejection
				? redactLeaseError(lease, error)
				: acceptedInterruption();
			failStream(controller, failure);
		}
	};
	const onCallerAbort = () => finish(false, abortedError(stop));

	return wsResponse(new ReadableStream<Uint8Array>({
		start(streamController) {
			controller = streamController;
			stop?.addEventListener("abort", onCallerAbort, { once: true });
			if (stop?.aborted) onCallerAbort();
		},
		async pull(streamController) {
			if (finished) return;
			try {
				const message = buffered ?? await nextResponseMessage(lease, stop, idleMs, () => finished);
				buffered = undefined;
				if (finished || !message) return;
				// Once fetch returned a WS response, all failures stay on its body.
				// Never start a second transport after exposing any WS output to Pi.
				streamController.enqueue(encoder.encode(sseFrame(message, lease)));
				if (TERMINAL_EVENTS.has(message.type)) {
					if (cooling?.probe) cooling.terminal("websocket", message);
					finish(true, undefined, lease.interrupted.aborted);
					streamController.close();
				}
			} catch (error) {
				finish(false, error, lease.interrupted.aborted);
			}
		},
		cancel() {
			finish(false);
		},
	}, { highWaterMark: 0 }));
}

function failedResponse(error: ResponsesWsError): Response {
	return wsResponse(new ReadableStream({ start: (controller) => controller.error(error) }));
}

function wsResponse(body: ReadableStream<Uint8Array>): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream",
			"X-MPEP-Transport": "websocket",
		},
	});
}

function redactLeaseError(lease: WsLease, error: unknown): ResponsesWsError {
	const message = error instanceof Error ? error.message : "Responses WebSocket error.";
	// The nested SDK error can retain a credential echo even after its outer message was scrubbed.
	return new ResponsesWsError(lease.redactErrorMessage(message).slice(0, 1024));
}

// Pi's OpenAI SDK passes a string URL and four own data properties. Capture the
// immutable string before Request construction or any observer can change init.
// Do not invoke getters or proxy traps to decide whether an input qualifies.
function sdkPostBody(
	input: Parameters<FetchFunction>[0],
	init: RequestInit | undefined,
	trackRetries: boolean,
): string | undefined {
	if (typeof input !== "string" || !init || isProxy(init) || Object.getPrototypeOf(init) !== Object.prototype) return;
	// Small posts still use Request.clone().json(); the string is only for retry identity.
	const body: unknown = Object.getOwnPropertyDescriptor(init, "body")?.value;
	if (typeof body !== "string" || (!trackRetries && body.length < LARGE_POST_CHARS)) return;
	if (!/^https?:\/\/[^?#]+\/responses(?:\?[^#]*)?$/.test(input)) return;

	const fields = Object.getOwnPropertyDescriptors(init);
	if (Reflect.ownKeys(fields).length !== 4 || fields.method?.value !== "POST") return;
	const headers = fields.headers?.value;
	if (!headers || isProxy(headers) || Object.getPrototypeOf(headers) !== Headers.prototype ||
		Reflect.ownKeys(headers).length !== 0) return;
	const signal = fields.signal?.value;
	if (!signal || isProxy(signal) || Object.getPrototypeOf(signal) !== AbortSignal.prototype) return;

	// Fetch replaces unpaired UTF-16 surrogates and strips a leading UTF-8 BOM.
	// A well-formed SDK object starting at '{' round-trips through both steps unchanged.
	return body.startsWith("{") && body.isWellFormed() ? body : undefined;
}

async function parseSdkJson(body: string): Promise<unknown> {
	// Keep the asynchronous read and settlement boundaries of clone().json(),
	// including failures. Queued cancellations must still beat a ready lease.
	await new Promise<void>(resolve => queueMicrotask(resolve));
	try {
		return JSON.parse(body);
	} finally {
		await new Promise<void>(resolve => queueMicrotask(resolve));
	}
}

async function readCreatePayload(request: Request, source: Request | string): Promise<Record<string, unknown>> {
	if (request.method.toUpperCase() !== "POST") {
		throw unsupported();
	}
	let pathname = "";
	try {
		pathname = new URL(request.url).pathname;
	} catch {
		throw unsupported();
	}
	if (!pathname.endsWith("/responses")) {
		throw unsupported();
	}

	let parsed: unknown;
	try {
		parsed = await (typeof source === "string" ? parseSdkJson(source) : source.json());
	} catch {
		throw unsupported();
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw unsupported();
	}

	const record = parsed as Record<string, unknown>;
	// background:true is a different Responses execution mode. Dropping it
	// would silently turn a background job into a foreground stream.
	if ("background" in record && record.background !== false && record.background != null) {
		throw new ResponsesWsError(
			"Responses WebSocket transport does not support background responses.",
		);
	}
	if (record.stream === false) {
		throw new ResponsesWsError(
			"Responses WebSocket transport does not support a non-streaming create.",
		);
	}

	const payload: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (key === "stream" || key === "background") {
			continue;
		}
		payload[key] = value;
	}
	payload.type = "response.create";
	return payload;
}

async function nextResponseMessage(
	lease: WsLease,
	stop: AbortSignal | undefined,
	idleMs: number,
	isFinished: () => boolean,
): Promise<Extract<ResponsesStreamMessage, { type: "message" }>["message"] | undefined> {
	while (!isFinished()) {
		const event = await nextEvent(lease.events, stop, idleMs);
		if (isFinished()) return undefined;
		if (event.type === "error") {
			// ResponsesWS emits both socket faults and API refusals here. Only
			// the latter carry a server event, even if its message is empty.
			if (event.error.error?.type === "error") throw providerRejection(event.error.error);
			throw describeSdkError(event.error);
		}
		if (event.type === "raw") {
			throw new ResponsesWsError("Responses WebSocket received a non-JSON frame.");
		}
		if (event.type === "close") {
			throw new ResponsesWsError(
				"Responses WebSocket closed before a terminal response.",
			);
		}
		if (event.type === "reconnecting" || event.type === "reconnected") {
			throw new WsReconnect(
				`Responses WebSocket error: connection interrupted before a terminal response (${event.type}).`,
			);
		}
		if (event.type !== "message") continue;
		if (event.message.type === "error") {
			throw providerRejection(event.message);
		}
		return event.message;
	}
	return undefined;
}

async function nextEvent(
	events: AsyncIterableIterator<ResponsesStreamMessage>,
	stop: AbortSignal | undefined,
	idleMs: number,
): Promise<ResponsesStreamMessage> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let detachAbort: (() => void) | undefined;
	const idle = new Promise<"idle">((resolve) => {
		timer = setTimeout(() => resolve("idle"), idleMs);
	});
	const abort = stop
		? new Promise<"abort">((resolve) => {
			if (stop.aborted) {
				resolve("abort");
				return;
			}
			const onAbort = () => resolve("abort");
			stop.addEventListener("abort", onAbort, { once: true });
			detachAbort = () => stop.removeEventListener("abort", onAbort);
		})
		: undefined;

	try {
		const pending = events.next().then(
			(result) => ({ kind: "event" as const, result }),
			(error: unknown) => ({ kind: "fail" as const, error }),
		);
		const winner = await Promise.race([
			pending,
			idle.then(() => ({ kind: "idle" as const })),
			...(abort ? [abort.then(() => ({ kind: "abort" as const }))] : []),
		]);

		if (winner.kind === "abort") {
			await events.return?.();
			throw new ResponsesWsError("Request was aborted");
		}
		if (winner.kind === "idle") {
			await events.return?.();
			throw new ResponsesWsError(`Responses WebSocket idle timeout after ${idleMs}ms`);
		}
		if (winner.kind === "fail") {
			throw describeSdkError(winner.error);
		}
		if (winner.result.done) {
			throw new ResponsesWsError(
				"Responses WebSocket closed before a terminal response (event stream ended).",
			);
		}
		return winner.result.value;
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
		detachAbort?.();
	}
}

// SDK 6 wraps both flat streaming errors and nested protocol errors. Parse
// the server event, not the wrapper's JSON message: Pi retries "WebSocket error".
function providerRejection(event: unknown): WsProviderRejection {
	const detail = structuredError(event) ?? "No error details.";
	return new WsProviderRejection(`Responses WebSocket provider rejected the request: ${detail}`);
}

function describeSdkError(error: unknown): ResponsesWsError {
	if (error instanceof ResponsesWsError) {
		return error;
	}
	const structured = structuredError(error);
	if (structured) {
		return new WsProviderRejection(`Responses WebSocket provider rejected the request: ${structured}`);
	}
	const message = error instanceof Error ? error.message : "";
	const cleaned = redactUserinfo(message).trim();
	if (!cleaned) {
		return new ResponsesWsError("Responses WebSocket error.");
	}
	return new ResponsesWsError(`Responses WebSocket error: ${cleaned}`);
}

function structuredError(error: unknown): string | undefined {
	const payload = payloadOf(error);
	if (!payload) {
		return undefined;
	}
	const message = typeof payload.message === "string" ? payload.message.trim() : "";
	if (!message) {
		return undefined;
	}
	const code = typeof payload.code === "string" && payload.code ? `${payload.code}: ` : "";
	// Length limits belong after the lease's credential scrub. Cutting a
	// token here can leave a prefix that no longer matches the full secret.
	return redactUserinfo(`${code}${message}`);
}

function payloadOf(
	error: unknown,
): { code?: unknown; message?: unknown } | undefined {
	if (typeof error !== "object" || error === null) {
		return undefined;
	}
	if ("error" in error) {
		const nested = (error as { error?: unknown }).error;
		if (typeof nested === "object" && nested !== null && "message" in nested) {
			return nested as { code?: unknown; message?: unknown };
		}
	}
	if ("message" in error && "type" in error) {
		return error as { code?: unknown; message?: unknown };
	}
	return undefined;
}

// Pi uses these protocol values to classify the stop. A short credential can
// match part of an enum; only free-form diagnostic values need scrubbing.
const stopReasons = new Set(["max_output_tokens", "content_filter", "max_messages", "steered"]);

function scrubDiagnostic(value: object | null | undefined, lease: WsLease) {
	if (!value) return value;
	return Object.fromEntries(Object.entries(value).map(([key, field]) => {
		if (typeof field !== "string" || (key === "reason" && stopReasons.has(field))) return [key, field];
		return [key, lease.redactErrorMessage(field)];
	}));
}

function sseFrame(message: ResponseMessage, lease: WsLease): string {
	if ((message.type === "response.failed" || message.type === "response.incomplete") && message.response) {
		const response = {
			...message.response,
			error: scrubDiagnostic(message.response.error, lease),
			incomplete_details: scrubDiagnostic(message.response.incomplete_details, lease),
		};
		return `data: ${JSON.stringify({ ...message, response })}\n\n`;
	}
	return `data: ${JSON.stringify(message)}\n\n`;
}

function failStream(
	controller: ReadableStreamDefaultController<Uint8Array>,
	error: unknown,
): void {
	const wrapped = error instanceof Error
		? error
		: new ResponsesWsError("Responses WebSocket error.");
	try {
		controller.error(wrapped);
	} catch {
		// cancel() may have closed the stream before the pump observed it.
	}
}

function unsupported(): ResponsesWsError {
	return new ResponsesWsError(
		"Responses WebSocket transport only accepts a POST JSON response create request.",
	);
}

function abortedError(signal: AbortSignal | undefined): ResponsesWsError {
	if (signal?.aborted && signal.reason instanceof ResponsesWsError) {
		return signal.reason;
	}
	return new ResponsesWsError("Request was aborted");
}

function linkSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const present: AbortSignal[] = [];
	for (const signal of signals) {
		if (signal && !present.includes(signal)) {
			present.push(signal);
		}
	}
	if (present.length === 0) {
		return undefined;
	}
	if (present.length === 1) {
		return present[0];
	}
	return AbortSignal.any(present);
}

function positive(value: number | undefined, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	return fallback;
}

function redactUserinfo(message: string): string {
	return message.replace(
		/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@/gi,
		(match) => `${match.slice(0, match.indexOf("://") + 3)}[redacted]@`,
	);
}
