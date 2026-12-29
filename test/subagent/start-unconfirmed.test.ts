import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import type { SubagentNoticeGuard } from "../../mpep/subagent/delivery/notices.ts";
import { terminalResultMeta, type TerminalResult } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, runningStatus, type Instance } from "../../mpep/subagent/pool.ts";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";

/** Drive the request matcher independently of Pi so replies, run events and exit can be reordered. */
function fixture(t: TestContext) {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	async function tick(ms: number, count = 1) {
		await flush();
		for (let i = 0; i < count; i++) {
			now += ms;
			t.mock.timers.tick(ms);
			await flush();
		}
	}

	const sessionId = randomUUID();
	const client = new RpcSubprocess(".", [], undefined, undefined, { id: sessionId });
	const send = (event: object) => client["handleData"](`${JSON.stringify(event)}\n`);
	const state = { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
	const prompts: string[] = [];
	let responsive = true;
	let probes = 0;
	const reply = (data: object, id = prompts[0], command = "prompt") => send({
		type: "response", id, command, success: true, data,
	});
	const close = () => client["handleClose"](1);
	const stops = t.mock.method(client, "killSync", close);
	Object.assign(client, {
		alive: true,
		proc: { stdin: {
			write(line: string, written: () => void) {
				const { type, id } = JSON.parse(line);
				written();
				if (type === "prompt") prompts.push(id);
				else if (type === "get_state") {
					probes++;
					if (responsive) reply(state, id, type);
				} else throw new Error(`Unexpected ${type}`);
			},
		} },
	});
	const item: Instance = {
		meta: {
			id: "worker-test", agent: "worker", task: "fixture", status: "running",
			sessionId, dispatchId: randomUUID(), createdAt: 1, updatedAt: 1, runStartedAt: 1,
		},
		dir: ".", client, displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	const pool = new InstancePool("synthetic");
	let active: InstancePool | undefined = pool;
	const generations = new WeakMap<Instance, number>();
	const pendingPrompts = new WeakSet<RpcSubprocess>();
	const needsReap = new WeakSet<RpcSubprocess>();
	const notices: { text: string; guard?: SubagentNoticeGuard }[] = [];
	const release = t.mock.fn();
	t.mock.method(pool, "ownershipState", () => "owned");
	const published = t.mock.method(pool, "finishDelivery", (instance: Instance, result: TerminalResult) => {
		instance.meta = terminalResultMeta(instance.meta, result);
		instance.finalOutput = result.output ?? "";
	});
	const dispatch = createRunDispatcher({
		activePool: () => active, generations, pendingPrompts, needsReap,
		deleteApprovals: { openRun: () => ({ hasPending: () => false, close: release }) } as unknown as DeleteApprovalBroker,
		queueNotice: (text, guard) => notices.push({ text, guard }),
	});
	dispatch(item, item.meta.task, pool);

	async function delayed() {
		await tick(120_001);
		assert.equal(runningStatus(item), "start_unconfirmed");
		assert.equal(item.meta.status, "running");
		assert.equal(item.delivery?.promptEndedAt, undefined);
		assert.equal(pendingPrompts.has(client), true, "abort must still require a confirmed stop");
		assert.equal(stops.mock.callCount(), 0);
		assert.equal(release.mock.callCount(), 0);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].guard?.isLive(), true);
	}
	async function finished(writes: number, kills = 0) {
		await item.runPromise;
		assert.equal(published.mock.callCount(), writes);
		assert.equal(stops.mock.callCount(), kills);
		assert.equal(needsReap.has(client), kills !== 0);
		assert.equal(prompts.length, 1);
		assert.equal(release.mock.callCount(), 1);
		assert.equal(pendingPrompts.has(client), false);
		assert.equal(client["pending"].size, 0);
		assert.equal(client["listeners"].size, 0);
		assert.equal(client["exitListeners"].size, 0);
		assert.ok(!item.delivery?.startUnconfirmed);
		const last = probes;
		await tick(60_000);
		assert.equal(probes, last);
	}
	return {
		item, state, notices, send, close, reply, tick, delayed, finished,
		stall: () => { responsive = false; },
		stopPending() {
			// Drive the confirmed-stop boundary without an OS process. As in beginAbort,
			// revoke publication first. The receipt remains pending until transport close.
			item.abortInitiated = true;
			item.delivery!.cancel.abort();
			assert.equal(pendingPrompts.has(client), true);
			assert.equal(runningStatus(item), "running");
			needsReap.add(client);
			client.killSync();
		},
		resume: () => { responsive = true; },
		reject: () => send({ type: "response", command: "prompt", id: prompts[0], success: false, error: "input rejected" }),
		end(aborted = false) {
			send({ type: "agent_end", messages: [{
				role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }],
			}] });
			send({ type: "agent_settled", aborted });
		},
		supersede: () => generations.set(item, 2),
		retire() {
			// Model the two distinct boundaries: retirement revokes publication, then
			// the owner closes RPC. Cancellation alone cannot prove writer exit.
			active = undefined;
			item.delivery!.cancel.abort();
		},
	};
}

