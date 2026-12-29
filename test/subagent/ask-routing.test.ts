import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
	askChildEnv, askReplyPrompt, askResultDetails, createAskCard, createAskChannel, getAskBridge,
	type AskBridge, type AskCard, type ChildAsk,
} from "../../mpep/shared/ask.ts";
import { RpcFrameTooLargeError, RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";
import { framePrompt, framePromptSeal } from "../../mpep/subagent/rpc/command-work.ts";
import { frameReport } from "../../mpep/subagent/rpc/report.ts";
import type { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { terminalResultMeta } from "../../mpep/subagent/mailbox/result.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { createRunDispatcher } from "../../mpep/subagent/delivery/dispatcher.ts";
import { planChildAsk } from "../../mpep/subagent/startup/spawn-policy.ts";
import { setup as setupAsk } from "../ask/fixture.ts";

test("Ask is independent of role and requires both a live parent and an enabled plugin", () => {
	const enabled = () => true;
	const first = planChildAsk(true, enabled)!;
	assert.ok(first.extension.endsWith(join("ask", "index.ts")));
	assert.notEqual(first.channel, planChildAsk(true, enabled)?.channel);
	assert.equal(planChildAsk(false, enabled), undefined);
	assert.equal(planChildAsk(true, () => false), undefined);
});

interface Command {
	id: string;
	type: string;
	message: string;
	streamingBehavior?: string;
}

/** Real JSONL matching and dispatcher. Replace only the child's stdio, lease and
 * publication boundary; no test sessions or real plugin preferences are needed. */
function fixture(t: TestContext, parent?: AskBridge, stallTimeoutSeconds = 600) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const sessionId = randomUUID();
	const dispatchId = randomUUID();
	const channel = createAskChannel();
	const token = `guard:${randomUUID()}`;
	const client = new RpcSubprocess(".", [], askChildEnv(channel), undefined, { id: sessionId });
	const wire = client as unknown as { handleData(line: string): void; proc: object };
	Object.assign(client, { alive: true, capabilityToken: token, childCapabilities: { guard: "registered", bash: null } });
	const send = (event: object) => wire.handleData(`${JSON.stringify(event)}\n`);
	const respond = (command: Command, data: object) => send({
		type: "response", id: command.id, command: command.type, success: true, data,
	});
	let busy = true;
	let probes = 0;
	let seals = 0;
	const prompts: Command[] = [];
	wire.proc = {
		stdin: {
			write(line: string, written: () => void) {
				const command: Command = JSON.parse(line);
				written();
				if (command.type === "get_state") {
					probes++;
					respond(command, { sessionId, isStreaming: busy, isCompacting: false, pendingMessageCount: 0 });
				} else if (command.message.startsWith(framePromptSeal(token, ""))) {
					assert.equal(command.message, framePromptSeal(token, promptId));
					seals++;
					respond(command, { disposition: "handled" });
				} else prompts.push(command);
			},
		},
	};
	const instance: Instance = {
		meta: {
			id: "worker-review", agent: "worker", sessionId, dispatchId, task: "original",
			status: "running", createdAt: 1, updatedAt: 1,
		},
		dir: ".", client, displayItems: [], usage: emptyUsage(), finalOutput: "",
	};
	const pool = new InstancePool("ask-routing");
	type Ownership = ReturnType<InstancePool["ownershipState"]>;
	let ownership: Ownership = "owned";
	t.mock.method(pool, "ownershipState", () => ownership);
	t.mock.method(pool, "list", () => [instance]);
	t.mock.method(pool, "finishDelivery", (_item: Instance, result: Parameters<InstancePool["finishDelivery"]>[1]) => {
		instance.meta = terminalResultMeta(instance.meta, result);
		instance.finalOutput = result.output ?? "";
	});
	const kills = t.mock.method(client, "killSync", () => undefined);
	const pending = new Map<string, ChildAsk>();
	const cancelled: string[] = [];
	const lifetime = new AbortController();
	const bridge: AskBridge = {
		signal: lifetime.signal,
		register(request) {
			const id = request.card.questionId;
			if (pending.has(id) || request.card.question === "reject") return;
			pending.set(id, request);
			return () => { pending.delete(id); cancelled.push(id); };
		},
	};
	const notices: string[] = [];
	const generations = new WeakMap<Instance, number>();
	const approvals = { hasPending: () => false, close() {} };
	const dispatch = createRunDispatcher({
		activePool: () => pool, generations, askBridge: () => parent ?? bridge,
		deleteApprovals: { openRun: () => approvals } as unknown as DeleteApprovalBroker,
		needsReap: new WeakSet(), pendingPrompts: new WeakSet(), queueNotice: message => notices.push(message),
	});
	dispatch(instance, instance.meta.task, pool, stallTimeoutSeconds);
	const promptId = prompts[0]!.message.split("\n", 1)[0]!.slice(-36);
	assert.equal(prompts[0]!.message, framePrompt(token, promptId, "original"));
	assert.equal(prompts[0]!.streamingBehavior, "followUp");
	respond(prompts[0]!, { disposition: "started" });
	send({ type: "agent_start" });
	return {
		client, instance, pending, prompts, notices, cancelled, lifetime, pool, generations, approvals, send, respond,
		setOwnership: (state: Ownership) => { ownership = state; },
		supplement(message: string) {
			send({ type: "extension_ui_request", method: "notify", id: randomUUID(),
				message: frameReport(token, promptId, message) });
		},
		counts: () => ({ probes, seals, kills: kills.mock.callCount() }),
		ask(card: AskCard, extra: object = {}, route = channel) {
			send({ type: "tool_execution_end", toolName: "ask", isError: false,
				result: { details: askResultDetails(route, card) }, ...extra });
		},
		start() { busy = true; send({ type: "turn_start" }); },
		end(text: string) {
			busy = false;
			send({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }] });
			send({ type: "agent_settled", aborted: false });
			send({ type: "extension_ui_request", method: "notify", id: randomUUID(),
				message: `mpep:subagent-command-work:${token}:${JSON.stringify({ promptId, open: false, pending: 0 })}` });
		},
		async answer(card: AskCard, disposition: string) {
			const result = pending.get(card.questionId)!.deliver("yes");
			await flush();
			const reply = prompts.at(-1)!;
			assert.equal(reply.streamingBehavior, "steer");
			assert.equal(reply.message, framePrompt(token, promptId, askReplyPrompt("subagent supervisor", card, "yes").message));
			respond(reply, { disposition });
			return result;
		},
		async tick(count = 2) {
			await flush();
			for (let i = 0; i < count; i++) {
				t.mock.timers.tick(500);
				await flush();
			}
		},
	};
}

