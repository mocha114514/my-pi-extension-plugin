import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { ASK_AVAILABILITY_COMMAND, registerWorkerAskAvailability } from "../../mpep/christina-mode/worker/control/ask-availability.ts";
import { createLaunchDefaults } from "../../mpep/christina-mode/worker/launch/settings.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { planWorkerLaunch } from "../../mpep/christina-mode/worker/launch/plan.ts";
import {
	ASK_CHANNEL_ENV, askChildEnv, askReplyPrompt, askResultDetails, createAskCard, createAskChannel,
	getAskBridge, readAskChannel, type AskBridge, type ChildAsk,
} from "../../mpep/shared/ask.ts";
import { setup as setupAsk } from "../ask/fixture.ts";

const config = { remindIntervalPercent: 0, stallTimeoutSeconds: 1, christinaPrompt: "", remindPrompt: "", filePath: "" };
const idle = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

// A deliberately absent archive and agent directory: neither the launch planner
// nor the in-memory transport needs a real installation, process or transcript.
function isolate(t: TestContext) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const cwd = join(tmpdir(), `christina-ask-${randomUUID()}`);
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	return cwd;
}

function parent() {
	const lifetime = new AbortController();
	const requests: ChildAsk[] = [];
	const cancelled: string[] = [];
	const bridge: AskBridge = {
		signal: lifetime.signal,
		register(request) {
			if (request.card.question === "reject") return;
			requests.push(request);
			return () => cancelled.push(request.card.questionId);
		},
	};
	return { bridge, requests, cancelled, lifetime };
}

test("Christina only issues a fresh direct channel for an active Ask provider and keeps the guard last", async t => {
	const cwd = isolate(t);
	const provider = parent();
	const ancestor = createAskChannel();
	const plan = (askBridge?: AskBridge) => planWorkerLaunch({
		cwd, dir: cwd, launchCwd: cwd, config, creationDefaults: createLaunchDefaults(),
		meta: { sessionId: "worker", cwd, createdAt: 0, updatedAt: 0 },
		existingFile: "unused.jsonl", sessionMatchesCwd: true, availableModels: [],
		workerStartupEnv: askChildEnv(ancestor), askBridge, checkCurrent() {},
	});
	const entry = fileURLToPath(new URL("../../mpep/ask/index.ts", import.meta.url));
	const guard = fileURLToPath(new URL("../../mpep/christina-mode/worker/managed-guard.ts", import.meta.url));
	const enabled = await plan(provider.bridge);
	const channel = readAskChannel(enabled.env);
	assert.ok(channel);
	assert.notEqual(channel, ancestor);
	assert.notEqual(readAskChannel((await plan(provider.bridge)).env), channel);
	assert.ok(enabled.args.includes(entry));
	assert.equal(enabled.args[enabled.args.lastIndexOf("--extension") + 1], guard);
	assert.equal(new ChristinaRpcClient(cwd, [], enabled.env).askChannel, channel);
	provider.lifetime.abort();
	for (const disabled of [await plan(), await plan(provider.bridge)]) {
		assert.equal(disabled.env[ASK_CHANNEL_ENV], "");
		assert.equal(disabled.args.includes(entry), false);
	}
});

/** Drive the real manager, mutation queue, JSONL matching and settlement gates.
 * Only the child process and the Ask provider are stand-ins. */
