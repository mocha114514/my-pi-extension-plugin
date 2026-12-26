import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Server } from "node:net";
import { ResponsesWS } from "openai/resources/responses/ws";
import { createJiti } from "jiti";

// Only reuse data/terminal fixtures through this TS reader. The extension
// package is discovered and loaded exclusively by Pi, with its own aliases.
const fixtures = createJiti(import.meta.url);
const { answer } = fixtures("../binding/fixture.ts");
const { Socket } = fixtures("../request/offline.ts");
export const { MemoryTerminal } = fixtures("../../path-links/terminal.ts");
export const { manifest } = fixtures("./manifest.ts");
export const endpoint = "https://fixture.invalid/v1";

/** Replace only the physical transports. Each planned response is consumed
 * once, after serialization. A held stream can finish or be aborted alone. */
export function offlineWire() {
	// The optional local pricing sync must also stay offline. Reject before
	// Node schedules a bind outside the caller's synchronous error boundary.
	Server.prototype.listen = () => { throw Object.assign(new Error("Offline"), { code: "EACCES" }); };
	const calls = [];
	const pending = [];
	const unexpected = [];
	function plan(text, final) {
		const key = `fixture_${calls.length}`;
		const response = answer(key, text);
		const call = { frames: final ? response.start : response.all, held: !!final };
		pending.push(call);
		return () => call.write(answer(key, final).end);
	}

	function take(via, body, headers, cancelled, write) {
		assert.equal(headers.get("authorization"), "Bearer sk-synthetic");
		const call = pending.shift();
		if (!call) {
			unexpected.push(via);
			throw new Error("Unplanned request");
		}
		calls.push({ via, body, session: headers.get("session-id"), cancelled });
		call.write = write;
		return call;
	}

	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.url, `${endpoint}/responses`);
		const body = await request.json();
		const stream = new ReadableStream({
			start(controller) {
				const push = frames => {
					for (const frame of frames) {
						controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
					}
				};
				const call = take("http", body, request.headers, () => request.signal.aborted, frames => {
					push(frames);
					controller.close();
				});
				push(call.frames);
				if (!call.held) controller.close();
				else request.signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
			},
		});
		return new Response(stream, { headers: { "content-type": "text/event-stream" } });
	};

	// Pi and a package loaded by Jiti may use different OpenAI export conditions.
	const require = createRequire(import.meta.url);
	for (const Client of new Set([ResponsesWS, require("openai/resources/responses/ws").ResponsesWS])) {
		Client.prototype._createSocket = function (url) {
			assert.equal(url.href, "wss://fixture.invalid/v1/responses");
			const headers = new Headers(this._wsOptions.headers);
			const socket = new Socket(serialized => {
				const call = take("ws", JSON.parse(serialized), headers, () => socket.readyState === 3, frames => {
					for (const frame of frames) socket.emit("message", JSON.stringify(frame), false);
				});
				return call.frames;
			});
			return socket;
		};
	}
	return {
		plan, calls,
		verify() {
			assert.equal(pending.length, 0);
			assert.deepEqual(unexpected, []);
		},
	};
}
