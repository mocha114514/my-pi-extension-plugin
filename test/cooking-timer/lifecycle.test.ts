import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

test("cooking clocks belong to a TUI, not the process or an obsolete extension", async t => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/cooking-timer", randomUUID());
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { default: install } = await import("../../mpep/cooking-timer/index.ts");
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
	type Widget = { dispose(): void };
	const host = () => ({ requestRender() {} });
	function start(tui?: ReturnType<typeof host>) {
		const handlers = new Map<string, (event: object, context: object) => void>();
		const messages: (string | undefined)[] = [];
		let widget: Widget | undefined;
		const ui = {
			theme: { fg: (_color: string, text: string) => text },
			setWorkingIndicator() {},
			setWorkingMessage(text?: string) { messages.push(text); },
			setWidget(_key: string, create?: (target: object) => Widget) {
				assert.ok(tui);
				widget?.dispose();
				widget = create?.(tui);
			},
		};
		const ctx = {
			ui, hasUI: !!tui, mode: tui ? "tui" : "rpc",
			sessionManager: { getSessionId: () => "fixture" },
		};
		install({
			on(name: string, handler: (event: object, context: object) => void) {
				handlers.set(name, handler);
			},
		} as unknown as Parameters<typeof install>[0]);
		const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx);
		emit("session_start");
		emit("agent_start");
		return { emit, messages, remove: () => widget?.dispose() };
	}

	const firstHost = host();
	const first = start(firstHost);
	t.mock.timers.tick(1040);
	const second = start(host());
	const background = start();
	t.mock.timers.tick(1040);
	assert.match(first.messages.at(-1)!, / 2s$/);
	assert.match(second.messages.at(-1)!, / 1s$/);
	assert.deepEqual(background.messages, []);

	// A retry keeps its clock, while a consumed user message starts the next one.
	first.emit("agent_end");
	t.mock.timers.tick(1040);
	first.emit("agent_start");
	assert.match(first.messages.at(-1)!, / 3s$/);
	first.emit("message_start", { message: { role: "user" } });
	t.mock.timers.tick(80);
	assert.match(first.messages.at(-1)!, / 0s$/);

	// A replacement may arrive through another UI wrapper for the same TUI.
	const replacement = start(firstHost);
	assert.equal(first.messages.at(-1), undefined);
	const retiredCount = first.messages.length;
	first.emit("session_shutdown");
	first.emit("agent_start");
	second.remove();
	const removedCount = second.messages.length;
	t.mock.timers.tick(1040);
	assert.equal(first.messages.length, retiredCount);
	assert.equal(second.messages.length, removedCount);
	assert.match(replacement.messages.at(-1)!, / 1s$/);
	replacement.emit("session_shutdown");
	const count = replacement.messages.length;
	t.mock.timers.tick(1040);
	assert.equal(replacement.messages.length, count);
	assert.equal(replacement.messages.at(-1), undefined);
});

test("a regular terminal never borrows the previous round's duration", async () => {
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const { selectViewportTurn } = await import("../../mpep/cooking-timer/viewport.ts");
	const terminal = { mode: "main" } as unknown as Parameters<typeof selectViewportTurn>[0];
	const message = (seconds: number, role: string, stopReason?: string) => ({
		type: "message", timestamp: new Date(seconds * 1000).toISOString(),
		message: { role, stopReason, content: [] },
	});
	const entries = [message(0, "user"), message(23, "assistant", "stop")];
	const current = () => {
		const log = entries as unknown as Parameters<typeof collectTurns>[0];
		return timingForTurn(selectViewportTurn(terminal, log, collectTurns(log)));
	};
	assert.deepEqual(current(), { outcome: "completed", elapsedMs: 23_000 });
	entries.push(message(30, "user"));
	assert.equal(current(), undefined);
	entries.push(message(31, "assistant", "toolUse"), message(32, "toolResult"));
	assert.equal(current(), undefined);
	entries.push(message(33, "assistant", "error"));
	assert.deepEqual(current(), { outcome: "failed", elapsedMs: 3000 });
	entries.push(message(40, "user"), message(42, "assistant", "aborted"));
	assert.deepEqual(current(), { outcome: "aborted", elapsedMs: 2000 });
});