function fixture(t: TestContext, enabled = true) {
	const cwd = isolate(t);
	const provider = parent();
	let bridge: AskBridge | undefined = provider.bridge;
	const records: { kind: string; text?: string }[] = [];
	const notices: ChristinaWorkerEventPayload[] = [];
	const worker = new ChristinaWorkerManager("owner", "ask-test", cwd, cwd, config, undefined, "off", undefined, true, {
		askBridge: () => bridge,
		onStateChange() {},
		onWakeup: event => notices.push(event),
		onRunCompletion(event, output) {
			records.push({ kind: event.eventType, text: output?.text });
			return () => notices.push(event);
		},
	});
	const activity = worker["activity"];
	const channel = createAskChannel();
	const client = new ChristinaRpcClient(cwd, [], askChildEnv(enabled ? channel : undefined));
	const writes: Array<{ id: string; type: string; streamingBehavior?: string; message?: string }> = [];
	const wire = client as unknown as { proc: unknown; handleData(line: string): void };
	wire.proc = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write(line: string) { writes.push(JSON.parse(line)); } },
	};
	client.alive = true;
	worker["client"] = client;
	const off = client.onEvent(event => worker["handleRpcEvent"](client, event));
	t.after(() => { off(); activity.clearTimers(); });
	const inject = (...events: object[]) => wire.handleData(events.map(event => JSON.stringify(event) + "\n").join(""));
	const response = (index: number, data: unknown) => ({
		type: "response", command: writes[index]!.type, id: writes[index]!.id, success: true, data,
	});
	const boundary = (kind: "start" | "followUp") => activity.handleTaskBoundary({ kind, sessionId: worker.getSnapshot().sessionId });
	const start = () => {
		inject({ type: "agent_start" }, { type: "turn_start" });
		boundary("start");
	};
	const ask = (question: string, overrides = {}) => ({
		type: "tool_execution_end", toolName: "ask", toolCallId: "reusable-id", isError: false,
		result: { details: askResultDetails(channel, createAskCard(question, ["yes", "no"])) }, ...overrides,
	});
	const stop = (text: string, aborted = false) => inject(
		{ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: text }] },
		{ type: "agent_settled", aborted },
	);
	const settle = async () => {
		const index = writes.length;
		const probe = activity.confirmSettled(client, 0);
		assert.equal(writes[index]?.type, "get_state");
		inject(response(index, idle));
		await probe;
	};
	start();
	return {
		...provider, activity, worker, client, writes, records, notices, inject, ask, start, stop, settle, response, boundary,
		rebind(next: AskBridge | undefined) { bridge = next; },
	};
}

test("only accepted successful direct ask results park a task, never args, forwarded results or rejected cards", async t => {
	const f = fixture(t);
	f.inject(
		f.ask("not final", { type: "tool_execution_start" }), f.ask("failed", { isError: true }),
		f.ask("other tool", { toolName: "ask_reply" }), f.ask("reject"),
		f.ask("wrong hop", { result: { details: askResultDetails(createAskChannel(), createAskCard("child")) } }),
	);
	assert.equal(f.requests.length, 0);
	f.stop("ordinary");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "ordinary" }]);
	assert.equal(f.worker.getSnapshot().status, "idle");
});

test("a channel-less worker completes normally even with a live provider", async t => {
	const f = fixture(t, false);
	f.worker.refreshAskAvailability();
	await tick();
	assert.equal(f.writes.length, 0);
	f.inject(f.ask("no route"));
	f.stop("done");
	await f.settle();
	assert.equal(f.requests.length, 0);
	assert.equal(f.notices[0]?.eventType, "worker_finished");
});

/** Use the worker's actual command registration as the RPC capability. */
function employeeTools(initial = ["read", "ask_reply", "bash", "ask"]) {
	let active = initial;
	let command!: { description: string; handler(args: string, ctx: { mode: string }): Promise<void> };
	let guard!: (event: { toolName: string }) => { block: boolean } | undefined;
	const pi = {
		getActiveTools: () => active,
		setActiveTools(names: string[]) { active = names; },
		registerCommand(name: string, options: typeof command) {
			assert.equal(name, ASK_AVAILABILITY_COMMAND);
			command = options;
		},
		on(name: string, handler: typeof guard) { if (name === "tool_call") guard = handler; },
	};
	registerWorkerAskAvailability(
		pi as unknown as Parameters<typeof registerWorkerAskAvailability>[0],
		askChildEnv(createAskChannel()),
	);
	return {
		commands: [{ name: ASK_AVAILABILITY_COMMAND, source: "extension", description: command.description }],
		active: pi.getActiveTools,
		apply: (args: string) => command.handler(args, { mode: "rpc" }),
		blocked: (toolName: string) => guard({ toolName })?.block === true,
	};
}

async function applyRoute(f: ReturnType<typeof fixture>, tools: ReturnType<typeof employeeTools>, state: "on" | "off") {
	await tick();
	const probe = f.writes.length - 1;
	assert.equal(f.writes[probe]?.type, "get_commands");
	f.inject(f.response(probe, { commands: tools.commands }));
	await tick();
	const control = f.writes[probe + 1]!;
	assert.equal(control.type, "prompt");
	assert.equal(control.message, `/${ASK_AVAILABILITY_COMMAND} ${state}`);
	assert.equal(control.streamingBehavior, undefined);
	assert.equal(f.writes.length, probe + 2, "ordinary work must wait for the control ACK");
	await tools.apply(state);
	f.inject(f.response(probe + 1, { disposition: "handled" }));
	await tick();
	return probe + 2;
}