test("only registered questions from the actual child hold its original dispatch", async t => {
	const run = fixture(t);
	const card = createAskCard("one");
	run.ask(card, { isError: true });
	run.ask(card, { toolName: "ask_reply" });
	run.ask(card, {}, createAskChannel());
	run.ask(createAskCard("reject"));
	assert.equal(run.pending.size, 0);
	run.ask(card, { source: "fake", taskId: "fake" });
	run.ask(card);
	const registered = run.pending.get(card.questionId)!;
	assert.equal(registered.source, run.instance.meta.id);
	assert.equal(registered.taskId, run.instance.meta.dispatchId);
	await run.tick();
	assert.ok(!run.instance.delivery?.waitingAnswer, "asking does not pause ongoing work");
	assert.equal(await run.answer(card, "queued"), "queued");
	run.start();
	run.end("final");
	await run.tick();
	assert.equal(run.instance.finalOutput, "final");
	assert.equal(run.counts().seals, 1);
	assert.deepEqual(run.cancelled, []);
	await assert.rejects(registered.deliver("replay"));
});

test("deferred Ask registration holds idle settlement and reuses the original question exactly once", async t => {
	const run = fixture(t);
	const card = createAskCard("deferred");
	run.setOwnership("retry");
	run.ask(card);
	run.ask(card);
	run.end("not final");
	await run.tick(24);
	assert.equal(run.pending.size, 0);
	assert.equal(run.counts().seals, 0);
	assert.equal(run.instance.delivery?.staged, undefined);
	assert.equal(run.instance.meta.status, "running");
	run.setOwnership("owned");
	await run.tick();
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(run.pending.size, 1);
	assert.equal(await run.answer(card, "started"), "started");
	run.pending.delete(card.questionId); // The shared inbox consumes the positive receipt.
	run.start();
	run.ask(card);
	run.end("delivered");
	await run.tick();
	assert.equal(run.pending.size, 0);
	assert.equal(run.instance.finalOutput, "delivered");
});

