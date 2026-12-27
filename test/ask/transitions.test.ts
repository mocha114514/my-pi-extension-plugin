import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Type } from "typebox";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { createAskCard, getAskBridge, type AskCard } from "../../mpep/shared/ask.ts";
import { COMPACTION_HANDOFF, compactionIdentity } from "../../mpep/shared/compaction-request.ts";
import { assistant } from "../shared/compaction-fixture.ts";

// Real Pi run controller, queues, compaction and request transforms; no network or child process.
async function host(
	t: TestContext,
	configure: (pi: ExtensionAPI) => void,
	auto = true,
	mount?: Parameters<typeof installAsk>[1],
) {
	const cwd = mkdtempSync(join(tmpdir(), "ask-transition-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	let disposeAsk: (() => void) | undefined;
	let cleanup: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			disposeAsk?.();
			await cleanup?.();
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: auto, keepRecentTokens: 1, reserveTokens: 1024 } });
	const manager = SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
	const target = manager.appendMessage(assistant());
	manager.appendMessage({ role: "user", content: "a second request", timestamp: 2 });
	let api!: ExtensionAPI;
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [pi => {
			api = pi;
			disposeAsk = installAsk(pi, mount ?? (() => assert.fail("unexpected UI")), {});
			configure(pi);
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null,
		modelsStorePath: join(cwd, "store.json"), refreshOnCreate: false,
	});
	cleanup = () => modelRuntime.dispose();
	await modelRuntime.setRuntimeApiKey("openai", "offline-only");
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
		modelRuntime, model: getModel("openai", "gpt-4o"), noTools: "builtin",
	});
	cleanup = async () => { session.dispose(); await modelRuntime.dispose(); };
	const errors: string[] = [];
	await session.bindExtensions({
		mode: mount ? "tui" : "rpc",
		uiContext: mount ? {} as ExtensionUIContext : undefined,
		onError: error => errors.push(error.error),
	});
	const bridge = getAskBridge(api, session.extensionRunner.createContext());
	assert.ok(bridge);
	const settled = Promise.withResolvers<void>();
	const starts: boolean[] = [];
	session.subscribe(event => {
		if (event.type === "agent_start") starts.push(session.isCompacting);
		if (event.type === "agent_settled") settled.resolve();
	});
	const requests: string[] = [];
	const replies: ReturnType<typeof assistant>[] = [];
	session.agent.streamFunction = (model, context) => {
		requests.push(JSON.stringify(context.messages));
		const stream = createAssistantMessageEventStream();
		const message = replies.shift() ?? { ...assistant(), content: [{ type: "text" as const, text: "done" }] };
		const reason = message.stopReason === "length" || message.stopReason === "toolUse" ? message.stopReason : "stop";
		stream.push({ type: "done", reason, message: {
			...message, api: model.api, provider: model.provider, model: model.id,
			// Keep synthetic retries newer than a compaction committed in the same millisecond.
			timestamp: Date.now() + requests.length,
		} });
		stream.end();
		return stream;
	};

	return { session, manager, api, target, bridge, settled, starts, requests, replies, errors };
}

type Host = Awaited<ReturnType<typeof host>>;
type RequestMessage = { role: string; content: unknown };

// A seen notice belongs immediately before the retained reply. A new delivery
// at the end of the request would pass a simple occurrence count as well.
async function continueWithHistory(h: Host, input: string, marker: string) {
	const evidence = () => h.manager.getBranch().filter(entry =>
		(entry.type === "custom" || entry.type === "custom_message") &&
		(entry.customType.startsWith("mpep.ask.") || entry.customType.startsWith("mpep-ask-")),
	);
	const saved = structuredClone(evidence());
	const reply = h.manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
	assert.ok(reply?.type === "message" && reply.message.role === "assistant");
	const original = h.requests.find(request => request.includes(marker));
	assert.ok(original);
	const notice = (JSON.parse(original) as RequestMessage[]).find(m => JSON.stringify(m.content)?.includes(marker));
	assert.ok(notice && notice.role === "user");

	const starts = h.starts.length;
	const count = h.requests.length;
	await h.session.prompt(input);
	assert.deepEqual(h.starts.slice(starts), [false], "only the explicit prompt starts a run");
	assert.equal(h.requests.length, count + 1);
	assert.deepEqual(evidence(), saved, "reading history must not append another source, delivery or receipt");
	const request = h.requests.at(-1)!;
	assert.equal(request.split(marker).length - 1, 1);
	const messages = (JSON.parse(request) as RequestMessage[]).filter(m => m.role !== "system");
	assert.deepEqual(messages.at(-3)?.content, notice.content);
	assert.equal(messages.at(-3)?.role, "user");
	assert.deepEqual(messages.at(-2), JSON.parse(JSON.stringify(reply.message)));
	assert.equal(messages.at(-1)?.role, "user");
	assert.ok(JSON.stringify(messages.at(-1)?.content).includes(input));
	return reply;
}

