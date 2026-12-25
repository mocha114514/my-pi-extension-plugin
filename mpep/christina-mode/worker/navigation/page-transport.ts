import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection } from "node:net";
import type { TreeChannel } from "./tree-protocol.ts";

// Both versions use the existing loopback listener, secret and socket limits.
// The 64-byte legacy request has its own MAC domain and is never a page probe.
const MAC_BYTES = 32;
const MAX_REQUEST = 8 * 1024;
const MAX_RESPONSE = 32 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export type PageBinding = { sessionId: string; instanceId: string };

function mac(token: string, purpose: string, ...parts: Buffer[]): Buffer {
	const hmac = createHmac("sha256", Buffer.from(token, "hex")).update(`tree-page-v1:${purpose}:`);
	for (const part of parts) hmac.update(part);
	return hmac.digest();
}

/** Announce just before the unmodified v1 capability. Old clients consume
 * unknown records under this private prefix without publishing the secret. */
export const PAGE_OFFER = "MPEP_CHRISTINA_TREE_CHANNEL:v1:pages1:";

export function offerPages(channel: TreeChannel, binding: PageBinding): string {
	const body = Buffer.from(JSON.stringify([channel.port, binding.sessionId, binding.instanceId]));
	return PAGE_OFFER + Buffer.concat([mac(channel.token, "offer", body), body]).toString("base64url");
}

export function verifyOffer(channel: TreeChannel, message: string): PageBinding | undefined {
	if (message.length > MAX_REQUEST || !message.startsWith(PAGE_OFFER)) return;
	const encoded = message.slice(PAGE_OFFER.length);
	const frame = Buffer.from(encoded, "base64url");
	if (frame.length <= MAC_BYTES || frame.toString("base64url") !== encoded) return;
	const body = frame.subarray(MAC_BYTES);
	if (!timingSafeEqual(frame.subarray(0, MAC_BYTES), mac(channel.token, "offer", body))) return;
	try {
		const tuple = JSON.parse(utf8.decode(body));
		if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== channel.port) return;
		const [, sessionId, instanceId] = tuple;
		for (const id of [sessionId, instanceId]) {
			if (typeof id !== "string" || !id || id.length > 256 || /[\s\x00-\x1f\x7f]/u.test(id)) return;
		}
		return { sessionId, instanceId };
	} catch { return; }
}

export type PageHandler = (request: unknown) => unknown;

/** The server accepts exactly one bounded request. A reply authenticates the
 * fresh nonce AND the exact query (including its filter, target and cursor). */
export function pageReceiver(token: string, header: Buffer, handle: PageHandler) {
	const nonce = header.subarray(0, MAC_BYTES);
	if (!timingSafeEqual(header.subarray(MAC_BYTES), mac(token, "hello", nonce))) return;
	const frame = Buffer.alloc(MAX_REQUEST + MAC_BYTES + 1);
	let used = 0;
	return (part: Buffer) => {
		if (used + part.length > frame.length) throw new Error("Oversized inspection request.");
		used += part.copy(frame, used);
		const end = frame.indexOf(10, MAC_BYTES);
		if (end === -1) return;
		if (end !== used - 1) throw new Error("Unexpected inspection data.");
		const signature = frame.subarray(0, MAC_BYTES);
		const body = frame.subarray(MAC_BYTES, end);
		if (!timingSafeEqual(signature, mac(token, "query", nonce, body))) throw new Error("Invalid inspection request.");
		return (busy: boolean) => {
			let reply = Buffer.from('"refused"');
			try {
				const value = busy ? "busy" : handle(JSON.parse(utf8.decode(body)));
				const json = JSON.stringify(value);
				if (Buffer.byteLength(json) + MAC_BYTES <= MAX_RESPONSE) reply = Buffer.from(json);
			} catch { /* Never reflect extension exceptions or partial pages. */ }
			return Buffer.concat([mac(token, "reply", nonce, signature, reply), reply]);
		};
	};
}

export async function requestPage(channel: TreeChannel, query: object, signal?: AbortSignal): Promise<unknown> {
	signal?.throwIfAborted();
	const body = Buffer.from(JSON.stringify(query));
	if (body.length > MAX_REQUEST) throw new Error("Oversized inspection request.");
	const nonce = randomBytes(MAC_BYTES);
	const signature = mac(channel.token, "query", nonce, body);
	const socket = createConnection({ host: "127.0.0.1", port: channel.port });
	const timer = setTimeout(() => socket.destroy(new Error("Inspection timed out.")), 30_000);
	const abort = () => socket.destroy(new Error("Inspection cancelled."));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		socket.write(Buffer.concat([nonce, mac(channel.token, "hello", nonce), signature, body, Buffer.from("\n")]));
		const frame = Buffer.alloc(MAX_RESPONSE);
		let used = 0;
		for await (const part of socket as AsyncIterable<Buffer>) {
			if (used + part.length > frame.length) throw new Error("Oversized inspection response.");
			used += part.copy(frame, used);
		}
		const payload = frame.subarray(MAC_BYTES, used);
		if (used <= MAC_BYTES || !timingSafeEqual(frame.subarray(0, MAC_BYTES), mac(channel.token, "reply", nonce, signature, payload))) {
			throw new Error("Invalid inspection response.");
		}
		return JSON.parse(utf8.decode(payload));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		socket.destroy();
	}
}