test("one start warning survives busy/idle changes and unrelated IDs; run events do not forge a receipt", async t => {
	const run = fixture(t);
	await run.tick(115_000);
	run.send({ type: "compaction_end" });
	await run.tick(5_000);
	assert.equal(run.notices.length, 0, "forward progress resets preflight silence");
	await run.delayed();
	run.reply({ disposition: "started" }, "unrelated");
	run.state.isStreaming = true;
	await run.tick(5_000, 2);
	run.state.isStreaming = false;
	await run.tick(5_000, 25);
	assert.equal(run.notices.length, 1);
	assert.equal(runningStatus(run.item), "start_unconfirmed");
	run.send({ type: "agent_start" });
	assert.equal(run.notices[0].guard?.isLive(), false);
	run.end();
	await run.tick(500, 3);
	assert.equal(run.item.finalOutput, "");
	assert.equal(run.item.meta.status, "running");
	run.reply({ disposition: "started" });
	await run.tick(500, 2);
	await run.finished(1);
	assert.equal(run.item.finalOutput, "answer");
});

test("accepted, quiet work gets a silence reminder, not a start warning; aborted settlement suppresses prose", async t => {
	const run = fixture(t);
	run.state.isStreaming = true;
	run.reply({ disposition: "started" });
	await run.tick(600_000);
	assert.equal(run.notices.length, 1);
	assert.equal(run.notices[0].guard?.event?.eventType, "stall");
	assert.equal(runningStatus(run.item), "running");
	run.state.isStreaming = false;
	run.end(true);
	await run.tick(500, 2);
	await run.finished(1);
	assert.equal(run.item.finalOutput, "");
	assert.match(run.item.meta.lastError!, /aborted internally/);
});

test("pending abort revokes the warning before confirmed stop; a late frame cannot publish", async t => {
	const run = fixture(t);
	await run.delayed();
	run.stopPending();
	assert.equal(run.notices[0].guard?.isLive(), false);
	run.reply({ disposition: "started" });
	await run.finished(0, 1);
	assert.equal(run.notices.length, 1);
});

test("a late handled command disarms an outstanding probe without requiring an agent turn", async t => {
	const run = fixture(t);
	await run.delayed();
	run.stall();
	await run.tick(5_000);
	run.reply({ disposition: "handled" });
	await flush();
	assert.equal(run.notices[0].guard?.isLive(), false);
	run.resume();
	await run.tick(500);
	await run.finished(1);
	assert.match(run.item.finalOutput, /handled locally/);
});

test("a late queued receipt is not a result; a provider error after acceptance wins over prose", async t => {
	const run = fixture(t);
	await run.delayed();
	run.reply({ disposition: "queued" });
	await run.tick(500, 2);
	assert.equal(run.item.meta.status, "running");
	assert.equal(runningStatus(run.item), "running");
	run.send({ type: "turn_start" });
	run.send({ type: "agent_end", messages: [{
		role: "assistant", stopReason: "error", errorMessage: "fixture failure", content: [{ type: "text", text: "partial" }],
	}] });
	run.send({ type: "agent_settled", aborted: false });
	await run.tick(500, 2);
	await run.finished(1);
	assert.equal(run.item.finalOutput, "");
	assert.match(run.item.meta.lastError!, /fixture failure/);
});

for (const reason of ["rejection", "exit", "bad receipt", "session mismatch", "lost contact"] as const) {
	test(`unconfirmed start terminates on ${reason}, not on the timeout`, async t => {
		const run = fixture(t);
		await run.delayed();
		let expected: RegExp;
		switch (reason) {
			case "rejection":
				run.reject();
				expected = /input rejected/;
				break;
			case "exit":
				run.close();
				expected = /exited mid-run/;
				break;
			case "bad receipt":
				run.reply({ disposition: "invalid" });
				expected = /prompt disposition/;
				break;
			case "session mismatch":
				run.state.sessionId = randomUUID();
				await run.tick(5_000);
				expected = /sessionId mismatch/;
				break;
			case "lost contact":
				run.stall();
				await run.tick(5_000, 5);
				assert.equal(run.item.meta.status, "running");
				await run.tick(5_000);
				expected = /stopped answering/;
				break;
		}
		await run.finished(1, reason === "rejection" || reason === "exit" ? 0 : 1);
		assert.equal(run.notices[0].guard?.isLive(), false);
		assert.equal(run.notices.length, 2);
		assert.equal(run.item.meta.status, "recovered");
		assert.equal(run.item.meta.unread, true);
		assert.match(run.item.meta.lastError!, expected);
	});
}

for (const change of ["retirement", "generation", "session", "dispatch"] as const) {
	test(`a late receipt after ${change} cannot publish or replay a deferred warning`, async t => {
		const run = fixture(t);
		await run.delayed();
		if (change === "retirement") run.retire();
		if (change === "generation") run.supersede();
		if (change === "session") run.item.meta = { ...run.item.meta, sessionId: randomUUID() };
		if (change === "dispatch") run.item.meta.dispatchId = randomUUID();
		assert.equal(run.notices[0].guard?.isLive(), false);
		run.reply({ disposition: "started" });
		if (change === "retirement") run.close();
		else {
			run.end();
			await run.tick(500, 2);
		}
		await run.finished(0);
		assert.equal(run.notices.length, 1);
		assert.equal(run.item.finalOutput, "");
	});
}
