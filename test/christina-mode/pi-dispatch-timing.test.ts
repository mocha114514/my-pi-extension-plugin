import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { after, before, mock, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { AskBridge, ChildAsk } from "../../mpep/shared/ask.ts";

// This test file runs in its own Node test process. Isolate it BEFORE importing
// Pi or the manager. All paths are deliberately absent; no archive is needed.
const env = process.env;
const root = join(process.cwd(), "vb-test", "round2-christina", randomUUID());
before(() => {
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TMP: root, TEMP: root, SystemRoot: env.SystemRoot,
	};
	mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		mock.method(childProcess, method, () => { throw new Error(`Unexpected ${method}`); });
	}
	syncBuiltinESMExports();
});
after(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	process.env = env;
});

function gate() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		pause() { entered.resolve(); return release.promise; },
		open: release.resolve,
	};
}

type Command = {
	id: string;
	type: string;
	message: string;
	streamingBehavior?: "steer" | "followUp";
};

/** Mirror only the response rules of Pi 1.11 rpc-mode.js, not its stdio loop.
 * Keep the original prompt promise separate from both the wire ACK and the
 * manager's waiter. Deferred execution can put all three on different clocks. */
function inMemoryRpc(session: AgentSession, inject: (value: object) => void, trace: string[], label: (s: string) => string) {
	const prompts = new Map<string, Promise<void>>();
	const errors = new Map<string, string>();
	const responses = new Map<string, string>();

	function write(line: string) {
		const { id, type, message, streamingBehavior } = JSON.parse(line) as Command;
		const success = (data?: unknown) => inject({ type: "response", id, command: type, success: true, data });
		if (type === "get_state") return success({
			sessionId: session.sessionId, isStreaming: session.isStreaming,
			isCompacting: session.isCompacting, pendingMessageCount: session.pendingMessageCount,
		});
		if (type === "get_session_stats") return success(session.getSessionStats());
		if (type === "abort_retry") {
			trace.push("abort_retry");
			session.abortRetry();
			return success();
		}
		assert.equal(type, "prompt");
		const name = label(message);
		trace.push(`${name}:${streamingBehavior}`);
		let acknowledged = false;
		const prompt = session.prompt(message, {
			source: "rpc", streamingBehavior,
			preflightResult(disposition) {
				acknowledged = true;
				responses.set(name, disposition);
				trace.push(`ack:${name}:${disposition}`);
				success({ disposition });
			},
		});
		prompts.set(name, prompt.then(() => {
			trace.push(`resolved:${name}`);
		}, (error: Error) => {
			errors.set(name, error.message);
			trace.push(`rejected:${name}`);
			if (acknowledged) return;
			responses.set(name, "error");
			trace.push(`error:${name}`);
			inject({ type: "response", id, command: type, success: false, error: error.message });
		}));
	}
	return { write, prompts, errors, responses };
}

type Scenario = "ask" | "retry" | "settled" | "idle";

interface AskTiming {
	holdInput?: boolean;
	holdB?: boolean;
	askOnB?: boolean;
	compaction?: "cancel" | "fail";
}

interface SettlementTiming {
	hookPrompt?: "extension" | "rpc";
	holdBInput?: boolean;
	holdC?: boolean;
	holdSettlement?: boolean;
}

