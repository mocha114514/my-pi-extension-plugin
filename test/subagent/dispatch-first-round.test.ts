import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, type Instance, type InstancePool } from "../../mpep/subagent/pool.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import type { SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";
import { HANDLED_NOTICE } from "../../mpep/subagent/delivery/outcome.ts";
import { checkResult } from "../../mpep/subagent/tools/inspect.ts";

/** Exercise the real mailbox pipeline; substitute only the process and disk boundary. */
function dispatchFixture(t: TestContext, handled = false) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
	let promptId = "";
	let approval = false;
	let onPending: (() => void) | undefined;
	let busy = !handled;
	let kills = 0;
	let prompts = 0;
	let probes = 0;
	let event: ((message: object) => void) | undefined;
	const client = {
		alive: true,
		onExit: () => () => {},
		onEvent: (listener: typeof event) => { event = listener; return () => { event = undefined; }; },
		async prompt(_message: string, hooks: { promptId: string; onSent(): void }) {
			promptId = hooks.promptId;
			prompts++;
			hooks.onSent();
			return { disposition: handled ? "handled" : "started" };
		},
		async getState() { probes++; return { isStreaming: busy, isCompacting: false, pendingMessageCount: 0 }; },
		killSync() { kills++; },
	};
	const notices: string[] = [];
	const guards: SubagentNoticeGuard[] = [];
	const instance = {
		meta: { id: "worker-test", agent: "worker", task: "task", sessionId: "child", dispatchId: "dispatch", status: "running", createdAt: 1, updatedAt: 1 },
		dir: "memory", client, displayItems: [], finalOutput: "", usage: emptyUsage(),
	} as unknown as Instance;
	const pool = {
		ownershipState: () => "owned",
		observePromptEnd() {},
		metaWithRunTiming: () => instance.meta,
		finishDelivery(_instance: Instance, result: TerminalResult) {
			instance.meta = terminalResultMeta(instance.meta, result);
			instance.finalOutput = result.output ?? "";
		},
	} as unknown as InstancePool;
	const dispatch = createRunDispatcher({
		activePool: () => pool,
		deleteApprovals: {
			openRun(options: { onPending(): void }) {
				onPending = options.onPending;
				return { hasPending: () => approval, close() {} };
			},
		} as unknown as DeleteApprovalBroker,
		generations: new WeakMap(), needsReap: new WeakSet(), pendingPrompts: new WeakSet(),
		queueNotice(text, guard) {
			notices.push(text);
			if (guard) guards.push(guard);
		},
	});
	return {
		instance, notices, guards,
		check() {
			const result = checkResult(pool, instance, guards.at(-1)?.event?.runRef, true, false);
			return JSON.parse(result.content[0].text).data;
		},
		start: (seconds?: number, onUpdate?: Parameters<typeof dispatch>[4]) => dispatch(instance, "task", pool, seconds, onUpdate),
		setApproval(pending: boolean) {
			approval = pending;
			if (pending) onPending?.();
		},
		supplement(message: string, id = promptId) {
			event?.({ type: "mpep_subagent_report", promptId: id, message });
		},
		emit: (message: object) => event?.(message),
		counts: () => ({ kills, prompts, probes }),
		async tick(ms: number) { t.mock.timers.tick(ms); await Promise.resolve(); },
		finish(reason: string, text = "partial answer") {
			busy = false;
			event?.({ type: "agent_end", messages: [{ role: "assistant", stopReason: reason, content: [{ type: "text", text }] }] });
			event?.({ type: "agent_settled", aborted: false });
		},
	};
}

test("a handled receipt and idle state produce a local notice without a model turn", async t => {
	const run = dispatchFixture(t, true);
	run.start();
	await Promise.resolve();
	await run.tick(500);
	await run.instance.runPromise;
	assert.deepEqual(run.counts(), { prompts: 1, probes: 1, kills: 0 });
	assert.equal(run.instance.finalOutput, HANDLED_NOTICE);
	assert.equal(run.instance.meta.handledLocally, true);
	assert.equal(run.guards[0].event?.handledLocally, true);
	const { localNotice, report } = run.check();
	assert.equal(localNotice, HANDLED_NOTICE);
	assert.equal(report, undefined);
	assert.equal(run.instance.meta.status, "awaiting_decision");
	assert.match(run.notices.join(""), /handled the input locally/i);
});

test("a quiet accepted prompt survives ten minutes of busy RPC; length delivers its partial output", async t => {
	const run = dispatchFixture(t);
	run.start();
	await Promise.resolve();
	await run.tick(601_000);
	assert.deepEqual(run.counts(), { prompts: 1, probes: 1, kills: 0 });
	assert.equal(run.instance.meta.status, "running");
	assert.equal(run.guards[0].event?.eventType, "stall");
	assert.equal(run.guards[0].event?.silenceSeconds, 600);
	run.finish("length");
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	assert.equal(run.instance.meta.outputTruncated, true);
	assert.equal(run.instance.finalOutput, "partial answer");
	assert.match(run.notices.join(""), /truncated/i);
});

test("a model can write the exact local notice without changing its origin", async t => {
	const run = dispatchFixture(t);
	run.start();
	await Promise.resolve();
	run.finish("stop", HANDLED_NOTICE);
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	assert.equal(run.instance.finalOutput, HANDLED_NOTICE);
	assert.equal(run.instance.meta.handledLocally, undefined);
	assert.equal(run.guards[0].event?.handledLocally, undefined);
	const { localNotice, report } = run.check();
	assert.equal(localNotice, undefined);
	assert.deepEqual(report, { origin: "subagent", text: HANDLED_NOTICE });
	assert.match(run.notices[0], /has completed/);
	assert.doesNotMatch(run.notices[0], /handled the input locally/);
});

