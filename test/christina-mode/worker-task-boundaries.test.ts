import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { RESUME_WITHDRAWAL } from "../../mpep/christina-mode/worker/task-queue/withdrawal.ts";
import { WorkerAbort } from "../../mpep/christina-mode/worker/control/abort.ts";
import compactForewarn from "../../mpep/compact-forewarn/index.ts";
import { registerTurnNotifications } from "../../mpep/turn-notify/index.ts";
import { decodeWorkerTaskBoundary, registerWorkerTaskBoundaries, type WorkerTaskBoundary } from "../../mpep/christina-mode/worker/task-queue/boundaries.ts";

// Use a real Pi agent/session and a local synthetic stream. Same-text inputs must
// remain distinguishable, and two pending follow-ups need independent turns.
test("real Pi worker splits follow-ups, does not split steers, and leaves shared queue preferences intact", { timeout: 10_000 }, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "christina-task-runtime-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const settingsManager = SettingsManager.inMemory({ followUpMode: "all", steeringMode: "all" });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [registerWorkerTaskBoundaries],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, model: getModel("openai", "gpt-4o"),
		sessionManager: SessionManager.inMemory(cwd), noTools: "all",
	});
	t.after(() => session.dispose());
	const boundaries: WorkerTaskBoundary[] = [];
	await session.bindExtensions({
		mode: "rpc",
		uiContext: { notify(message: string) {
			const boundary = decodeWorkerTaskBoundary(message);
			if (boundary) boundaries.push(boundary);
		} } as ExtensionUIContext,
		onError: err => assert.fail(String(err.error)),
	});
	assert.equal(session.agent.followUpMode, "one-at-a-time");
	assert.equal(session.agent.steeringMode, "all");
	assert.equal(settingsManager.getFollowUpMode(), "all");
	session.modelRuntime.setRuntimeApiKey("openai", "fixture-local-stream-only");
	const firstRequest = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const requests: number[] = [];
	let settlements = 0;
	session.subscribe(event => { if (event.type === "agent_settled") settlements++; });
	session.agent.streamFunction = (model, context) => {
		const turns = context.messages.filter(message => message.role === "user").length;
		requests.push(turns);
		const stream = createAssistantMessageEventStream();
		void (async () => {
			if (requests.length === 1) {
				firstRequest.resolve();
				await resume.promise;
			}
			stream.push({ type: "done", reason: "stop", message: {
				role: "assistant", content: [{ type: "text", text: `turn ${turns}` }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
		})();
		return stream;
	};
	const initial = session.prompt("initial");
	void initial.catch(firstRequest.reject);
	try {
		await firstRequest.promise;
		await session.followUp("identical queued input");
		await session.steer("identical queued input");
		await session.followUp("identical queued input");
	} finally {
		resume.resolve();
		await initial;
	}
	assert.deepEqual(requests, [1, 2, 3, 4]);
	assert.equal(settlements, 1);
	assert.deepEqual(boundaries, ["start", "followUp", "followUp"].map(kind => ({ kind, sessionId: session.sessionId })));
});

type Outcome = "success" | "failure" | "cancel" | "handled" | "native" | "abort-preflight"
	| "native-arrival" | "native-cancel" | "abort-starting" | "abort-rejected" | "abort-external"
	| "cancel-queued" | "handled-queued" | "boundary" | "boundary-continue";

/** Run the real tool, Pi's settlement/compaction hooks and both queues. Only
 * model output and the summary are synthetic. Short history exercises Pi's
 * non-cancellation error path without contacting a summarization provider. */
async function compactionRun(t: TestContext, outcome: Outcome, worker = true, rebind = false) {
	const cwd = mkdtempSync(join(tmpdir(), "christina-compact-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
	});
	const native = outcome.startsWith("native");
	const abortStart = outcome === "abort-starting" || outcome === "abort-rejected" || outcome === "abort-external";
	const stranded = outcome.endsWith("-queued") || outcome === "native-cancel";
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: native, keepRecentTokens: outcome === "failure" ? 20_000 : 1 },
	});
	const notifications: string[] = [];
	const preflight = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [
			// Match the package order: notification settlement runs BEFORE forewarn.
			// This observer never claims the worker's notice or launches a sound helper.
			pi => registerTurnNotifications(pi, (_title, body) => notifications.push(body)),
			...(worker ? [registerWorkerTaskBoundaries] : []), compactForewarn,
			pi => {
				// Exercise both sides of the commit and the worker's asynchronous input preflight.
				if (rebind) {
					pi.on("tool_execution_end", () => bind());
					pi.on("session_before_compact", () => bind());
					pi.on("session_compact", () => bind());
					pi.on("input", async event => { if (event.source === "extension") await bind(); });
				}
				let starts = 0;
				pi.on("before_agent_start", async () => {
					if (++starts === 2 && abortStart) {
						preflight.resolve();
						await release.promise;
					}
				});
				if (outcome === "boundary" || outcome === "boundary-continue") {
					// Boundary drafts are committed without session_compact or compaction_start.
					let handedOff = false;
					pi.on("turn_end", () => {
						if (handedOff) return;
						handedOff = true;
						return {
							entries: [{ type: "compaction", summary: "handoff", firstKeptEntryId: null }],
							continue: outcome === "boundary-continue",
						};
					});
				}
				pi.on("session_before_compact", async ({ preparation }) => {
					if (outcome === "native-arrival") {
						preflight.resolve();
						await release.promise;
					}
					if (outcome === "cancel" || outcome === "cancel-queued" || outcome === "native-cancel") return { cancel: true };
					const { firstKeptEntryId, tokensBefore } = preparation;
					return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
				});
				pi.on("input", async event => {
					if (event.source !== "extension") return;
					if (outcome === "handled" || outcome === "handled-queued") return { action: "handled" };
					if (outcome === "abort-preflight" || outcome === "success" && worker) {
						preflight.resolve();
						await release.promise;
					}
				});
			},
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"), refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("openai", "offline-only");
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime, model: getModel("openai", "gpt-4o"),
		sessionManager, noTools: "builtin",
	});
	t.after(() => session.dispose());
	// Use the real foreground parser and withdrawal listener. Only the pipe
	// is synthetic: Pi's hook notifications and public events cross JSONL.
	const client = new ChristinaRpcClient(cwd, []);
	const wire = client as unknown as { proc: unknown; handleData(line: string): void; handleClose(code: null): void };
	const writes: Array<{ id: string; type: string; message: string }> = [];
	wire.proc = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write(line: string) { writes.push(JSON.parse(line)); } },
	};
	client.alive = true;
	t.after(() => wire.handleClose(null));
	const channel = client.abortQueue;
	const inject = (value: unknown) => wire.handleData(JSON.stringify(value) + "\n");
	const reply = (index: number, data?: unknown) => inject({
		type: "response", id: writes[index].id, command: writes[index].type, success: true, data,
	});
	let noticeId = 0;
	const phases: string[] = [];
	const errors: string[] = [];
	const bind = () => session.bindExtensions({
		mode: "rpc",
		uiContext: { notify(message: string) {
			inject({ type: "extension_ui_request", id: String(++noticeId), method: "notify", message });
			const boundary = decodeWorkerTaskBoundary(message);
			if (boundary) phases.push(boundary.kind === "compaction" ? boundary.phase : boundary.kind);
		} } as ExtensionUIContext,
		onError: err => errors.push(err.error),
	});
	await bind();
	assert.ok(session.getActiveToolNames().includes("request_compaction"));
	assert.ok(!session.getCallableToolNames().includes("request_compaction"), "codemode must not swallow terminate");
	const inputs: string[] = [];
	const compactions: string[] = [];
	let settlements = 0;
	let lastAborted = false;
	const delivered: object[] = [];
	const proofs: unknown[] = [];
	client.onEvent(event => {
		if (event.type === "message_start" && (event.message as { role?: string })?.role === "user") {
			delivered.push(event.message as object);
			if (RESUME_WITHDRAWAL in event) proofs.push(event[RESUME_WITHDRAWAL]);
		}
	});
	session.subscribe(event => {
		if (abortStart) inject(event);
		if (event.type === "agent_settled") {
			settlements++;
			lastAborted = event.aborted;
		}
		if (event.type === "compaction_start") compactions.push(event.reason);
		if (event.type !== "message_start" || event.message.role !== "user") return;
		const body = event.message.content;
		inputs.push(typeof body === "string" ? body : body[0]?.type === "text" ? body[0].text : "");
	});
	let turns = 0;
	const queued = worker && (stranded || abortStart || ["success", "failure", "native"].includes(outcome));
	session.agent.streamFunction = model => {
		const stream = createAssistantMessageEventStream();
		const first = ++turns === 1;
		const input = first && native ? 120_000 : 1;
		void (async () => {
			if (first && queued) {
				await session.followUp("B");
				await session.followUp("C");
			}
			const reason = first ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message: {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: reason,
				content: first ? [{ type: "toolCall", id: "call", name: "request_compaction", arguments: {} }]
					: [{ type: "text", text: "done" }],
				timestamp: Date.now(), usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
		})();
		return stream;
	};
	const withdraw = async () => {
		assert.ok(channel.binding);
		const request = channel.prepare(channel.binding);
		await session.prompt(request.command, { source: "rpc" });
		assert.deepEqual(request.items, ["B", "C"].map(text => ({ mode: "followUp", text })));
	};
	const initial = session.prompt("A");
	if (outcome === "native-arrival") {
		await preflight.promise;
		try {
			for (const text of ["B", "C"]) {
				await session.prompt(text, { source: "rpc", streamingBehavior: "followUp" });
			}
		} finally { release.resolve(); }
	}
	await initial;
	if (abortStart) {
		await preflight.promise;
		assert.equal(session.isStreaming, true);
		const interruption = new WorkerAbort();
		const stopping = interruption.interrupt(client, session.sessionId, () => true);
		assert.deepEqual(writes.map(command => command.type), ["prompt", "abort"]);
		await session.prompt(writes[0].message, { source: "rpc", preflightResult: disposition => reply(0, { disposition }) });
		const abort = session.abort();
		if (outcome === "abort-rejected") {
			// Pi catches exceptions thrown by extension hooks. Fail the next
			// preparation step instead, before onStarted or any agent event.
			const preparing = session as unknown as { _normalizePromptImages(): Promise<never> };
			t.mock.method(preparing, "_normalizePromptImages", async () => { throw new Error("preparation failed"); });
		}
		release.resolve();
		await abort;
		assert.equal(delivered.length, outcome === "abort-rejected" ? 1 : 2, "the resumed user event precedes abort ACK");
		const nonce = writes[0].message.split(" ")[2];
		assert.deepEqual(proofs, outcome === "abort-rejected" ? [] : [nonce]);
		assert.ok(delivered.every(message => !(RESUME_WITHDRAWAL in message)));
		assert.ok(!JSON.stringify(sessionManager.getBranch()).includes(nonce));
		if (outcome === "abort-external") {
			// Even the same serialized body and timestamp are not proof. Replay
			// another delivery in the same window, without the internal envelope.
			inject({ type: "message_start", message: delivered[1] });
		}
		reply(1);
		await tick();
		if (writes[2]?.type === "get_state") reply(2, {
			sessionId: session.sessionId, isStreaming: session.isStreaming,
			isCompacting: session.isCompacting, pendingMessageCount: session.pendingMessageCount,
		});
		const result = await stopping;
		assert.deepEqual(result.withdrawn, ["B", "C"].map(text => ({ mode: "followUp", text })));
		assert.equal(result.abortAcknowledged, true);
		assert.equal(writes[2]?.type, outcome === "abort-external" ? undefined : "get_state");
		assert.equal(result.queueCleared, outcome !== "abort-external", result.message);
		assert.equal(result.promptUnconfirmed, outcome === "abort-external");
		assert.equal(interruption.phase, outcome === "abort-external" ? "unknown" : undefined);
	} else if (outcome === "abort-preflight" || outcome === "success" && worker) {
		await preflight.promise;
		try {
			if (outcome === "abort-preflight") await session.abort();
			else {
				let receipt: string | undefined;
				await session.prompt("D", { source: "rpc", streamingBehavior: "followUp", preflightResult: r => { receipt = r; } });
				assert.equal(receipt, "queued");
			}
		} finally { release.resolve(); }
	}
	await tick();
	await session.waitForIdle();
	assert.deepEqual(errors, []);
	const boundary = outcome === "boundary" || outcome === "boundary-continue";
	assert.deepEqual(compactions, boundary ? [] : [native ? "threshold" : "manual"]);
	if (boundary) {
		assert.equal(sessionManager.getBranch().filter(entry => entry.type === "compaction").length, 1);
		assert.equal(turns, 2);
	}
	const completed = boundary || ["success", "failure", "native", "native-arrival"].includes(outcome);
	assert.equal(notifications.length, completed ? 1 : 0, `unexpected completion notice: ${outcome}`);
	if (stranded) {
		assert.equal(session.pendingMessageCount, 2);
		assert.deepEqual(inputs, ["A"]);
		await withdraw();
	}
	assert.equal(session.pendingMessageCount, 0);
	// An unmodified Pi may process both queued user messages in one turn.
	if (worker && !abortStart && !boundary) assert.equal(turns, inputs.length);
	return { inputs, phases, settlements, lastAborted };
}