async function fixture(t: TestContext, scenario: Scenario, timing: AskTiming & SettlementTiming = {}) {
	const ai = await import("@earendil-works/pi-ai");
	const sdk = await import("@earendil-works/pi-coding-agent");
	const { installAsk } = await import("../../mpep/ask/runtime.ts");
	const { askChildEnv, createAskChannel, askReplyPrompt } = await import("../../mpep/shared/ask.ts");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const { registerWorkerTaskBoundaries, decodeWorkerTaskBoundary } =
		await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");

	const cwd = join(root, randomUUID());
	const trace: string[] = [`Pi ${sdk.VERSION}`];
	const errors: string[] = [];
	const first = gate();
	const compact = gate();
	const settled = gate();
	const retry = Promise.withResolvers<void>();
	const input = gate();
	const bRequest = gate();
	const channel = askChildEnv(createAskChannel());
	Object.assign(process.env, channel);
	const questions: ChildAsk[] = [];
	const bridge: AskBridge = {
		signal: new AbortController().signal,
		register(question) {
			questions.push(question);
			const owner = questions.length === 1 ? "A" : "B";
			trace.push(`ask:${owner}`);
			return () => trace.push(`retired:${owner}`);
		},
	};
	const label = (text: string) => {
		if (text === "A" || text === "B" || text === "C") return text;
		if (questions.some(({ card }) => text === askReplyPrompt("Christina", card, "blue").message)) return "reply";
		return "context";
	};

	// The stock faux provider accepts anonymous requests. Require only our
	// runtime credential so its removal exercises Pi's actual auth preflight.
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider({ ...faux.provider, auth: { apiKey: ai.envApiKeyAuth("Offline", []) } });
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-only");
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: scenario === "ask", reserveTokens: 16_384, keepRecentTokens: 1 },
		retry: { enabled: scenario === "retry", maxRetries: 1, baseDelayMs: 30_000 },
	});
	let holdSettlement = scenario === "settled" || timing.holdSettlement;
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		extensionFactories: [registerWorkerTaskBoundaries, pi => {
			if (scenario === "ask") installAsk(pi, () => assert.fail("RPC has no widget"), channel);
			pi.on("session_before_compact", async ({ preparation }) => {
				await compact.pause();
				if (timing.compaction === "cancel") return { cancel: true };
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline summary" } };
			});
			pi.on("agent_settled", async () => {
				if (!holdSettlement) return;
				holdSettlement = false;
				trace.push("settled:enter");
				if (timing.hookPrompt) {
					// A hook must not await work that cannot begin until it returns.
					await session.prompt("C", {
						source: timing.hookPrompt, streamingBehavior: "followUp",
						preflightResult: result => trace.push(`hook:C:${result}`),
					});
					trace.push("hook:returned");
				}
				await settled.pause();
				trace.push("settled:leave");
			});
			pi.on("input", async event => {
				const name = label(event.text);
				trace.push(`input:${name}`);
				if ((timing.holdInput && name === "reply") || (timing.holdBInput && name === "B")) await input.pause();
			});
		}],
	});
	// Skip reload(): even with noExtensions it discovers packages and skills.
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	if (scenario === "ask") sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime, sessionManager,
		model: faux.getModel(), noTools: "builtin",
	});

	if (timing.compaction === "fail") {
		// Fail the real in-memory commit, not the hook (Pi catches hook errors).
		t.mock.method(sessionManager, "appendCompaction", () => { throw new Error("synthetic commit failure"); });
	}
	const reports: string[] = [];
	const config = { remindIntervalPercent: 0, stallTimeoutSeconds: 90, christinaPrompt: "", remindPrompt: "", filePath: "" };
	const worker = new ChristinaWorkerManager("owner", "timing", cwd, cwd, config, undefined, "off", undefined, true, {
		askBridge: () => bridge,
		onStateChange() {},
		onWakeup() {},
		onRunCompletion(event, output) {
			reports.push(output?.text ?? event.eventType);
			trace.push(`report:${reports.at(-1)}`);
			return () => {};
		},
	});
	const client = new ChristinaRpcClient(cwd, [], channel);
	const wire = client as unknown as { proc: unknown; handleData(data: string): void; handleClose(code: null): void };
	// Pause only the employee-to-parent direction. Preserve FIFO across
	// boundary notifications, public events and all correlated responses.
	let backlog: string[] | undefined;
	const inject = (event: object) => {
		const line = JSON.stringify(event) + "\n";
		if (backlog) backlog.push(line);
		else wire.handleData(line);
	};
	const pauseParent = () => {
		backlog = [];
		return () => {
			const lines = backlog!.join("");
			backlog = undefined;
			wire.handleData(lines);
		};
	};
	const rpc = inMemoryRpc(session, inject, trace, label);
	wire.proc = { exitCode: null, signalCode: null, stdin: { writable: true, write: rpc.write } };
	client.alive = true;
	worker["client"] = client;
	client.onWorkerRebind = () => worker.revokeQuestions();
	worker["meta"].sessionId = session.sessionId;
	worker["activity"].status = "idle";
	const offEvent = client.onEvent(event => worker["handleRpcEvent"](client, event));
	const offUI = client.onUIRequest((message, respond) => worker["handleUIRequest"](client, message, respond));
	t.after(async () => {
		first.open();
		compact.open();
		settled.open();
		input.open();
		bRequest.open();
		session.abortRetry();
		offEvent();
		offUI();
		worker["activity"].clearTimers();
		wire.handleClose(null);
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await modelRuntime.dispose();
		t.diagnostic(trace.join(" > "));
		assert.deepEqual(errors, []);
	});
	let notice = 0;
	await session.bindExtensions({
		mode: "rpc",
		uiContext: { notify(message: string) {
			const boundary = decodeWorkerTaskBoundary(message);
			if (boundary) trace.push(`boundary:${boundary.kind}`);
			inject({ type: "extension_ui_request", id: String(++notice), method: "notify", message });
		} } as ExtensionUIContext,
		onError: error => errors.push(error.error),
	});
	assert.equal(client.abortQueue.binding?.sessionId, session.sessionId);
	const starts: string[] = [];
	session.subscribe(event => {
		if (event.type === "message_start" && event.message.role === "user") {
			starts.push(label(ai.contentText(event.message.content)));
			trace.push(`start:${starts.at(-1)}`);
		}
		if (event.type === "compaction_start") trace.push(`compact:${event.reason}`);
		if (event.type === "compaction_end") {
			trace.push(event.result ? "compact:done" : event.aborted ? "compact:cancelled" : "compact:failed");
		}
		if (event.type === "auto_retry_start") { trace.push("retry:start"); retry.resolve(); }
		if (event.type === "auto_retry_end") trace.push(`retry:${event.finalError ?? event.success}`);
		if (event.type === "turn_end" && event.message.role === "assistant" && event.message.errorMessage) {
			trace.push(`assistant error:${event.message.errorMessage}`);
		}
		if (event.type === "agent_settled") trace.push("settled");
		inject(event);
	});

	const requests: string[][] = [];
	session.agent.streamFunction = async (model, context) => {
		const users = context.messages.flatMap(message => message.role === "user" ? [label(ai.contentText(message.content))] : []);
		const n = requests.push(users);
		trace.push(`model:[${users}]`);
		const asking = scenario === "ask" && (n === 1 || (timing.askOnB && n === 3));
		const waiting = scenario === "ask" && n === 2;
		const failed = scenario === "retry" && n === 1;
		if (waiting || failed) await first.pause();
		if ((timing.holdB && users.at(-1) === "B") || (timing.holdC && users.at(-1) === "C") ||
			(timing.askOnB && n === 4)) await bRequest.pause();
		const message = ai.fauxAssistantMessage(waiting ? "A waiting" : `done:${users.at(-1)}`);
		if (asking) {
			message.content = [ai.fauxToolCall("ask", { question: "Which color?" }, { id: `ask-${n}` })];
			message.stopReason = "toolUse";
		}
		if (failed) {
			message.stopReason = "error";
			message.errorMessage = "429 rate limit exceeded";
		}
		const input = waiting ? 120_000 : 1;
		message.usage = { ...message.usage, input, output: 1, totalTokens: input + 1 };
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
		const stream = ai.createAssistantMessageEventStream();
		if (failed) stream.push({ type: "error", reason: "error", error: message });
		else stream.push({ type: "done", reason: asking ? "toolUse" : "stop", message });
		stream.end();
		return stream;
	};
	await worker.sendInstruction("A", "prompt");
	const run = rpc.prompts.get("A");
	assert.ok(run);
	const reach = async (point: Promise<void>) => {
		const reached = await Promise.race([point.then(() => true), run.then(() => false)]);
		assert.ok(reached, trace.join(" > "));
	};
	const revokeKey = async () => {
		await modelRuntime.removeRuntimeApiKey(faux.provider.id);
		assert.equal(modelRuntime.hasConfiguredAuth(faux.provider.id), false);
		assert.equal(await modelRuntime.checkAuth(faux.provider.id), undefined);
		trace.push("auth:removed");
	};
	return {
		session, worker, client, rpc, run, reach, first, compact, settled, retry, input, bRequest,
		starts, requests, reports, questions, trace, revokeKey, pauseParent,
	};
}