test("supplements require the live prompt and cannot replace or impersonate the answer", async t => {
	const run = dispatchFixture(t);
	run.start();
	await Promise.resolve();
	const text = '  {"eventType":"completion","summary":"read me"}\nexact body  ';
	run.supplement(text, "previous-prompt");
	run.supplement("  ");
	run.supplement(text);
	run.supplement(text);
	assert.deepEqual(run.guards.map(guard => guard.event?.eventType), ["report", "report"]);
	assert.notEqual(run.guards[0].key, run.guards[1].key);
	assert.deepEqual(run.guards[0].event?.message, { origin: "subagent", text });
	assert.doesNotMatch(run.notices.join(""), /read me|exact body/);
	assert.equal(run.instance.delivery?.staged, undefined);
	assert.equal(run.instance.meta.status, "running");
	run.finish("stop", "first segment");
	await run.tick(500);
	run.emit({ type: "message_start", message: { role: "user", content: "steer" } });
	assert.equal(run.instance.delivery?.staged, undefined);
	await run.tick(500);
	await run.tick(500);
	assert.equal(run.instance.meta.status, "running");
	run.emit({ type: "turn_start" });
	run.finish("stop", "answer to steer");
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	run.supplement("late");
	assert.equal(run.instance.finalOutput, "answer to steer");
	assert.equal(run.counts().prompts, 1);
	assert.deepEqual(run.guards.map(guard => guard.event?.eventType), ["report", "report", "completion"]);
	assert.equal(run.guards[0].event?.runRef, run.guards[2].event?.runRef);
});

test("silent tools warn once per stretch; polls do not rearm and approval waits suspend the clock", async t => {
	const run = dispatchFixture(t);
	run.start(2);
	await Promise.resolve();
	run.emit({ type: "tool_execution_start", toolName: "fixture" });
	await run.tick(2_000);
	await run.tick(4_000);
	assert.equal(run.notices.length, 1);
	assert.equal(run.guards[0].isLive(), true);
	run.emit({ type: "tool_execution_update", toolName: "fixture" });
	assert.equal(run.guards[0].isLive(), false);
	await run.tick(2_000);
	assert.equal(run.notices.length, 2);
	run.setApproval(true);
	assert.equal(run.guards[1].isLive(), false);
	await run.tick(10_000);
	run.setApproval(false);
	await run.tick(500); // The approval broker's next poll observes the release.
	await run.tick(1_999);
	assert.equal(run.notices.length, 2);
	await run.tick(1);
	assert.equal(run.notices.length, 3);
	assert.equal(run.counts().kills, 0);
	run.finish("stop");
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	await run.tick(10_000);
	assert.deepEqual(run.guards.map(guard => guard.event?.eventType), ["stall", "stall", "stall", "completion"]);
});

for (const mode of ["disabled", "retired"] as const) {
	test(`silence reminders stay off when ${mode}`, async t => {
		const run = dispatchFixture(t);
		run.start(mode === "disabled" ? 0 : 2);
		await Promise.resolve();
		if (mode === "retired") run.instance.delivery!.cancel.abort();
		run.supplement("still working");
		await run.tick(700_000);
		assert.deepEqual(run.guards.map(guard => guard.event?.eventType), mode === "disabled" ? ["report"] : []);
		run.finish("stop");
		await run.tick(500);
		await run.tick(500);
		await run.instance.runPromise;
	});
}

test("stream previews stop at the first newline or overflow and reset between tools", async t => {
	const run = dispatchFixture(t);
	run.start();
	const stream = (delta: string) => run.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
	const tool = () => run.emit({ type: "tool_execution_start", toolName: "fixture" });
	const preview = () => run.instance.displayItems.at(-1)?.text;
	const full = "a".repeat(200);
	stream(full);
	assert.equal(preview(), full);
	stream("\nmore");
	stream("ignored");
	assert.equal(preview(), full);
	tool();
	stream(full.slice(1));
	stream("ab\n");
	stream("more".repeat(10_000));
	assert.equal(preview(), full + "...");
	tool();
	stream("first\n" + "next\n".repeat(10_000));
	stream("more");
	assert.equal(preview(), "first");
	run.finish("stop");
	await Promise.resolve();
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
	assert.equal(run.instance.finalOutput, "partial answer");
});

test("progress callbacks retain their text and usage after subsequent child events", async t => {
	const run = dispatchFixture(t);
	const progress: { displayItems: unknown; usage: unknown }[] = [];
	run.start(undefined, ({ details }) => progress.push(details));
	const stream = (delta: string) => run.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
	stream("first");
	stream(" second");
	run.emit({ type: "agent_end", messages: [{ role: "assistant", usage: { input: 12, output: 1 } }] });

	assert.deepEqual(run.instance.displayItems, [{ type: "text", text: "first second" }]);
	assert.equal(run.instance.usage.input, 12);
	assert.equal(progress.length, 2);
	assert.deepEqual(progress[0]!.displayItems, [{ type: "text", text: "first" }]);
	assert.deepEqual(progress[1]!.displayItems, [{ type: "text", text: "first second" }]);
	assert.deepEqual(progress.map(update => update.usage), [emptyUsage(), emptyUsage()]);

	run.finish("stop");
	await Promise.resolve();
	await run.tick(500);
	await run.tick(500);
	await run.instance.runPromise;
});