test("C5: a committed boundary fulfills the queued request without a second compaction", async t => {
	const { inputs, phases } = await compactionRun(t, "boundary");
	assert.match(inputs[1], /completed successfully/);
	assert.deepEqual(phases, ["start", "accepted", "resume", "start"]);
});

test("C5: explicit boundary continuation suppresses the extra worker wake", async t => {
	const { inputs, phases } = await compactionRun(t, "boundary-continue");
	assert.deepEqual(inputs, ["A"]);
	assert.deepEqual(phases, ["start", "accepted", "continued"]);
});

for (const outcome of ["cancel-queued", "handled-queued", "native-cancel"] as const) {
	test(`C12: ${outcome} leaves both real follow-ups intact for explicit withdrawal`, { timeout: 10_000 }, async t => {
		const { phases } = await compactionRun(t, outcome);
		assert.deepEqual(phases, ["start", "accepted", outcome === "handled-queued" ? "failed" : "aborted"]);
	});
}

test("C13: follow-ups during native summarization do not replace a reserved continuation", { timeout: 10_000 }, async t => {
	const { inputs, phases } = await compactionRun(t, "native-arrival");
	assert.deepEqual(phases, ["start", "accepted", "resume", "start", "followUp", "followUp"]);
	assert.match(inputs[1], /completed successfully/);
	assert.deepEqual(inputs.slice(2), ["B", "C"]);
});