async function asking(t: TestContext, timing: AskTiming = {}) {
	const f = await fixture(t, "ask", timing);
	await f.reach(f.first.entered);
	assert.equal(f.questions.length, 1);
	const answer = () => f.questions[0].deliver("blue");
	const queueB = async () => {
		await f.worker.sendInstruction("B", "followUp");
		assert.equal(f.rpc.responses.get("B"), "queued");
		assert.equal(f.session.agent.hasQueuedMessages(), true);
	};
	const prepare = async () => {
		f.first.open();
		await f.reach(f.compact.entered);
		assert.ok(f.trace.includes("compact:threshold"));
		assert.equal(f.session.isCompacting, true);
		assert.deepEqual(f.starts, ["A"]);
	};
	const drainB = async () => {
		await prepare();
		// Pi retains the public text mirror until message_start, even though
		// the original user object has already left the real follow-up FIFO.
		assert.deepEqual(f.session.getFollowUpMessages(), ["B"]);
		assert.equal(f.session.agent.hasQueuedMessages(), false);
		assert.equal(f.worker["activity"].hasPendingAnswers, true);
	};
	const onlyB = async () => {
		f.compact.open();
		f.bRequest.open();
		await f.run;
		assert.deepEqual(f.starts, ["A", "B"]);
		assert.equal(f.requests.some(users => users.includes("reply")), false);
		assert.equal(f.rpc.responses.get("reply"), "error");
		assert.equal(f.trace.filter(item => item === "boundary:followUp").length, 1);
		assert.equal(f.session.pendingMessageCount, 0);
		assert.deepEqual(f.reports, ["done:B"]);
		assert.equal(f.worker["activity"].hasPendingAnswers, false);
		await assert.rejects(answer(), /no longer active/);
	};
	return { ...f, answer, queueB, prepare, drainB, onlyB };
}

