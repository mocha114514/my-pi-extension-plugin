import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalQueue, askHuman, askSupervisor, HUMAN_APPROVAL_TIMEOUT_MS } from "../../mpep/delete-guard/approval.ts";

const prompt = { title: "Fixture", body: "No tool installed", labels: { approve: "Allow", deny: "Deny" } };

test("human approval checks the wall clock even when the UI resolves before the timeout callback", async t => {
	let now = 1_000;
	t.mock.method(Date, "now", () => now);
	const answer = (delay: number, choice: string | undefined, abort = false) => {
		const controller = new AbortController();
		const result = askHuman({
			select: async () => choice,
			custom: async () => assert.fail("RPC should use select"),
		}, prompt, controller.signal, "rpc");
		// Advance only wall time, without running timers or waiting for a real deadline.
		now += delay;
		if (abort) controller.abort();
		return result;
	};

	const limit = HUMAN_APPROVAL_TIMEOUT_MS;
	assert.equal(await answer(limit - 1, prompt.labels.approve), "approved");
	assert.equal(await answer(limit, prompt.labels.approve), "timeout");
	assert.equal(await answer(limit + 1, prompt.labels.approve, true), "cancelled");
	assert.equal(await answer(limit + 1, undefined), "cancelled");

	const queue = new ApprovalQueue();
	const first = queue.run(() => answer(limit + 1, prompt.labels.approve));
	const next = queue.run(() => answer(limit - 1, prompt.labels.deny));
	assert.deepEqual(await Promise.all([first, next]), ["timeout", "denied"]);
});

test("supervisor approval has no human deadline", async t => {
	let now = 1_000;
	t.mock.method(Date, "now", () => now);
	const result = await askSupervisor({
		select: async (_title, _options, options) => {
			assert.equal(options?.timeout, undefined);
			now += 2 * HUMAN_APPROVAL_TIMEOUT_MS;
			return JSON.stringify({ decision: "approve", reason: "fixture" });
		},
		notify: () => assert.fail("unexpected cancellation"),
	}, {
		toolCallId: "fixture", toolName: "fixture", cwd: "fixture",
		command: "fixture", reasons: ["fixture"], arguments: {},
	}, new AbortController().signal);
	assert.deepEqual(result, { decision: "approve", reason: "fixture" });
});