test("C13: without a reservation Pi still delivers the native follow-ups without a guide", { timeout: 10_000 }, async t => {
	const { inputs } = await compactionRun(t, "native-arrival", false);
	assert.deepEqual(inputs, ["A", "B", "C"]);
});

test("C14: abort during before_agent_start belongs to the resuming run alone", { timeout: 10_000 }, async t => {
	const { phases, settlements, lastAborted } = await compactionRun(t, "abort-starting");
	assert.deepEqual(phases, ["start", "accepted", "resume", "start"]);
	assert.equal(settlements, 2);
	assert.equal(lastAborted, true);
});

test("C14: an identical external delivery still fences the overlapping abort", { timeout: 10_000 }, async t => {
	await compactionRun(t, "abort-external");
});

test("C14: rejected preparation after withdrawal still terminates the handoff once", { timeout: 10_000 }, async t => {
	const { phases, settlements, inputs } = await compactionRun(t, "abort-rejected");
	assert.deepEqual(inputs, ["A"]);
	assert.deepEqual(phases, ["start", "accepted", "aborted"]);
	assert.equal(settlements, 1);
});

for (const worker of [false, true]) {
	for (const outcome of ["success", "failure", "native", "boundary", "cancel"] as const) {
		test(`J05: UI rebind preserves the original ${outcome} outcome (worker=${worker})`, { timeout: 10_000 }, async t => {
			const { inputs, phases } = await compactionRun(t, outcome, worker, true);
			const cancelled = outcome === "cancel";
			const after = !worker || cancelled || outcome === "boundary" ? []
				: outcome === "success" ? ["B", "C", "D"] : ["B", "C"];
			if (cancelled) assert.deepEqual(inputs, ["A"]);
			else {
				assert.match(inputs[1], outcome === "failure" ? /compaction failed/ : /completed successfully/);
				assert.deepEqual([inputs[0], ...inputs.slice(2)], ["A", ...after]);
			}
			assert.deepEqual(phases, !worker ? [] : cancelled ? ["start", "accepted", "aborted"]
				: ["start", "accepted", "resume", "start", ...after.map(() => "followUp")]);
		});
	}
}