function checkChildHistory(
	h: Host,
	id: string,
	reply: Awaited<ReturnType<typeof continueWithHistory>>,
	projected: boolean,
) {
	const branch = h.manager.getBranch();
	const saved = branch.filter(e => e.type === "custom" && e.customType === "mpep.ask.child-history.v1");
	assert.equal(saved.length, projected ? 1 : 0);
	if (!projected) return;
	assert.ok(saved[0].type === "custom");
	const data = saved[0].data as {
		assistantId: string;
		sourceId: string;
		children: { details: { questionId: string } }[];
	};
	assert.deepEqual(data.children.map(child => child.details.questionId), [id]);
	assert.equal(data.assistantId, reply.id);
	assert.equal(data.sourceId, reply.parentId);
	assert.ok(branch.some(e =>
		e.id === data.sourceId && e.type === "custom" && e.customType === "mpep.ask.local-projection-source.v1",
	));
}

for (const when of ["before receipt", "during threshold compaction"] as const) {
	test(`Ask: a real local confirmation reaches the first continuation once (${when})`, async t => {
		let view!: { read: () => readonly AskCard[]; confirm: (id: string, answer: string) => void };
		const answer = "fixture-answer-613";
		const submit = () => view.confirm(view.read()[0].questionId, answer);
		const h = await host(t, pi => {
			pi.on("tool_execution_end", (event, ctx) => {
				if (event.toolName !== "ask" || when !== "before receipt") return;
				const leaf = ctx.sessionManager.getLeafId();
				submit();
				assert.equal(ctx.sessionManager.getLeafId(), leaf);
			});
			pi.on("session_before_compact", ({ preparation }) => {
				assert.equal(when, "during threshold compaction");
				submit();
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
			});
		}, true, (_ctx, read, confirm) => {
			view = { read, confirm };
			return { changed() {}, dispose() {} };
		});
		const call = assistant("toolUse");
		call.content = [{ type: "toolCall", id: "local", name: "ask", arguments: { question: "Which?" } }];
		if (when === "during threshold compaction") {
			call.usage.input = h.session.model!.contextWindow - 32;
			call.usage.totalTokens = call.usage.input + call.usage.output;
		}
		h.replies.push(call);
		await h.session.prompt("ask a local question");
		assert.deepEqual(h.errors, []);
		assert.deepEqual(h.starts, [false]);
		assert.equal(h.requests.length, 2);
		assert.equal(h.requests[1].split(answer).length - 1, 1);
		const path = h.manager.getBranch();
		const receipt = path.find(e => e.type === "message" && e.message.role === "toolResult");
		assert.ok(receipt);
		assert.equal(path.filter(e => e.type === "custom_message" && e.customType === "mpep-ask-answers").length, 1);
		assert.deepEqual(view.read(), []);
		await h.session.navigateTree(receipt.id);
		assert.equal(view.read()[0].question, "Which?");
		await h.session.navigateTree(path.at(-1)!.id);
		assert.deepEqual(view.read(), []);
		assert.equal(h.manager.getEntries().length, path.length);
		assert.deepEqual(h.starts, [false]);
		assert.deepEqual(h.errors, []);

		// The ordinary steer is already formal. Return to its confirmation to
		// exercise request-only recovery. Threshold delivery instead bridges the
		// first continuation before Pi appends the passive message at turn_end.
		if (when === "before receipt") {
			const confirmation = path.find(e => e.type === "custom" && e.customType === "mpep.ask.local-confirmation.v1");
			assert.ok(confirmation);
			await h.session.navigateTree(confirmation.id);
			await h.session.prompt("recover the outstanding answer");
			assert.equal(h.requests.length, 3);
			assert.equal(h.requests.at(-1)!.split(answer).length - 1, 1);
		}
		const delivered = h.manager.getBranch();
		const sourcesOn = (entries: typeof path) => entries.filter(e =>
			e.type === "custom" && e.customType === "mpep.ask.local-projection-source.v1",
		);
		if (when === "before receipt") assert.equal(sourcesOn(path).length, 0, "ordinary steer");
		const sources = sourcesOn(delivered);
		assert.equal(sources.length, 1);
		const reply = delivered.findLast(e => e.type === "message" && e.message.role === "assistant");
		assert.ok(reply);
		assert.equal(reply.parentId, sources[0].id);
		const count = h.requests.length;
		const starts = h.starts.length;
		await h.session.navigateTree(reply.id);
		assert.equal(h.manager.getLeafId(), reply.id);
		assert.equal(h.requests.length, count, "navigation cannot start a run");
		assert.equal(h.starts.length, starts);
		const selected = await continueWithHistory(h, "continue from the exact assistant node", answer);
		assert.equal(selected.id, reply.id);
		assert.equal(h.requests.length, count + 1);
		assert.deepEqual(view.read(), []);

		// The fork ends at the same reply, before any later receipt or passive copy.
		h.manager.createBranchedSession(reply.id);
		await h.session.bindExtensions({ mode: "tui" });
		assert.equal(h.starts.length, starts + 1);
		assert.equal(h.manager.getLeafId(), reply.id);
		const forked = await continueWithHistory(h, "continue from a fork of the same node", answer);
		assert.equal(forked.id, reply.id);
		assert.equal(h.requests.length, count + 2);
		assert.deepEqual(view.read(), []);
		assert.deepEqual(h.errors, []);
	});
}