for (const disposition of ["queued", "started"] as const) {
	test(`Ask needs ownership before sending, but a confirmed ${disposition} cannot be sent again on retry`, async t => {
		const run = fixture(t);
		const card = createAskCard("answer");
		run.ask(card);
		const request = run.pending.get(card.questionId)!;
		run.setOwnership("retry");
		await assert.rejects(request.deliver("first"), /No answer was sent/);
		assert.equal(run.counts().probes, 0);
		run.setOwnership("owned");
		const verifying = request.deliver("second");
		run.setOwnership("retry");
		await assert.rejects(verifying, /No answer was sent/);
		assert.equal(run.prompts.length, 1);
		run.setOwnership("owned");
		const accepted = request.deliver("third");
		await flush();
		assert.equal(run.prompts.length, 2);
		run.setOwnership("retry");
		run.respond(run.prompts[1]!, { disposition });
		assert.equal(await accepted, disposition);
		run.setOwnership("owned");
		await assert.rejects(request.deliver("replay"), /no longer available/);
		assert.equal(run.prompts.length, 2);
		run.start();
		run.end("final");
		await run.tick();
		assert.equal(run.instance.finalOutput, "final");
	});
}

for (const reason of ["cancelled", "superseded", "lost", "provider closed"]) {
	test(`deferred questions cannot migrate after the original dispatch is ${reason}`, async t => {
		const run = fixture(t);
		run.setOwnership("retry");
		run.ask(createAskCard("deferred"));
		run.end("not a result");
		if (reason === "cancelled") run.instance.delivery!.cancel.abort();
		if (reason === "superseded") run.generations.set(run.instance, 2);
		if (reason === "lost") run.setOwnership("lost");
		if (reason === "provider closed") run.lifetime.abort();
		await run.tick(1);
		run.setOwnership("owned");
		await run.tick(3);
		assert.equal(run.pending.size, 0);
		assert.equal(run.prompts.length, 1);
		assert.equal(run.instance.finalOutput, "");
	});
}

test("an actual Ask wait suspends silence warnings and the confirmed answer starts a fresh interval", async t => {
	const run = fixture(t, undefined, 2);
	const card = createAskCard("decision");
	run.ask(card);
	await run.tick(4);
	assert.equal(run.notices.length, 1, "unrelated work can still stall before the child parks");
	run.end("not final");
	await run.tick(8);
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(run.notices.length, 1);
	const parked = run.counts();
	run.supplement(askReplyPrompt("subagent supervisor", card, "not an answer").message);
	await run.tick(5);
	assert.deepEqual(run.counts(), parked);
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(run.notices.length, 2);
	assert.match(run.notices[1], /one-way supplement/);
	assert.equal(await run.answer(card, "started"), "started");
	run.start();
	await run.tick(3);
	assert.equal(run.notices.length, 2);
	await run.tick(1);
	assert.equal(run.notices.length, 3);
	run.end("final");
	await run.tick();
	await run.instance.runPromise;
	assert.equal(run.instance.finalOutput, "final");
});

