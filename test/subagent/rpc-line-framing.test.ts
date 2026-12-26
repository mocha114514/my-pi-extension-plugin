import assert from "node:assert/strict";
import test from "node:test";
import { RpcFrameTooLargeError, RpcSubprocess, type RpcEvent } from "../../mpep/subagent/rpc/client.ts";

const limit = 67_108_864;
const chunk = " ".repeat(64 * 1024);

function assertEmpty(client: RpcSubprocess): void {
	const line = client["stdoutLine"];
	assert.equal(line.length, 0);
	assert.equal(line["blocks"].length, 0);
	assert.equal(line["fragments"].length, 0);
	assert.equal(client["stdoutReads"].length, 0);
	assert.equal(client["stdoutOffset"], 0);
}

/** Exercise the real decoder and event dispatch without starting a child or opening pipes. */
function transport() {
	const client = new RpcSubprocess("/fixture", []);
	client.alive = true;
	const events: RpcEvent[] = [];
	client.onEvent(event => events.push(event));

	return {
		client,
		events,
		write(bytes: Buffer) {
			client["handleData"](client["stdoutDecoder"].write(bytes));
		},
		feed(text: string) {
			client["handleData"](text);
		},
		close(error?: Error) {
			client["handleClose"](error ? null : 0, error);
		},
	};
}

test("RPC framing preserves split UTF-8, blank lines, multiple events and the unfinished tail", () => {
	const { write, events, close } = transport();
	const first = { type: "message_update", text: "中🙂é" };
	const bytes = Buffer.from(` \t${JSON.stringify(first)}\r\n`);
	for (const byte of bytes) write(Buffer.from([byte]));
	write(Buffer.from('\r\n \t \ninvalid\n{"type":"turn_end"}\n{"type":"agent_'));
	assert.deepEqual(events, [first, { type: "turn_end" }]);
	write(Buffer.from('end"}\n{"type":"not_terminated"}'));
	close();
	assert.deepEqual(events, [first, { type: "turn_end" }, { type: "agent_end" }]);
});

test("a fragmented agent_end delivers the same event as a single read", () => {
	const { write, events } = transport();
	const event = { type: "agent_end", messages: [{ details: { synthetic: "a".repeat(1024 * 1024) } }] };
	const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
	write(bytes);
	const step = 64 * 1024;
	for (let offset = 0; offset < bytes.length; offset += step) {
		write(bytes.subarray(offset, offset + step));
	}
	assert.equal(events.length, 2);
	assert.deepEqual(events[0], event);
	assert.deepEqual(events[1], event);
});

test("reentrant reads drain earlier lines and complete their tail before returning", () => {
	const { client, feed } = transport();
	const order: string[] = [];
	client.onEvent(({ type }) => {
		order.push(type);
		if (type === "first") {
			feed('rd"}\n{"type":"fourth"}\n');
			order.push("returned");
		}
	});
	feed('{"type":"first"}\n{"type":"second"}\n{"type":"thi');
	assert.deepEqual(order, ["first", "second", "third", "fourth", "returned"]);
});

test("closing from a callback discards unread lines and ignores later input", () => {
	const { client, events, feed, close } = transport();
	client.onEvent(() => close());
	feed('{"type":"first"}\n{"type":"second"}\n{"type":"thi');
	feed('rd"}\n');
	assert.deepEqual(events, [{ type: "first" }]);
	assertEmpty(client);
});

test("tiny reads form bounded blocks instead of one growing string or one entry per read", () => {
	const { client, events, feed } = transport();
	const line = client["stdoutLine"];
	for (let i = 0; i < chunk.length; i++) {
		feed(" ");
		feed("");
	}
	assert.equal(line.length, chunk.length);
	assert.ok(line["blocks"].length > 1);
	assert.ok(line["blocks"].length + line["fragments"].length < 8192);
	assert.equal(client["stdoutReads"].length, 0);
	feed('{"type":"done"}\n');
	assert.deepEqual(events, [{ type: "done" }]);
	assertEmpty(client);
});

test("the incomplete-line limit counts UTF-16 code units and rejects only the first excess unit", t => {
	const { client, feed, write, events } = transport();
	const kill = t.mock.method(client, "kill", () => {});
	const exits: (Error | undefined)[] = [];
	client.onExit((_code, error) => exits.push(error));

	// Reuse the same block so the overflow case does not allocate a giant string.
	for (let n = chunk.length; n < limit; n += chunk.length) feed(chunk);
	feed(chunk.slice(2));
	write(Buffer.from("🙂"));
	assert.equal(client.alive, true);
	assert.equal(client["stdoutLine"].length, limit);
	assert.equal(exits.length, 0);
	feed(" ");
	assert.equal(client.alive, false);
	feed('\n{"type":"too_late"}\n');
	assert.equal(exits.length, 1);
	assert.ok(exits[0] instanceof RpcFrameTooLargeError);
	assert.equal(kill.mock.callCount(), 1);
	assert.deepEqual(events, []);
	assertEmpty(client);
});

test("LF in the next read can finish a line beyond the incomplete-line limit", () => {
	const { client, events, feed } = transport();
	for (let n = 0; n < limit; n += chunk.length) feed(chunk);
	feed('{"type":"past_limit"}\n{"type":"next"}\n');
	assert.equal(client.alive, true);
	assert.deepEqual(events, [{ type: "past_limit" }, { type: "next" }]);
	assertEmpty(client);
});

test("exit and transport errors release partial blocks, loose fragments and decoder carry", () => {
	for (const error of [undefined, new Error("broken pipe")]) {
		const { client, events, feed, write, close } = transport();
		feed(chunk);
		feed('{"type":"partial');
		write(Buffer.from([0xf0, 0x9f]));
		close(error);
		assertEmpty(client);
		assert.equal(client["stdoutDecoder"].end(), "");
		assert.deepEqual(events, []);
	}
});