for (const phase of ["manual", "navigation", "cancelled navigation"] as const) {
	test(`Ask: no nested run during ${phase}, then exactly one live notice`, { timeout: 10_000 }, async t => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager, target, bridge, settled, starts, requests, errors } = await host(t, pi => {
			pi.on("session_before_compact", async ({ preparation }) => {
				entered.resolve();
				await release.promise;
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
			});
			pi.on("session_before_tree", async () => {
				entered.resolve();
				await release.promise;
				return { cancel: phase === "cancelled navigation" };
			});
		}, false);

		const transition = phase === "manual" ? session.compact() : session.navigateTree(target);
		void transition.catch(entered.reject);
		const card = createAskCard("Choose a branch?");
		try {
			await entered.promise;
			assert.equal(session.isIdle, false);
			assert.equal(session.isStreaming, false);
			assert.ok(bridge.register({ card, source: "fixture", taskId: "one", deliver: async () => "queued" }));
			assert.equal(session.isStreaming, false, "sendCustomMessage must not enter _startRun here");
		} finally {
			release.resolve();
		}
		await transition;
		// The outbox probe is unref'ed; keep this isolated test alive while waiting for the real settlement.
		const timeout = setTimeout(() => settled.reject(new Error("missing Ask delivery")), 3000);
		try { await settled.promise; } finally { clearTimeout(timeout); }
		assert.deepEqual(errors, []);
		assert.deepEqual(starts, [false]);
		assert.equal(requests.length, 1);
		assert.ok(requests[0].includes(card.questionId));
		assert.equal(manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "mpep-ask-child").length, 1);
	});
}

function question({ bridge }: Awaited<ReturnType<typeof host>>) {
	const card = createAskCard("Choose a branch?");
	const revoke = bridge.register({ card, source: "fixture", taskId: "one", deliver: async () => "queued" });
	assert.ok(revoke);
	return { id: card.questionId, revoke };
}

test("C12: a foreign runner or replaced header cannot hold a live child question", async t => {
	const h = await host(t, () => {});
	const request = compactionIdentity(h.session.extensionRunner.createContext());
	for (const owner of [{ ...request.owner, runner: {} }, { ...request.owner, header: {} }]) {
		h.api.events.emit(COMPACTION_HANDOFF, { kind: "hold", request: { ...request, owner } });
	}
	const child = question(h);
	await h.session.waitForIdle();
	assert.deepEqual(h.errors, []);
	assert.equal(h.requests.length, 1);
	assert.ok(h.requests[0].includes(child.id));
});