test("natural idle parks without probes or sealing; each answer wakes only its own question", async t => {
	const run = fixture(t);
	const first = createAskCard("one");
	const second = createAskCard("two");
	run.ask(first);
	run.ask(second);
	run.end("not final");
	await run.tick();
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(run.instance.delivery?.staged, undefined);
	assert.equal(run.instance.meta.status, "running");
	assert.deepEqual(await run.pool.sweepUndecided(), []);
	await run.tick(30);
	assert.deepEqual(run.counts(), { probes: 2, seals: 0, kills: 0 });
	assert.deepEqual(run.notices, []);
	await assert.rejects(run.answer(first, "handled"), /did not confirm/);
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(await run.answer(second, "started"), "started");
	assert.equal(run.instance.delivery?.waitingAnswer, false);
	run.start();
	run.end("one remaining");
	await run.tick();
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	const receipt = run.pending.get(first.questionId)!.deliver("answer");
	await flush();
	run.start();
	run.end("real final");
	await run.tick();
	assert.equal(run.counts().seals, 0, "an outstanding reply receipt holds the seal");
	run.respond(run.prompts.at(-1)!, { disposition: "started" });
	await receipt;
	await run.tick();
	assert.equal(run.instance.meta.status, "awaiting_decision");
	assert.equal(run.instance.finalOutput, "real final");
	assert.equal(run.notices.length, 1);
	assert.equal(run.counts().seals, 1);
});

/** Exercise the real ask_reply tool and inbox against the fake child wire. */
async function parentQuestion(t: TestContext) {
	const parent = setupAsk(t, "rpc");
	const bridge = getAskBridge(parent.pi, parent.ctx);
	assert.ok(bridge);
	const run = fixture(t, bridge);
	const card = createAskCard("Which path?");
	run.ask(card);
	run.end("waiting");
	await run.tick();
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	const reply = (answer: string, signal?: AbortSignal) =>
		parent.call("ask_reply", { questionId: card.questionId, answer }, signal, randomUUID());
	return { run, reply };
}

test("ask_reply cancellation before a write leaves the question open for a fresh decision", async t => {
	const { run, reply } = await parentQuestion(t);
	const before = run.counts().probes;
	await assert.rejects(reply("not started", AbortSignal.abort()), { name: "AbortError" });
	assert.equal(run.counts().probes, before);

	// The fake get_state response is synchronous, but its await has not resumed.
	const call = new AbortController();
	const cancelled = assert.rejects(reply("withdrawn", call.signal), { name: "AbortError" });
	assert.equal(run.counts().probes, before + 1);
	call.abort();
	await flush();
	assert.equal(run.prompts.length, 1, "only the original task was written");
	await cancelled;
	assert.equal(run.client.hasPendingAskReply, false);
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	assert.equal(run.instance.delivery?.cancel.signal.aborted, false);

	const retry = reply("fresh choice");
	await flush();
	assert.equal(run.prompts.length, 2);
	assert.match(run.prompts[1]!.message, /fresh choice/);
	assert.doesNotMatch(run.prompts[1]!.message, /withdrawn/);
	run.respond(run.prompts[1]!, { disposition: "started" });
	await retry;
	await assert.rejects(reply("fresh choice"), /No pending/);
	run.start();
	run.end("final");
	await run.tick();
	assert.equal(run.instance.finalOutput, "final");
});

test("ask_reply cancellation after writing cannot revoke the child's positive receipt", async t => {
	const { run, reply } = await parentQuestion(t);
	const call = new AbortController();
	const sent = reply("original", call.signal);
	await flush();
	assert.equal(run.prompts.length, 2);
	call.abort();
	assert.equal(run.client.hasPendingAskReply, true);
	await assert.rejects(reply("replacement"), /already being sent/);
	run.respond(run.prompts[1]!, { disposition: "queued" });
	const result = await sent;
	assert.equal((result.details as { receipt: string }).receipt, "queued");
	await assert.rejects(reply("original"), /No pending/);
	assert.equal(run.prompts.length, 2);
	run.start();
	run.end("accepted");
	await run.tick();
	assert.equal(run.instance.finalOutput, "accepted");
});