const timeout = { timeout: 15_000 };

test("a valid Ask reply before drain keeps priority through threshold compaction", timeout, async t => {
	const f = await asking(t);
	await f.queueB();
	assert.equal(await f.answer(), "queued");
	await f.prepare();
	assert.equal(f.session.agent.hasQueuedMessages(), true);
	f.compact.open();
	await f.run;
	assert.ok(f.trace.includes("compact:done"));
	assert.deepEqual(f.starts, ["A", "reply", "B"]);
	assert.deepEqual(f.reports, ["done:reply", "done:B"]);
});

for (const compaction of [undefined, "cancel", "fail"] as const) {
	test(`drained follow-up rejects a stale Ask even if compaction ends in ${compaction ?? "success"}`, timeout, async t => {
		const f = await asking(t, { compaction });
		await f.queueB();
		await f.drainB();
		await assert.rejects(f.answer(), /no longer active/);
		assert.equal(f.worker["activity"].hasPendingAnswers, true, "rejection must not consume the card");
		assert.deepEqual(f.session.getSteeringMessages(), []);
		assert.deepEqual(f.reports, []);
		await f.onlyB();
		const outcome = compaction === "fail" ? "failed" : compaction === "cancel" ? "cancelled" : "done";
		assert.ok(f.trace.includes(`compact:${outcome}`));
	});
}

async function replyBetweenPolls(t: TestContext, compaction?: "fail") {
	const f = await asking(t, { compaction });
	await f.queueB();
	// Hold only the completion of Pi's real preparation. Release it from
	// the empty steer poll so its await resumes ahead of the follow-up poll.
	type Prepared = { text: string };
	const session = f.session as unknown as { _preparePrompt(...args: unknown[]): Promise<Prepared> };
	const steering = f.session.agent as unknown as { steeringQueue: { drain(): unknown[] } };
	const prepare = session._preparePrompt.bind(session);
	const ready = Promise.withResolvers<Prepared>();
	const release = Promise.withResolvers<Prepared>();
	t.mock.method(session, "_preparePrompt", (...args: unknown[]) => {
		void prepare(...args).then(ready.resolve, ready.reject);
		return release.promise;
	}, { times: 1 });
	const receipt = f.answer();
	const prepared = await ready.promise;
	const drain = steering.steeringQueue.drain.bind(steering.steeringQueue);
	t.mock.method(steering.steeringQueue, "drain", () => {
		const items = drain();
		f.trace.push(`poll:${items.length}`);
		release.resolve(prepared);
		return items;
	}, { times: 1 });
	await f.prepare();
	assert.equal(await receipt, "queued");
	assert.deepEqual(f.session.getFollowUpMessages(), ["B"]);
	assert.equal(f.session.getSteeringMessages().length, 1);
	assert.ok(f.trace.includes("poll:0"));
	assert.equal(f.trace.includes("settled"), false);
	assert.deepEqual(f.reports, []);
	return f;
}

for (const compaction of [undefined, "fail"] as const) {
	test(`an Ask admitted between polls goes first even on compaction ${compaction ?? "success"}`, timeout, async t => {
		const f = await replyBetweenPolls(t, compaction);
		f.compact.open();
		await f.run;
		assert.ok(f.trace.includes(compaction ? "compact:failed" : "compact:done"));
		assert.deepEqual(f.starts, ["A", "reply", "B"]);
		assert.deepEqual(f.requests.map(users => users.at(-1)), ["A", "A", "reply", "B"]);
		assert.deepEqual(f.reports, ["done:reply", "done:B"]);
		assert.equal(f.trace.filter(event => event === "ack:reply:queued").length, 1);
		assert.equal(f.trace.filter(event => event === "boundary:followUp").length, 1);
		assert.equal(f.trace.filter(event => event === "settled").length, 1);
		assert.equal(f.session.pendingMessageCount, 0);
		assert.equal(f.session.agent.hasQueuedMessages(), false);
	});
}