test("a retained employee masks only upward Ask on rebind and restores it before ordinary dispatch", async t => {
	const f = fixture(t);
	const tools = employeeTools();
	const started = f.activity.runStartedAt;
	f.rebind(parent().bridge);
	f.worker.refreshAskAvailability();
	await tick();
	assert.equal(f.writes.length, 0, "normal reload does not modify the employee");

	f.rebind(undefined);
	f.worker.refreshAskAvailability();
	await tick();
	assert.equal(f.writes[0]?.type, "get_commands", "rebind alone starts synchronization");
	const ordinary = f.worker.sendInstruction("continue the same task", "steer");
	const steer = await applyRoute(f, tools, "off");
	assert.deepEqual(tools.active(), ["read", "ask_reply", "bash"]);
	assert.equal(tools.blocked("ask"), true);
	assert.equal(tools.blocked("ask_reply"), false);
	assert.equal(tools.blocked("bash"), false);
	assert.equal(f.writes[steer]?.message, "continue the same task");
	assert.equal(f.writes[steer]?.streamingBehavior, "steer");
	f.inject(f.response(steer, { disposition: "queued" }));
	await ordinary;
	assert.equal(f.activity.runStartedAt, started);
	f.stop("ordinary report");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "ordinary report" }]);

	// No explicit refresh: dispatch must also check the current bridge.
	const next = parent();
	f.rebind(next.bridge);
	const assignment = f.worker.sendInstruction("new task", "prompt");
	const prompt = await applyRoute(f, tools, "on");
	assert.deepEqual(tools.active(), ["read", "ask_reply", "bash", "ask"]);
	assert.equal(tools.blocked("ask"), false);
	assert.equal(f.writes[prompt]?.message, "new task");
	f.inject(f.response(prompt, { disposition: "started" }));
	await assignment;
	f.start();
	f.inject(f.ask("new parent"));
	assert.equal(next.requests.length, 1);
	assert.equal(f.worker["client"], f.client);
});

test("a question racing disable cannot report success, even when re-enabled before the ACK", async t => {
	const f = fixture(t);
	const tools = employeeTools(["read", "ask_reply"]);
	f.rebind(undefined);
	f.worker.refreshAskAvailability();
	await tick();
	f.inject(f.response(0, { commands: tools.commands }));
	await tick();
	assert.equal(f.writes[1]?.message, `/${ASK_AVAILABILITY_COMMAND} off`);
	f.inject(f.ask("failed", { isError: true }));
	assert.equal(f.notices.length, 0);
	f.inject(f.ask("unrouted question"), f.ask("another unrouted question"));
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_extension_error"]);
	assert.equal(f.requests.length, 0);
	await tools.apply("off");
	f.rebind(f.bridge);
	f.worker.refreshAskAvailability();
	f.inject(f.response(1, { disposition: "handled" }));
	await tick();
	assert.equal(f.writes[2]?.message, `/${ASK_AVAILABILITY_COMMAND} on`);
	await tools.apply("on");
	f.inject(f.response(2, { disposition: "handled" }));
	await tick();
	assert.deepEqual(tools.active(), ["read", "ask_reply"], "do not activate a previously excluded tool");
	f.stop("waiting text");
	await f.settle();
	assert.deepEqual(f.records, []);
	assert.equal(f.worker.getSnapshot().finalOutput, "");
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_extension_error"]);
	f.start();
	f.stop("next task");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "next task" }]);
});

test("approval blocks route changes; a legacy employee never receives an unsupported control prompt", async t => {
	const f = fixture(t);
	f.activity.setStatus("waiting_approval");
	f.rebind(undefined);
	f.worker.refreshAskAvailability();
	await assert.rejects(f.worker.sendInstruction("later", "prompt"), /deletion approval/);
	assert.equal(f.writes.length, 0);
	f.activity.setStatus("running");
	const next = f.worker.sendInstruction("ordinary", "followUp");
	await tick();
	assert.equal(f.writes[0]?.type, "get_commands");
	f.inject(f.response(0, { commands: [] }));
	await tick();
	assert.equal(f.writes[1]?.message, "ordinary");
	f.inject(f.response(1, { disposition: "queued" }));
	await next;
	f.inject(f.ask("old channel"));
	f.boundary("followUp");
	assert.deepEqual(f.records, []);
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_extension_error"]);
	await assert.rejects(f.worker.sendInstruction(`/${ASK_AVAILABILITY_COMMAND} on`, "prompt"), /Reserved/);
	assert.equal(f.writes.length, 2);
});