for (const cleared of [false, true]) {
	test(`Ask: a child steer behind a user head follows the original queue (cleared=${cleared})`, async t => {
		let id = "";
		let head: object | undefined;
		let delivered: object | undefined;
		const h = await host(t, pi => {
			pi.on("message_end", async ({ message }) => {
				if (message.role !== "assistant" || id) return;
				await h.session.steer("same input");
				id = question(h).id;
			});
			// Ask has already observed this boundary, but Pi has not drained it yet.
			pi.on("turn_end", ({ context }) => {
				if (head) return;
				const [first] = context.pendingMessages;
				assert.equal(first?.role, "user");
				head = first;
				if (cleared) {
					h.session.clearQueue();
					h.session.agent.steer(structuredClone(first));
				}
			});
			pi.on("message_start", ({ message }) => {
				if (head && message.role === "user") delivered = message;
			});
		});
		await h.session.prompt("seed");
		assert.ok(id && head && delivered);
		assert.equal(delivered === head, !cleared);
		assert.deepEqual(h.starts, [false]);
		const reply = await continueWithHistory(h, "next natural request", id);
		assert.deepEqual(h.errors, []);
		const copies = h.requests.map(request => request.split(id).length - 1);
		assert.deepEqual(copies, cleared ? [0, 1, 1] : [0, 0, 1, 1]);
		checkChildHistory(h, id, reply, cleared);
		const formal = h.manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "mpep-ask-child");
		assert.equal(formal.length, cleared ? 0 : 1);
	});
}

for (const recovery of ["cancelled", "failed", "retry", "retry limit", "output limit"] as const) {
	test(`Ask: only an omitted length attempt needs its projection again (${recovery})`, async t => {
		const failures: Array<{ aborted: boolean; willRetry: boolean }> = [];
		const attempts: boolean[] = [];
		let firstKept: string | undefined;
		const h = await host(t, pi => {
			pi.on("session_before_compact", ({ preparation, willRetry }) => {
				attempts.push(willRetry);
				firstKept = preparation.firstKeptEntryId;
				if (recovery === "cancelled") return { cancel: true };
				return { compaction: {
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					// Throw inside Pi's compaction path, not in the hook (the runner
					// catches hook errors and would fall back to a real model call).
					get summary() {
						if (recovery === "failed") throw new Error("offline summary failed");
						return "offline";
					},
				} };
			});
			pi.on("session_compact_failed", ({ aborted, willRetry }) => { failures.push({ aborted, willRetry }); });
		});

		// Lose a real queued ticket. An omitted attempt must not own the
		// history slot; the first retained reply should own it exactly once.
		let id = "";
		const detach = h.session.subscribe(event => {
			if (event.type !== "agent_start") return;
			id = question(h).id;
			h.session.clearQueue();
		});
		await h.session.prompt("seed");
		detach();
		assert.ok(id);
		const truncated = assistant("length");
		truncated.content = [{ type: "text", text: "partial" }];
		if (recovery === "output limit") {
			truncated.usage.output = h.session.model!.maxTokens;
			truncated.usage.totalTokens = truncated.usage.input + truncated.usage.output;
		}
		h.replies.push(truncated);
		if (recovery === "retry limit") h.replies.push(truncated);
		await h.session.prompt("project");

		const omitted = recovery !== "output limit";
		assert.deepEqual(attempts, omitted ? [true] : []);
		const failed = recovery === "cancelled" || recovery === "failed" || recovery === "retry limit";
		assert.deepEqual(failures, failed ? [{ aborted: recovery === "cancelled", willRetry: false }] : []);
		const branch = h.manager.getBranch();
		const edits = branch.filter(e => e.type === "context_edit" && e.replacement === null);
		assert.equal(edits.length, omitted ? 1 : 0);
		if (omitted) {
			const first = branch.find(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "length");
			assert.ok(first && edits[0].type === "context_edit" && edits[0].targetId === first.id);
		}
		const retried = recovery === "retry" || recovery === "retry limit";
		assert.equal(h.requests.length, retried ? 3 : 2);
		const cuts = branch.filter(e => e.type === "compaction");
		assert.deepEqual(cuts.map(cut => cut.firstKeptEntryId), retried ? [firstKept] : []);
		if (recovery === "cancelled" || recovery === "failed") {
			assert.ok(!branch.some(e => e.type === "custom" && e.customType === "mpep.ask.child-history.v1"));
			await h.session.prompt("next real request");
		}

		const reply = await continueWithHistory(h, "already consumed", id);
		assert.deepEqual(h.requests.map(request => request.split(id).length - 1), omitted ? [0, 1, 1, 1] : [0, 1, 1]);
		assert.ok(reply.message.role === "assistant");
		assert.equal(reply.message.stopReason, recovery === "retry limit" || recovery === "output limit" ? "length" : "stop");
		assert.ok(!edits.some(edit => edit.type === "context_edit" && edit.targetId === reply.id));
		checkChildHistory(h, id, reply, true);
		assert.ok(!h.manager.getBranch().some(e => e.type === "custom_message" && e.customType === "mpep-ask-child"));
		assert.deepEqual(h.errors, []);
	});
}