test("withdrawal during a deferred handoff leaves no gate or phantom delivery", timeout, async t => {
	const f = await replyBetweenPolls(t);
	const channel = f.client.abortQueue;
	const withdrawal = channel.prepare(channel.binding!);
	await f.session.prompt(withdrawal.command, { source: "rpc" });
	assert.deepEqual(withdrawal.items?.map(item => item.mode), ["followUp", "steer"]);
	const abort = f.session.abort();
	f.compact.open();
	await Promise.all([abort, f.run]);
	assert.deepEqual(f.starts, ["A"]);
	assert.deepEqual(f.reports, ["worker_aborted"]);
	assert.equal(f.session.agent.hasQueuedMessages(), false);

	// A different object can carry the withdrawn follow-up's exact text.
	await f.session.followUp("B");
	await f.session.prompt("fresh");
	assert.deepEqual(f.starts, ["A", "context", "B"]);
	assert.equal(f.trace.filter(event => event === "boundary:followUp").length, 1);
	assert.equal(f.session.pendingMessageCount, 0);
});

test("a reply that entered input before drain cannot commit after the takeover", timeout, async t => {
	const f = await asking(t, { holdInput: true });
	await f.queueB();
	const rejected = assert.rejects(f.answer(), /no longer active/);
	await f.reach(f.input.entered);
	await f.drainB();
	f.input.open();
	await rejected;
	assert.deepEqual(f.session.getSteeringMessages(), []);
	await f.onlyB();
});

test("the worker rejects A after B starts even when the parent has not read the boundary", timeout, async t => {
	const f = await asking(t, { holdB: true });
	await f.queueB();
	const flush = f.pauseParent();
	await f.drainB();
	f.compact.open();
	await f.reach(f.bRequest.entered);
	assert.deepEqual(f.starts, ["A", "B"]);
	assert.equal(f.worker["activity"].hasPendingAnswers, true);
	const rejected = assert.rejects(f.answer(), /no longer active/);
	await tick();
	assert.equal(f.rpc.responses.get("reply"), "error", "rejected remotely, not by a parent-side notification");
	assert.deepEqual(f.session.getSteeringMessages(), []);
	flush();
	await rejected;
	await f.onlyB();
});

test("B can ask the same question after rejecting A's answer", timeout, async t => {
	const f = await asking(t, { askOnB: true });
	await f.queueB();
	await f.drainB();
	await assert.rejects(f.answer(), /no longer active/);
	f.compact.open();
	await f.reach(f.bRequest.entered);
	const [a, b] = f.questions;
	assert.equal(a.card.question, b.card.question);
	assert.notEqual(a.card.questionId, b.card.questionId);
	assert.notEqual(a.taskId, b.taskId);
	await assert.rejects(a.deliver("blue"), /no longer active/);
	assert.equal(await b.deliver("blue"), "queued");
	f.bRequest.open();
	await f.run;
	assert.deepEqual(f.starts, ["A", "B", "reply"]);
	assert.deepEqual(f.reports, ["done:reply"]);
});

test("a replaced RPC binding cannot admit an old answer still in input", timeout, async t => {
	const f = await asking(t, { holdInput: true });
	await f.queueB();
	const rejected = assert.rejects(f.answer(), /no longer active/);
	await f.reach(f.input.entered);
	const original = f.client.abortQueue.binding;
	await f.session.bindExtensions({ mode: "rpc" });
	assert.notEqual(f.client.abortQueue.binding, original);
	f.input.open();
	await rejected;
	assert.deepEqual(f.session.getSteeringMessages(), []);
	await f.prepare();
	await f.onlyB();
});

test("a preflight that outlives B cannot start a fresh run with A's answer", timeout, async t => {
	const f = await asking(t, { holdInput: true });
	await f.queueB();
	const rejected = assert.rejects(f.answer(), /no longer active/);
	await f.reach(f.input.entered);
	await f.drainB();
	f.compact.open();
	await f.run;
	assert.equal(f.session.isIdle, true);
	f.input.open();
	await rejected;
	await f.onlyB();
});

test("only an exact observed Christina RPC reply is fenced, never similar steers", timeout, async t => {
	const { askReplyPrompt } = await import("../../mpep/shared/ask.ts");
	const f = await asking(t);
	await f.queueB();
	await f.drainB();
	const { card } = f.questions[0];
	const envelope = askReplyPrompt("Christina", card, "blue").message;
	const ordinary = [
		"blue", card.question,
		askReplyPrompt("other parent", card, "blue").message,
		askReplyPrompt("Christina", { ...card, questionId: randomUUID() }, "blue").message,
		askReplyPrompt("Christina", { ...card, question: "Different" }, "blue").message,
		envelope.replace("{", "{ "),
	];
	for (const text of ordinary) await f.worker.sendInstruction(text, "steer");
	await f.session.prompt(envelope, { source: "extension", streamingBehavior: "steer" });
	await assert.rejects(f.answer(), /no longer active/);
	assert.deepEqual(f.session.getSteeringMessages(), [...ordinary, envelope]);
	assert.equal(f.worker["activity"].hasPendingAnswers, true);
	f.compact.open();
	await f.run;
	assert.equal(f.reports.includes("A waiting"), false);
	assert.equal(f.session.pendingMessageCount, 0);
});