test("multiple cards share one task; a queued reply cannot complete it or consume a sibling", async t => {
	const f = fixture(t);
	const first = f.ask("one");
	f.inject(first, first, f.ask("two"));
	assert.equal(f.requests.length, 2);
	const [a, b] = f.requests;
	assert.equal(a!.taskId, b!.taskId);
	assert.match(a!.source, /w1/);
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.writes.length, 0);
	const reply = a!.deliver("yes");
	await tick();
	assert.deepEqual(f.writes[0], { ...askReplyPrompt("Christina", a!.card, "yes"), id: f.writes[0]!.id });
	f.inject({ ...f.response(0, { disposition: "started" }), id: "unrelated" });
	await assert.rejects(a!.deliver("duplicate"), /already/);
	f.inject(f.response(0, { disposition: "queued" }));
	assert.equal(await reply, "queued");
	f.stop("waiting on two");
	await f.settle();
	assert.equal(f.worker.getSnapshot().status, "waiting_answer");
	assert.equal(f.worker.getSnapshot().finalOutput, "");
	assert.deepEqual(f.records, []);
	assert.deepEqual(f.notices, []);
	await assert.rejects(f.worker.releaseIdle(), /waiting for an answer/);
	f.activity.lastActivityAt = 0;
	await f.activity["checkHeartbeat"]();
	assert.equal(f.writes.length, 2, "waiting does not drive the heartbeat or start another prompt");
	const wake = b!.deliver("no");
	await tick();
	assert.equal(f.writes[2]?.streamingBehavior, "steer");
	f.inject(f.response(2, { disposition: "started" }), { type: "agent_start" });
	f.boundary("start");
	assert.equal(await wake, "started");
	f.stop("actual final report");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "actual final report" }]);
	assert.deepEqual(f.cancelled, []);
	assert.equal(f.worker.getSnapshot().status, "idle");
});

for (const shared of [false, true]) {
	const scope = shared ? "shared signal" : "second call only";
	test(`ask_reply cancellation (${scope}) drops only the unwritten answer; its card can still resume the task`, async t => {
		const f = fixture(t);
		const foreground = setupAsk(t);
		const bridge = getAskBridge(foreground.pi, foreground.ctx);
		assert.ok(bridge);
		f.rebind(bridge);
		const first = f.ask("one"), second = f.ask("two");
		f.inject(first, second);
		const a = first.result.details.card, b = second.result.details.card;
		const reply = (questionId: string, answer: string, signal?: AbortSignal) =>
			foreground.call("ask_reply", { questionId, answer }, signal, answer);

		await assert.rejects(reply(b.questionId, "pre-cancelled", AbortSignal.abort()), { name: "AbortError" });
		assert.equal(f.writes.length, 0);
		const cancel = new AbortController();
		const sent = reply(a.questionId, "first", shared ? cancel.signal : new AbortController().signal);
		const queued = reply(b.questionId, "discard", cancel.signal);
		const results = Promise.allSettled([sent, queued]);
		await tick();
		assert.equal(f.worker["mutations"].size, 2);
		assert.equal(f.writes.length, 1);
		assert.equal(f.writes[0]!.message, askReplyPrompt("Christina", a, "first").message);

		// The original write still owns its ACK even when both calls share
		// the cancelled signal. Do not wait for that ACK to free the second slot.
		cancel.abort();
		await tick();
		assert.equal(bridge.signal.aborted, false);
		assert.equal(f.worker["mutations"].size, 1);
		assert.ok(f.client.hasUnconfirmedPrompt());
		await assert.rejects(reply(a.questionId, "duplicate"), /already/);
		f.inject(f.response(0, { disposition: "queued" }));
		await tick();
		assert.equal(f.writes.length, 1);
		const [accepted, cancelled] = await results;
		assert.equal(accepted.status, "fulfilled");
		assert.partialDeepStrictEqual(accepted.value.details, { questionId: a.questionId, receipt: "queued" });
		assert.equal(cancelled.status, "rejected");
		assert.equal(cancelled.reason.name, "AbortError");
		assert.equal(f.client.hasOutstandingRemoteCommands(), false);

		f.stop("waiting for two");
		await f.settle();
		assert.equal(f.worker.getSnapshot().status, "waiting_answer");
		assert.deepEqual(f.records, []);

		// This time the same card's answer has been written. Cancelling its
		// caller cannot turn a delayed started ACK into a retryable failure.
		const afterWrite = new AbortController();
		const retry = reply(b.questionId, "replacement", afterWrite.signal);
		await tick();
		assert.equal(f.writes[2]!.message, askReplyPrompt("Christina", b, "replacement").message);
		afterWrite.abort();
		assert.ok(f.client.hasUnconfirmedPrompt());
		f.inject(f.response(2, { disposition: "started" }), { type: "agent_start" });
		f.boundary("start");
		assert.partialDeepStrictEqual((await retry).details, { questionId: b.questionId, receipt: "started" });
		f.stop("finished");
		await f.settle();
		assert.deepEqual(f.records, [{ kind: "worker_finished", text: "finished" }]);
	});
}

