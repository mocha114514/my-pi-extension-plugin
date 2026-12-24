import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";

test("TPS samples finalized turns once across retries and sums the four token components", async t => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/tps", randomUUID());
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { default: install } = await import("../../mpep/tps/index.ts");
	const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	install({
		on(name: string, fn: (event: unknown, ctx: unknown) => void) { handlers.set(name, fn); },
	} as unknown as Parameters<typeof install>[0]);
	const notices: string[] = [];
	const ctx = { hasUI: true, ui: { notify: (text: string) => notices.push(text) } };
	const emit = (name: string, message?: unknown) => handlers.get(name)?.({ message }, ctx);
	const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 3, totalTokens: 0, reasoning: 2, imageOutput: 1 };
	const final = { role: "assistant", durationMs: 500, usage };
	emit("agent_start");
	emit("message_update", final);
	emit("message_end", { ...final, usage: { ...usage, output: 100 } });
	emit("turn_end", { ...final, stopReason: "error" });
	emit("agent_end");
	assert.deepEqual(notices, []);
	emit("agent_start");
	emit("turn_end", { ...final, role: "toolResult" });
	for (const durationMs of [undefined, 0, -1, NaN]) emit("turn_end", { ...final, durationMs });
	emit("turn_end", { ...final, usage: { ...usage, totalTokens: 999 } });
	emit("agent_settled");
	emit("agent_settled");
	assert.deepEqual(notices, [translate("tps.report", {
		tps: "10.0", output: "10", input: "20", cacheRead: "4", cacheWrite: "6", total: "40", elapsed: "1s",
	})]);
});