for (const outcome of ["success", "failure", "native"] as const) {
	test(`C5: ${outcome} resumes exactly once before FIFO follow-ups`, { timeout: 10_000 }, async t => {
		const { inputs, phases, settlements } = await compactionRun(t, outcome);
		const after = outcome === "success" ? ["B", "C", "D"] : ["B", "C"];
		assert.deepEqual([inputs[0], ...inputs.slice(2)], ["A", ...after]);
		assert.match(inputs[1], outcome === "failure" ? /compaction failed/ : /completed successfully/);
		assert.deepEqual(phases, ["start", "accepted", "resume", "start", ...after.map(() => "followUp")]);
		assert.equal(settlements, 2);
	});
}

for (const outcome of ["cancel", "handled", "abort-preflight"] as const) {
	test(`C5: ${outcome} releases the request without another model turn`, { timeout: 10_000 }, async t => {
		const { inputs, phases } = await compactionRun(t, outcome);
		assert.deepEqual(inputs, ["A"]);
		assert.deepEqual(phases, ["start", "accepted", outcome === "handled" ? "failed" : "aborted"]);
	});
}

for (const outcome of ["success", "failure", "cancel"] as const) {
	test(`C5: standalone forewarn preserves ${outcome} delivery without a claimant`, { timeout: 10_000 }, async t => {
		const { inputs, phases } = await compactionRun(t, outcome, false);
		assert.deepEqual(phases, []);
		assert.equal(inputs.length, outcome === "cancel" ? 1 : 2);
		if (outcome !== "cancel") assert.match(inputs[1], outcome === "failure" ? /compaction failed/ : /completed successfully/);
	});
}