test("cancelling an Ask during readiness releases the caller, not the shared startup barrier", async t => {
	const f = fixture(t);
	f.inject(f.ask("one"));
	const question = f.requests[0]!;
	const ready = Promise.withResolvers<void>();
	f.worker["startupPromise"] = ready.promise;
	const cancel = new AbortController();
	const pending = assert.rejects(question.deliver("discard", cancel.signal), { name: "AbortError" });
	await tick();
	cancel.abort();
	await tick();
	assert.equal(f.worker["mutations"].size, 0);
	await pending;
	const retry = question.deliver("retry");
	await tick();
	assert.equal(f.writes.length, 0);
	ready.resolve();
	await tick();
	assert.equal(f.writes.length, 1);
	assert.equal(f.writes[0]!.message, askReplyPrompt("Christina", question.card, "retry").message);
	f.inject(f.response(0, { disposition: "queued" }));
	assert.equal(await retry, "queued");
});

test("bridge retirement still revokes both cards without clearing an unconfirmed write", async t => {
	const f = fixture(t);
	f.inject(f.ask("one"), f.ask("two"));
	const signal = new AbortController().signal;
	const replies = Promise.allSettled(f.requests.map(request => request.deliver("yes", signal)));
	await tick();
	assert.equal(f.writes.length, 1);
	f.lifetime.abort();
	const [first, second] = await replies;
	assert.equal(first!.status, "rejected");
	assert.equal(first!.reason.name, "RpcDeliveryUnknownError");
	assert.equal(second!.status, "rejected");
	assert.equal(second!.reason.name, "AbortError");
	assert.equal(signal.aborted, false);
	assert.deepEqual(f.cancelled, f.requests.map(request => request.card.questionId));
	assert.ok(f.client.hasUnconfirmedPrompt());
	f.inject(f.response(0, { disposition: "queued" }));
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
	assert.equal(f.writes.length, 1);
	assert.equal(f.activity.hasPendingAnswers, false);
	await assert.rejects(f.requests[1]!.deliver("retry"), /no longer active/);
});

test("a matched queued ACK commits before a terminal event in the same RPC read", async t => {
	const f = fixture(t);
	f.inject(f.ask("final question"));
	const reply = f.requests[0]!.deliver("yes");
	await tick();
	f.inject(
		f.response(0, { disposition: "queued" }),
		{ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "resolved" }] },
		{ type: "agent_settled", aborted: false },
	);
	assert.equal(await reply, "queued");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "resolved" }]);
	assert.deepEqual(f.cancelled, []);
});

test("settlement during reply preflight, a stale idle sample and a same-read restart cannot finalize waiting text", async t => {
	const f = fixture(t);
	f.inject(f.ask("one"), f.ask("two"));
	const first = f.requests[0]!;
	const answering = first.deliver("reply");
	await tick();
	f.stop("intermediate");
	const stale = f.activity.confirmSettled(f.client, 0);
	assert.equal(f.worker.getSnapshot().status, "waiting_answer");
	f.inject(f.response(0, { disposition: "started" }), f.response(1, idle), { type: "agent_start" });
	f.boundary("start");
	await stale;
	assert.equal(await answering, "started");
	assert.equal(f.worker.getSnapshot().status, "running");
	f.inject(f.ask("three"));
	assert.equal(f.requests[2]!.taskId, first.taskId);
	f.stop("still waiting");
	await f.settle();
	assert.equal(f.worker.getSnapshot().status, "waiting_answer");
	assert.deepEqual(f.records, []);
	assert.deepEqual(f.cancelled, []);
});

