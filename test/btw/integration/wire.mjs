import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Server } from "node:net";
import { ResponsesWS } from "openai/resources/responses/ws";
import { createJiti } from "jiti";

// Only reuse data/terminal fixtures through this TS reader. The extension
// package is discovered and loaded exclusively by Pi, with its own aliases.
const fixtures = createJiti(import.meta.url);

export const { MemoryTerminal } = fixtures("../../path-links/terminal.ts");
export const { manifest } = fixtures("./manifest.ts");
export const endpoint = "https://fixture.invalid/v1";
export const promptMarker = "Synthetic appended guidance.";

// The WS plugin still runs on the main session. Only replace its physical socket.
class Socket extends EventEmitter {
	platformSocket = this;
	readyState = 0;

	constructor(respond) {
		super();
		this.respond = respond;
		queueMicrotask(() => {
			if (this.readyState !== 0) return;
			this.readyState = 1;
			this.emit("open");
		});
	}

	send(body) {
		for (const frame of this.respond(body)) this.emit("message", JSON.stringify(frame), false);
	}

	close(code = 1000) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit("close", code, "");
	}

	terminate() { this.close(1006); }
}

function created(id) {
	return { type: "response.created", response: { id } };
}

function completed(id, output) {
	return { type: "response.completed", response: { id, status: "completed", output } };
}

function textReply(id, text, final) {
	const message = { type: "message", id: `msg_${id}`, role: "assistant" };
	const start = [
		created(id),
		{ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, item_id: message.id, content_index: 0, delta: text },
	];
	const item = {
		...message, status: "completed",
		content: [{ type: "output_text", text: final ?? text, annotations: [] }],
	};
	const end = [{ type: "response.output_item.done", output_index: 0, item }, completed(id, [item])];
	return { start, end };
}

function toolPair(id, name) {
	const frames = [created(id)];
	const output = [0, 1].map(index => ({
		type: "function_call", id: `fc_${id}_${index}`, call_id: `call_${id}_${index}`,
		name, arguments: "{}", status: "completed",
	}));
	for (const [output_index, item] of output.entries()) {
		frames.push(
			{ type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", arguments: "" } },
			{ type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments },
			{ type: "response.output_item.done", output_index, item },
		);
	}
	return [...frames, completed(id, output)];
}

function messageText(item) {
	if (typeof item.content === "string") return item.content;
	return (item.content ?? []).map(part => typeof part === "string" ? part : part.text ?? "").join("");
}

/** Pi may combine adjacent text blocks. The instruction belongs to the current
 * question only, never to the inherited background or previous side turns. */
function checkQuestion(body, question, previousNotes) {
	const last = body.input.at(-1);
	assert.equal(last.role, "user");
	const current = messageText(last);
	assert.ok(current.endsWith(question), `Expected the original question at the end: ${question}`);
	const note = current.slice(0, -question.length).trim();
	assert.match(note, /quick|brief|Q\s*&\s*A|question.and.answer|问答|简短/i);
	assert.match(note, /(?:do not|don['’]t|never|must not|no|without).*(?:actions?|tools?|execut|run)|(?:不要|禁止|不得|不).*(?:执行|操作|工具)/is);
	assert.ok(!note.includes(promptMarker));
	const history = body.input.slice(0, -1).map(messageText).join("\n");
	// An inherited prompt may be present; do not prepend a second Pi prompt
	// or inject a new system/developer instruction behind completed history.
	assert.equal(history.indexOf(promptMarker), history.lastIndexOf(promptMarker));
	const lastReply = body.input.findLastIndex(item => item.role === "assistant" || item.type === "function_call_output");
	if (lastReply >= 0) {
		assert.ok(!body.input.slice(lastReply + 1).some(item => ["system", "developer"].includes(item.role)));
	}
	previousNotes.add(note);
	for (const prior of previousNotes) {
		assert.ok(!history.includes(prior), "Side guidance leaked into history");
		assert.equal(current.indexOf(prior), current.lastIndexOf(prior), "Repeated side guidance");
	}
}

/** Replace only the physical transports. Each planned response is consumed
 * once, after serialization. A held stream can finish or be aborted alone. */
export function offlineWire() {
	// The optional local pricing sync must also stay offline. Reject before
	// Node schedules a bind outside the caller's synchronous error boundary.
	Server.prototype.listen = () => { throw Object.assign(new Error("Offline"), { code: "EACCES" }); };
	const calls = [];
	const pending = [];
	const unexpected = [];
	let next = 0;
	function plan(text, final, question) {
		const { start, end } = textReply(`fixture_${next++}`, text, final);
		const call = { frames: final ? start : [...start, ...end], held: !!final, question };
		pending.push(call);
		return () => call.write(end);
	}

	function take(via, body, headers, cancelled, write) {
		assert.equal(headers.get("authorization"), "Bearer sk-synthetic");
		const call = pending.shift();
		if (!call) {
			unexpected.push(via);
			throw new Error("Unplanned request");
		}
		calls.push({ via, body, question: call.question, cancelled });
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
		planSide: (question, text, final) => plan(text, final, question),
		planTools(name, question) {
			pending.push({ frames: toolPair(`fixture_${next++}`, name), held: false, question });
		},
		verify() {
			assert.equal(pending.length, 0);
			assert.deepEqual(unexpected, []);
			// Historical calls/results are data, not tool declarations. Pi need
			// not emit a tool_choice field when no tools are available.
			const notes = new Set();
			const main = calls.find(call => !call.question);
			if (main) assert.ok(JSON.stringify(main.body.input).includes(promptMarker));
			for (const { question, body } of calls) {
				if (!question) continue;
				assert.equal(body.model, main.body.model);
				checkQuestion(body, question, notes);
				assert.deepEqual(body.tools ?? [], []);
				for (const item of body.input) assert.deepEqual(item.tools ?? [], []);
				assert.doesNotMatch(JSON.stringify(body), /sk-synthetic|reserved draft/);
			}
		},
	};
}