test("a withdrawn follow-up cannot retire an Ask; an idle reply can still resume A", timeout, async t => {
	const f = await asking(t);
	await f.queueB();
	const channel = f.client.abortQueue;
	const withdrawal = channel.prepare(channel.binding!);
	await f.session.prompt(withdrawal.command, { source: "rpc" });
	assert.deepEqual(withdrawal.items, [{ mode: "followUp", text: "B" }]);
	await f.prepare();
	f.compact.open();
	await f.run;
	assert.deepEqual(f.reports, []);
	assert.equal(await f.answer(), "started");
	await f.rpc.prompts.get("reply");
	assert.deepEqual(f.starts, ["A", "reply"]);
	assert.deepEqual(f.reports, ["done:reply"]);
});

for (const kind of ["equal-text steer", "custom follow-up"] as const) {
	test(`${kind} does not take ownership from a pending Ask`, timeout, async t => {
		const f = await asking(t);
		if (kind === "equal-text steer") {
			await f.queueB();
			await f.worker.sendInstruction("B", "steer");
		} else {
			await f.session.sendCustomMessage({ customType: "notice", content: "B", display: false }, { deliverAs: "followUp" });
		}
		await f.prepare();
		assert.equal(await f.answer(), "queued");
		f.compact.open();
		await f.run;
		if (kind === "equal-text steer") {
			assert.deepEqual(f.starts, ["A", "B", "reply", "B"]);
			assert.deepEqual(f.reports, ["done:reply", "done:B"]);
		} else {
			assert.deepEqual(f.starts, ["A", "reply"]);
			assert.deepEqual(f.reports, ["done:reply"]);
		}
	});
}

// Cancelling backoff does not abandon the task. Leave continuation policy to Pi.
for (const timing of ["no B", "B before 429", "B during backoff"] as const) {
	test(`abort_retry with ${timing}`, { timeout: 15_000 }, async t => {
		const f = await fixture(t, "retry");
		await f.reach(f.first.entered);
		if (timing === "B before 429") await f.worker.sendInstruction("B", "followUp");
		f.first.open();
		await f.reach(f.retry.promise);
		// auto_retry_start precedes installation of Pi's retry controller.
		await tick();
		if (timing === "B during backoff") await f.worker.sendInstruction("B", "followUp");
		if (timing !== "no B") assert.equal(f.rpc.responses.get("B"), "queued");
		assert.equal(f.session.isRetrying, true);
		assert.deepEqual(f.requests, [["A"]]);
		await f.worker.control("abort_retry");
		await f.run;
		assert.ok(f.trace.includes("retry:Retry cancelled"));
		assert.equal(f.session.isRetrying, false);
		assert.equal(f.rpc.errors.size, 0);
		assert.equal(f.session.pendingMessageCount, 0);
		if (timing === "no B") assert.deepEqual(f.requests, [["A"]]);
		else {
			assert.deepEqual(f.starts, ["A", "B"]);
			assert.equal(f.requests.at(-1)?.at(-1), "B");
		}
	});
}

function inOrder(trace: string[], ...expected: string[]) {
	let previous = -1;
	for (const item of expected) {
		previous = trace.indexOf(item, previous + 1);
		assert.notEqual(previous, -1, `missing or out of order: ${item} in ${trace.join(" > ")}`);
	}
}

for (const deferred of [false, true]) {
	test(`auth failure belongs to B ${deferred ? "during settlement" : "while idle"}`, timeout, async t => {
		const f = await fixture(t, deferred ? "settled" : "idle");
		if (deferred) await f.reach(f.settled.entered);
		else {
			await f.run;
			await f.revokeKey();
		}
		assert.equal(f.session.isIdle, true);
		const rejection = assert.rejects(f.worker.sendInstruction("B", "prompt"), /API key/i);
		await tick();
		assert.ok(f.rpc.prompts.has("B"));
		if (deferred) {
			assert.equal(f.trace.includes("input:B"), false);
			assert.equal(f.trace.includes("resolved:B"), false);
			assert.equal(f.rpc.responses.has("B"), false);
			await f.revokeKey();
			f.settled.open();
		}
		await Promise.all([f.run, rejection]);
		assert.deepEqual([...f.rpc.errors.keys()], ["B"]);
		assert.deepEqual([...f.rpc.responses], [["A", "started"], ["B", "error"]]);
		assert.deepEqual(f.starts, ["A"]);
		assert.deepEqual(f.reports, ["done:A"]);
		assert.equal(f.client.hasOutstandingRemoteCommands(), false);
		if (deferred) inOrder(f.trace, "B:followUp", "settled:leave", "input:B", "rejected:B", "error:B", "resolved:A");
	});
}