for (const disposition of ["started", "queued"] as const) {
	test(`cancelled ask_reply keeps unknown delivery until the original late ${disposition} receipt`, async t => {
		const { run, reply } = await parentQuestion(t);
		const call = new AbortController();
		const timeout = assert.rejects(reply("original", call.signal), /awaiting confirmation/);
		await flush();
		assert.equal(run.prompts.length, 2);
		const command = run.prompts[1]!;
		call.abort();
		t.mock.timers.tick(120_001);
		await timeout;
		run.respond({ ...command, id: "unrelated" }, { disposition });
		assert.equal(run.client.hasPendingAskReply, true);
		await assert.rejects(reply("original"), /awaiting confirmation/);
		await assert.rejects(reply("different"), /different answer/);

		run.start();
		run.end("already completed");
		await run.tick();
		run.respond(command, { disposition });
		const parked = run.counts();
		await run.tick(10);
		assert.deepEqual(run.counts(), parked);
		assert.equal(run.instance.delivery?.waitingAnswer, true);
		assert.deepEqual(run.notices, []);

		// This retry only consumes a confirmed receipt; it has no write to cancel.
		const retry = new AbortController();
		const receipt = reply("original", retry.signal);
		retry.abort();
		assert.equal(((await receipt).details as { receipt: string }).receipt, disposition);
		await run.tick();
		assert.equal(run.prompts.length, 2);
		assert.equal(run.instance.finalOutput, "already completed");
	});
}

/** Expire only the caller. The underlying RPC may still report preflight
 * after a complete turn, or explicitly decline it much later. */
async function expiredReply(t: TestContext) {
	const run = fixture(t);
	const card = createAskCard("private choice");
	run.ask(card);
	run.end("waiting");
	await run.tick();
	const request = run.pending.get(card.questionId)!;
	const timeout = assert.rejects(request.deliver("original answer"), /awaiting confirmation/);
	await flush();
	assert.equal(run.prompts.length, 2);
	t.mock.timers.tick(120_001);
	await timeout;
	assert.equal(run.client.hasPendingAskReply, true);
	assert.equal(run.pending.get(card.questionId), request);
	return { run, request, command: run.prompts[1]! };
}

for (const disposition of ["started", "queued"] as const) {
	test(`late ${disposition} after timeout preserves an already completed turn on identical retry`, async t => {
		const { run, request, command } = await expiredReply(t);
		await assert.rejects(request.deliver("original answer"), /awaiting confirmation/);
		await assert.rejects(request.deliver("different"), /different answer/);
		run.start();
		run.end("actual completed result");
		await run.tick();
		assert.equal(run.counts().seals, 0);
		assert.equal(run.instance.finalOutput, "");
		run.respond(command, { disposition });
		assert.equal(run.client.hasPendingAskReply, false);
		assert.deepEqual(run.notices, [], "a late ACK alone cannot wake the parent");
		await assert.rejects(request.deliver("different"), /different answer/);
		assert.equal(await request.deliver("original answer"), disposition);
		await run.tick();
		assert.equal(run.prompts.length, 2);
		assert.equal(run.counts().seals, 1);
		assert.equal(run.instance.finalOutput, "actual completed result");
		assert.equal(run.notices.length, 1);
		assert.doesNotMatch(run.notices.join(""), /private choice|original answer/);
	});
}

for (const rejection of ["handled", "command error"]) {
	test(`late ${rejection} permits a genuine retry anchored after the intervening turn`, async t => {
		const { run, request, command } = await expiredReply(t);
		run.start();
		run.end("unrelated intermediate result");
		await run.tick();
		if (rejection === "handled") run.respond(command, { disposition: "handled" });
		else run.send({ type: "response", command: "prompt", id: command.id, success: false, error: "private error" });
		assert.equal(run.client.hasPendingAskReply, false);
		const retry = request.deliver(rejection === "handled" ? "original answer" : "corrected");
		await flush();
		assert.equal(run.prompts.length, 3);
		assert.notEqual(run.prompts[2]!.id, command.id);
		run.respond(command, { disposition: "started" }); // The superseded RPC cannot settle the retry.
		assert.equal(run.client.hasPendingAskReply, true);
		run.respond(run.prompts[2]!, { disposition: "queued" });
		assert.equal(await retry, "queued");
		await run.tick();
		assert.equal(run.counts().seals, 0, "a new write must wait for its own turn");
		assert.equal(run.instance.finalOutput, "");
		run.start();
		run.end("answer to the retry");
		await run.tick();
		assert.equal(run.instance.finalOutput, "answer to the retry");
		assert.equal(run.notices.length, 1);
	});
}