for (const phase of ["ordinary", "threshold", "threshold with prior steer", "cancelled threshold"] as const) {
	test(`Ask: the first tool continuation sees one notice without a late wake (${phase})`, async t => {
		let id = "";
		const compactions: string[] = [];
		const h = await host(t, pi => {
			pi.registerTool({
				name: "offline_step", label: "Step", description: "Offline fixture", parameters: Type.Object({}),
				async execute() {
					if (phase === "ordinary") id = question(h).id;
					if (phase === "threshold with prior steer") {
						pi.sendMessage({ customType: "fixture", content: "prior steer", display: false }, { deliverAs: "steer" });
					}
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			});
			pi.on("session_before_compact", ({ reason, preparation }) => {
				compactions.push(reason);
				id = question(h).id;
				question(h).revoke();
				if (phase === "cancelled threshold") return { cancel: true };
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
			});
		});
		const call = assistant("toolUse");
		call.content = [{ type: "toolCall", id: "call", name: "offline_step", arguments: {} }];
		if (phase !== "ordinary") {
			call.usage.input = h.session.model!.contextWindow - 32;
			call.usage.totalTokens = call.usage.input + call.usage.output;
		}
		h.replies.push(call);
		await h.session.prompt("use the step");
		assert.deepEqual(h.errors, []);
		assert.deepEqual(compactions, phase === "ordinary" ? [] : ["threshold"]);
		assert.ok(id);
		assert.equal(h.requests.length, 2);
		assert.equal(h.requests[1].split(id).length - 1, 1);
		if (phase === "threshold with prior steer") assert.match(h.requests[1], /prior steer/);
		assert.deepEqual(h.starts, [false]);
		assert.equal(h.manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "mpep-ask-child").length, 1);
	});
}

for (const intercepted of [false, true]) {
	test(`Ask: reserve an idle resume through Pi input preflight (intercepted=${intercepted})`, async t => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await host(t, pi => {
			pi.on("input", async event => {
				if (event.text !== "resume") return;
				entered.resolve();
				await release.promise;
				if (intercepted) return { action: "handled" };
			});
		});
		const request = { sessionManager: h.manager, sessionId: h.manager.getSessionId() };
		h.api.events.emit(COMPACTION_HANDOFF, { kind: "hold", request });
		const first = question(h);
		h.api.events.emit(COMPACTION_HANDOFF, { kind: "resume", request, text: "resume" });
		const resume = h.session.sendUserMessage("resume", { deliverAs: "followUp" });
		let live = first;
		try {
			await entered.promise;
			assert.equal(h.session.isIdle, true, "preflight is invisible to isIdle");
			first.revoke();
			live = question(h);
			assert.equal(h.session.isStreaming, false, "no custom run may overtake input");
		} finally {
			release.resolve();
		}
		await resume;
		if (intercepted) {
			assert.deepEqual(h.starts, []);
			await h.session.prompt("real request");
		}
		assert.deepEqual(h.errors, []);
		assert.deepEqual(h.starts, [false]);
		assert.equal(h.requests.length, 1);
		assert.ok(h.requests[0].includes(intercepted ? "real request" : "resume"));
		assert.ok(!h.requests[0].includes(first.id));
		assert.equal(h.requests[0].split(live.id).length - 1, 1);
	});
}