test("deferred B ACKs at real start, not at submission or completion; C still queues normally", timeout, async t => {
	const f = await fixture(t, "settled", { holdB: true });
	await f.reach(f.settled.entered);
	const submitted = f.worker.sendInstruction("B", "prompt");
	await tick();
	assert.equal(f.rpc.responses.has("B"), false);
	f.settled.open();
	await f.reach(f.bRequest.entered);
	await submitted;
	assert.equal(f.rpc.responses.get("B"), "started");
	assert.equal(f.trace.includes("resolved:B"), false);
	await f.worker.sendInstruction("C", "followUp");
	assert.equal(f.rpc.responses.get("C"), "queued");
	f.bRequest.open();
	await f.run;
	inOrder(f.trace, "settled:leave", "input:B", "ack:B:started", "start:B", "ack:C:queued", "start:C", "resolved:B", "resolved:A");
	assert.deepEqual(f.starts, ["A", "B", "C"]);
	assert.deepEqual(f.reports, ["done:A", "done:B", "done:C"]);
	assert.equal(f.rpc.errors.size, 0);
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
});

for (const hookPrompt of ["extension", "rpc"] as const) {
	test(`a hook awaiting its own ${hookPrompt} prompt does not wait for itself or lose its FIFO slot`, timeout, async t => {
		const f = await fixture(t, "settled", { hookPrompt });
		await f.reach(f.settled.entered);
		assert.ok(f.trace.includes("hook:returned"));
		assert.equal(f.trace.includes("input:C"), false);
		const result = f.client.prompt("B");
		f.settled.open();
		assert.deepEqual(await result, { disposition: "started" });
		await f.run;
		assert.deepEqual(f.starts, ["A", "C", "B"]);
		inOrder(f.trace, "hook:returned", "settled:leave", "hook:C:started", "report:done:C", "ack:B:started");
		assert.equal(f.rpc.errors.size, 0);
	});
}

test("one deferred failure cannot skip a later RPC action in the same drain", timeout, async t => {
	const f = await fixture(t, "settled");
	await f.reach(f.settled.entered);
	const b = assert.rejects(f.client.prompt("B", "followUp"), /API key/i);
	const c = assert.rejects(f.client.prompt("C", "steer"), /API key/i);
	await f.revokeKey();
	f.settled.open();
	await Promise.all([b, c, f.run]);
	assert.deepEqual([...f.rpc.errors.keys()], ["B", "C"]);
	inOrder(f.trace, "input:B", "error:B", "input:C", "error:C", "resolved:A");
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
});

test("a prior failing native action leaves a skipped RPC terminal and never replays it", timeout, async t => {
	const f = await fixture(t, "settled", { hookPrompt: "extension" });
	await f.reach(f.settled.entered);
	const b = assert.rejects(f.client.prompt("B"), /settlement ended before dispatch/);
	await f.revokeKey();
	f.settled.open();
	await Promise.all([b, f.run]);
	assert.match(f.rpc.errors.get("A")!, /API key/i, "native action C keeps Pi's original error path");
	assert.equal(f.trace.includes("input:B"), false);
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
});

for (const action of ["abort", "rebind", "shutdown"] as const) {
	test(`${action} retires only unstarted deferred submissions without replay`, timeout, async t => {
		const f = await fixture(t, "settled");
		await f.reach(f.settled.entered);
		const b = assert.rejects(f.client.prompt("B", "followUp"), /not dispatched/);
		if (action === "abort") await f.session.abort();
		if (action === "shutdown") await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
		if (action === "rebind") {
			await f.session.bindExtensions({ mode: "rpc" });
			await f.session.bindExtensions({ mode: "rpc" });
		}
		await b;
		assert.equal(f.trace.includes("input:B"), false);
		const c = action === "shutdown" ? undefined : f.client.prompt("C", "followUp");
		f.settled.open();
		await f.run;
		if (c) assert.deepEqual(await c, { disposition: "started" });
		assert.deepEqual(f.starts, c ? ["A", "C"] : ["A"]);
		assert.equal(f.trace.filter(event => event === "error:B").length, 1);
		assert.equal(f.client.hasOutstandingRemoteCommands(), false);
	});
}