test("unaccepted receipts keep the card retryable; approval gates remain independent", async t => {
	const f = fixture(t);
	f.inject(f.ask("pending"));
	const question = f.requests[0]!;
	f.activity.setStatus("waiting_approval");
	await assert.rejects(question.deliver("no"), /deletion approval/);
	assert.equal(f.writes.length, 0);
	f.activity.setStatus("running");
	for (const data of [{ disposition: "handled" }, {}, undefined]) {
		const reply = question.deliver("no");
		await tick();
		f.inject(f.response(f.writes.length - 1, data));
		await assert.rejects(reply, /did not confirm/);
	}
	f.stop("not finished");
	await f.settle();
	assert.equal(f.worker.getSnapshot().status, "waiting_answer");
	f.lifetime.abort();
	assert.deepEqual(f.cancelled, [question.card.questionId]);
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.deepEqual(f.records, []);
	const replacement = parent();
	f.rebind(replacement.bridge);
	await assert.rejects(question.deliver("late"), /no longer active/);
	f.start();
	f.inject(f.ask("fresh"));
	assert.notEqual(replacement.requests[0]!.taskId, question.taskId);
});

test("provider retirement during work cannot turn waiting text into a report for the new parent", async t => {
	const f = fixture(t);
	f.inject(f.ask("old provider"));
	const old = f.requests[0]!;
	const replacement = parent();
	f.rebind(replacement.bridge);
	await assert.rejects(old.deliver("wrong provider"), /no longer active/);
	f.lifetime.abort();
	f.stop("waiting on the retired provider");
	await f.settle();
	assert.deepEqual(f.records, []);
	assert.deepEqual(f.cancelled, [old.card.questionId]);
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(replacement.requests.length, 0);
	f.start();
	f.stop("normal task");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "normal task" }]);
});

test("revoking an earlier card does not hide a later delivery failure on the same task", async t => {
	const f = fixture(t);
	f.inject(f.ask("before reload"));
	f.lifetime.abort();
	f.rebind({ signal: new AbortController().signal, register() { throw new Error("retired inbox"); } });
	f.inject(f.ask("racing reload"));
	f.stop("not a report");
	await f.settle();
	assert.deepEqual(f.notices.map(event => event.eventType), ["worker_extension_error"]);
	assert.deepEqual(f.records, []);
});

test("only the original client generation can accept a reply, even if the slot and session are unchanged", async t => {
	const f = fixture(t);
	f.inject(f.ask("before restart"));
	const old = f.requests[0]!;
	f.worker["advanceGeneration"]();
	assert.deepEqual(f.cancelled, [old.card.questionId]);
	await assert.rejects(old.deliver("after restart"), /no longer active/);
	assert.equal(f.writes.length, 0);
});

test("an ordinary prompt that wakes a parked employee revokes the old task at the started ACK", async t => {
	const f = fixture(t);
	f.inject(f.ask("parked"));
	f.stop("pause");
	await f.settle();
	const old = f.requests[0]!;
	const fresh = f.worker.sendInstruction("new task", "prompt");
	await tick();
	assert.equal(f.writes[1]!.streamingBehavior, "followUp");
	f.inject(f.response(1, { disposition: "started" }));
	await fresh;
	await assert.rejects(old.deliver("stale"), /no longer active/);
	assert.deepEqual(f.cancelled, [old.card.questionId]);
	f.start();
	f.stop("new report");
	await f.settle();
	assert.deepEqual(f.records, [{ kind: "worker_finished", text: "new report" }]);
});

test("a real follow-up invalidates the old task, including an answer queued behind a dispatch", async t => {
	const f = fixture(t);
	f.inject(f.ask("previous"));
	const previous = f.requests[0]!;
	const next = f.worker.sendInstruction("independent task", "followUp");
	await tick();
	const stale = previous.deliver("too late");
	f.inject(f.response(0, { disposition: "queued" }));
	f.boundary("followUp");
	await next;
	await assert.rejects(stale, /no longer active/);
	assert.equal(f.writes.length, 1);
	assert.deepEqual(f.cancelled, [previous.card.questionId]);
	f.inject(f.ask("new task"));
	assert.notEqual(f.requests[1]!.taskId, previous.taskId);
	f.stop("interrupted", true);
	await f.settle();
	assert.deepEqual(f.records.map(event => event.kind), ["worker_aborted"]);
	assert.equal(f.cancelled.length, 2);
});