test("unknown or mismatched reply evidence cannot authorize another write; cancellation still retires it", async t => {
	const { run, request, command } = await expiredReply(t);
	run.respond(command, { disposition: "unknown" });
	run.send({ type: "response", id: command.id, command: "get_state", success: false });
	run.respond({ ...command, id: "unrelated" }, { disposition: "started" });
	await assert.rejects(request.deliver("original answer"), /awaiting confirmation/);
	assert.equal(run.prompts.length, 2);
	assert.equal(run.client.hasPendingAskReply, true);
	run.instance.delivery!.cancel.abort();
	run.respond(command, { disposition: "started" });
	await assert.rejects(request.deliver("original answer"), /no longer available/);
	await run.tick();
	assert.equal(run.pending.size, 0);
	assert.equal(run.instance.finalOutput, "");
	assert.deepEqual(run.notices, []);
});

test("a pending question cannot be auto-released while waiting; abort revokes its reply", async t => {
	const run = fixture(t);
	const card = createAskCard("decision");
	run.ask(card);
	run.end("pending");
	await run.tick(25);
	assert.equal(run.prompts.length, 1);
	assert.equal(run.counts().seals, 0);
	const request = run.pending.get(card.questionId)!;
	const delivery = request.deliver("late");
	run.instance.delivery!.cancel.abort();
	await assert.rejects(delivery);
	await run.tick();
	assert.deepEqual(run.cancelled, [card.questionId]);
	assert.equal(run.instance.delivery?.waitingAnswer, false);
	assert.equal(run.prompts.length, 1);
	assert.equal(run.counts().kills, 0);
	assert.deepEqual(run.notices, []);
});

test("a new generation supersedes delivery during async verification; approvals remain independent", async t => {
	const run = fixture(t);
	const card = createAskCard("decision");
	run.ask(card);
	run.approvals.hasPending = () => true;
	run.end("approval pending");
	await run.tick();
	assert.ok(!run.instance.delivery?.waitingAnswer);
	run.approvals.hasPending = () => false;
	await run.tick();
	assert.equal(run.instance.delivery?.waitingAnswer, true);
	const reply = run.pending.get(card.questionId)!.deliver("late");
	run.generations.set(run.instance, 2);
	await assert.rejects(reply, /no longer active/);
	assert.equal(run.prompts.length, 1);
	run.instance.delivery!.cancel.abort();
	await run.tick();
	assert.equal(run.pending.size, 0);
	assert.deepEqual(run.notices, []);
});

test("oversized frame interrupts an open question without exposing RPC content or stderr", async t => {
	const run = fixture(t);
	const card = createAskCard("private question");
	run.ask(card);
	run.end("not yet confirmed");
	await run.tick();
	const wire = run.client as unknown as { handleClose(code: null, error: Error): void };
	Object.assign(run.client, { buffer: "private frame", stderrTail: ["private stderr"] });
	wire.handleClose(null, new RpcFrameTooLargeError());
	await run.instance.runPromise;
	assert.deepEqual(run.cancelled, [card.questionId]);
	assert.equal(run.instance.meta.status, "recovered");
	assert.equal(run.instance.finalOutput, "");
	assert.match(run.instance.meta.lastError!, /RPC stdout frame exceeded the 67108864-character limit/);
	assert.match(run.notices.join(""), /interrupted.*frame exceeded/);
	assert.doesNotMatch([run.instance.meta.lastError, ...run.notices].join(""), /private|not yet confirmed|has completed/);
});

test("a retired provider cancels live registrations instead of reporting a successful result", async t => {
	const run = fixture(t);
	const card = createAskCard("decision");
	run.ask(card);
	run.end("not a result");
	await run.tick();
	const request = run.pending.get(card.questionId)!;
	run.lifetime.abort();
	await run.tick();
	assert.deepEqual(run.cancelled, [card.questionId]);
	assert.match(run.instance.meta.lastError!, /Ask provider closed/);
	assert.equal(run.instance.finalOutput, "");
	assert.equal(run.instance.meta.status, "recovered");
	await assert.rejects(request.deliver("late"));
	assert.equal(run.prompts.length, 1);
});