for (const action of ["abort", "rebind"] as const) {
	test(`deferred input suspended across ${action} cannot commit to a new generation`, timeout, async t => {
		const f = await fixture(t, "settled", { holdBInput: true });
		await f.reach(f.settled.entered);
		const b = assert.rejects(f.client.prompt("B", "followUp"), /cancelled or replaced/);
		f.settled.open();
		await f.reach(f.input.entered);
		if (action === "abort") await f.session.abort();
		else await f.session.bindExtensions({ mode: "rpc" });
		assert.equal(f.rpc.responses.has("B"), false, "cancellation itself is not a preflight result");
		f.input.open();
		await Promise.all([b, f.run]);
		assert.deepEqual(f.starts, ["A"]);
		assert.deepEqual([...f.rpc.errors.keys()], ["B"]);
		assert.equal(f.session.pendingMessageCount, 0);
	});
}

test("a changed in-memory session identity cannot inherit the prior session's deferred RPC", timeout, async t => {
	const f = await fixture(t, "settled");
	await f.reach(f.settled.entered);
	const original = f.session.sessionId;
	const rejected = assert.rejects(f.client.prompt("B", "followUp"), /cancelled or replaced/);
	f.session.sessionManager.newSession();
	assert.notEqual(f.session.sessionId, original);
	f.settled.open();
	await Promise.all([rejected, f.run]);
	assert.equal(f.trace.includes("input:B"), false);
	assert.deepEqual(f.starts, ["A"]);
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
});

for (const cancel of [false, true]) {
	test(`a concurrent start makes deferred B ${cancel ? "reject a stale enqueue" : "take Pi's normal queue path"}`, timeout, async t => {
		const f = await fixture(t, "settled", { holdBInput: true, holdC: true });
		await f.reach(f.settled.entered);
		const b = f.client.prompt("B", "followUp");
		f.settled.open();
		await f.reach(f.input.entered);
		if (cancel) await f.session.abort();
		assert.deepEqual(await f.client.prompt("C", "followUp"), { disposition: "started" });
		await f.reach(f.bRequest.entered);
		f.input.open();
		if (cancel) await assert.rejects(b, /cancelled or replaced/);
		else assert.deepEqual(await b, { disposition: "queued" });
		assert.deepEqual(f.session.getFollowUpMessages(), cancel ? [] : ["B"]);
		f.bRequest.open();
		await Promise.all(f.rpc.prompts.values());
		assert.deepEqual(f.starts, cancel ? ["A", "C"] : ["A", "C", "B"]);
		assert.equal(f.client.hasOutstandingRemoteCommands(), false);
	});
}

test("local cancellation leaves the remote fence until B's correlated late rejection", timeout, async t => {
	const f = await fixture(t, "settled");
	await f.reach(f.settled.entered);
	const stop = new AbortController();
	const detached = assert.rejects(f.worker.sendInstruction("B", "prompt", stop.signal), /delivery is unknown/i);
	await tick();
	assert.ok(f.rpc.prompts.has("B"));
	stop.abort();
	await detached;
	assert.equal((await f.client.getState()).isStreaming, false);
	assert.equal(f.client.hasOutstandingRemoteCommands(), true);
	await assert.rejects(f.worker.sendInstruction("C", "prompt"), /confirmed terminal response/);
	await f.revokeKey();
	f.settled.open();
	await f.run;
	assert.equal(f.rpc.responses.get("B"), "error");
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
});

test("a missing wire response stays unknown after timeout even when the worker really ran B", timeout, async t => {
	const f = await fixture(t, "settled");
	await f.reach(f.settled.entered);
	const { PROMPT_ACK_TIMEOUT_MS } = await import("../../mpep/christina-mode/worker/control/prompt.ts");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const flush = f.pauseParent();
	const timeoutError = assert.rejects(f.worker.sendInstruction("B", "prompt"), /timed out.*delivery is unknown/i);
	await tick();
	f.settled.open();
	await f.run;
	assert.deepEqual(f.starts, ["A", "B"]);
	t.mock.timers.tick(PROMPT_ACK_TIMEOUT_MS);
	await timeoutError;
	assert.equal(f.client.hasOutstandingRemoteCommands(), true);
	flush();
	assert.equal(f.client.hasOutstandingRemoteCommands(), false);
	assert.deepEqual(f.reports, ["done:A", "done:B"]);
});

test("an Ask answered in settlement still resumes its original task exactly once", timeout, async t => {
	const f = await fixture(t, "ask", { holdSettlement: true });
	await f.reach(f.first.entered);
	f.first.open();
	await f.reach(f.compact.entered);
	f.compact.open();
	await f.reach(f.settled.entered);
	const receipt = f.questions[0].deliver("blue");
	await tick();
	assert.equal(f.rpc.responses.has("reply"), false);
	f.settled.open();
	assert.equal(await receipt, "started");
	await f.run;
	assert.deepEqual(f.starts, ["A", "reply"]);
	assert.deepEqual(f.reports, ["done:reply"]);
	assert.equal(f.rpc.errors.size, 0);
});
