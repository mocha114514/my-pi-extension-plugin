import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createAssistantMessageEventStream, getCurrentSystemPrompt, InMemoryCredentialStore, InMemoryModelsStore,
	type AssistantMessage, type Message,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, createCodemodeExtension, createMcpExtension,
	DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { ChristinaWakeupBatchEnvelope } from "../../mpep/christina-mode/protocol.ts";
import type { FleetSession } from "../../mpep/christina-mode/foreground/fleet-session.ts";
import type { ChristinaWorkerHooks, ChristinaWorkerManager } from "../../mpep/christina-mode/worker/index.ts";

const EARLIER = "Earlier extension text";
const LATER = "Later extension text";
// The policy rides in Pi's `addendum` slot (appendSystemPrompt), which Pi renders
// right after the base prompt and before every extension section.
const POLICY_SECTION = "addendum";
const NOTICE_TYPE = "mpep-christina-notice";

function textOf(messages: Message[]): string {
	return messages.flatMap(message => typeof message.content === "string" ? [message.content]
		: message.content.flatMap(part => part.type === "text" ? [part.text] : [])).join("\n");
}

// Replace the manager factory, not the fleet hooks: completion recording,
// delayed wakeups, unread consumption and the foreground queue are all real.
async function offlineWorker(fleet: FleetSession, name = "Offline") {
	const { TREE_INSTANCE_PROTOCOL } = await import("../../mpep/christina-mode/roster/slots.ts");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const { GUARD_NOTICE, WorkerGuardChannel } = await import("../../mpep/christina-mode/worker/guard-channel.ts");
	const { isPluginEnabled } = await import("../../mpep/manager/preferences.ts");
	const { binding } = fleet as unknown as { binding: Parameters<FleetSession["bind"]>[0] };
	const approvals = new Set<string>();
	const navigation = new Set<string>();
	const cleanup = new Set<() => void>();
	let hooks!: ChristinaWorkerHooks;
	let beginBinding!: () => () => void;
	let deliveryWrites = 0;
	binding.make = (workerId, captured) => {
		hooks = captured;
		// Simulate only the worker's notifications. The real RPC parser and
		// per-launch guard channel must verify each binding before admission.
		const rpc = new ChristinaRpcClient(process.cwd(), []);
		const channel = new WorkerGuardChannel();
		rpc["guardChannel"] = channel;
		let generation = 0;
		beginBinding = () => {
			const current = ++generation;
			const notify = (phase: "loading" | "ready", guard?: "registered" | "disabled") => {
				const message = GUARD_NOTICE + channel.token + ":" + JSON.stringify({ generation: current, phase, guard });
				rpc["handleData"](JSON.stringify({
					type: "extension_ui_request", method: "notify", id: `guard-${current}-${phase}`, message,
				}) + "\n");
			};
			notify("loading");
			return () => {
				notify("ready", isPluginEnabled("delete-guard") ? "registered" : "disabled");
				assert.ok(channel.ready);
			};
		};
		return {
			workerId, hooks, [TREE_INSTANCE_PROTOCOL]: true,
			setApprovalRequired(required: boolean) { rpc.setApprovalRequired(required); },
			get guardAdmission() { return rpc.alive ? rpc.guardAdmission : undefined; },
			async startReady() {
				rpc.alive = true;
				const ready = beginBinding();
				ready();
			},
			hasLiveProcess: () => rpc.alive,
			getSnapshot: () => ({ alive: rpc.alive, status: "idle" }),
			async releaseIdle() { rpc.alive = false; },
			readNavigationReceipt: (id: string) => navigation.has(id) ? { editorText: "offline draft" } : undefined,
			readApprovalDetail: (id: string) => approvals.has(id)
				? { recordDelivery: () => { deliveryWrites++; } } : undefined,
			isCleanupCompleted: () => !rpc.alive,
			onCleanupComplete: (done: () => void) => cleanup.add(done),
			async disposeAsync() {
				rpc.alive = false;
				for (const done of cleanup) done();
			},
		} as unknown as ChristinaWorkerManager;
	};
	const { workerId } = await fleet.roster.manage("create", undefined, undefined, undefined, name);
	assert.ok(workerId && hooks.onRunCompletion);
	return { workerId, hooks, approvals, navigation, beginBinding, deliveryWrites: () => deliveryWrites };
}

test("real Pi applies Christina policy to an idle wakeup and keeps it when steering a live run", {
	// This budget includes cold extension imports and all sequential
	// scenarios sharing the same offline session, not just one provider call.
	timeout: 20_000,
}, async t => {
	const root = mkdtempSync(join(tmpdir(), "christina-pi-wakeup-"));
	const cwd = process.cwd();
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousWorker = process.env.MPEP_CHRISTINA_WORKER;
	let closeSession: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await closeSession?.(); }
		finally {
			process.chdir(cwd);
			if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgent;
			if (previousWorker === undefined) delete process.env.MPEP_CHRISTINA_WORKER;
			else process.env.MPEP_CHRISTINA_WORKER = previousWorker;
			rmSync(root, { recursive: true, force: true });
		}
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		t.mock.method(childProcess, method, () => { throw new Error(`Unexpected ${method}`); });
	}
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	process.chdir(root);
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.MPEP_CHRISTINA_WORKER;

	const { default: christina } = await import("../../mpep/christina-mode/index.ts");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const { buildRosterReadyEvent } = await import("../../mpep/christina-mode/protocol.ts");
	// Leave the only server connecting. Codemode must list its pending namespace
	// before any tools arrive, leaving no separate MCP server section.
	const pendingMcp = createInMemoryTransportPair();
	t.after(() => pendingMcp.server.close());
	await pendingMcp.server.start();
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true,
		noThemes: true, noContextFiles: true, systemPrompt: "Fixture base system prompt",
		extensionFactories: [
			pi => { pi.on("before_agent_start", event => { event.systemPromptOptions.sections.earlier = EARLIER; }); },
			christina,
			createCodemodeExtension({ mode: "only" }),
			createMcpExtension({
				loadConfig: () => ({
					servers: [{ name: "pending-docs", config: { command: "fixture", exposure: "codemode" }, source: "test" }],
					errors: [],
				}),
				createTransport: () => pendingMcp.client,
			}),
			pi => { pi.on("before_agent_start", event => { event.systemPromptOptions.sections.later = LATER; }); },
		],
	});
	// Load only the inline factories. No package discovery or external tools.
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const sessionManager = SessionManager.inMemory(root);
	sessionManager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("anthropic", "synthetic-offline-test-key");
	const { session } = await createAgentSession({
		cwd: root, agentDir: root, resourceLoader, sessionManager, modelRuntime,
		model: getModel("anthropic", "claude-sonnet-4-6"),
		settingsManager: SettingsManager.inMemory({
			steeringMode: "one-at-a-time",
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
		}),
	});
	const shared = getSharedLifecycle();
	let releaseStream: (() => void) | undefined;
	closeSession = async () => {
		releaseStream?.();
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { session.dispose(); }
		await Promise.all(shared.retiringFleets.values());
		await modelRuntime.dispose();
	};

	const requests: Array<{ prompt: string; text: string }> = [];
	const errors: string[] = [];
	let holdNext = false;
	let rateLimitNext = false;
	// Replace only the provider transport: Pi still runs its real prompt,
	// extension runner, context transform, queues and settlement events.
	session.agent.streamFunction = (model, context, options) => {
		requests.push({
			prompt: getCurrentSystemPrompt(context.messages),
			text: textOf(context.messages.filter(message => message.role !== "system")),
		});
		const response = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant", content: [{ type: "text", text: "offline" }],
			api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		const finish = () => {
			releaseStream = undefined;
			if (options?.signal?.aborted) {
				response.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted", content: [] } });
			} else if (rateLimitNext) {
				rateLimitNext = false;
				response.push({
					type: "error", reason: "error",
					error: { ...message, stopReason: "error", content: [], errorMessage: "429 Too Many Requests" },
				});
			} else response.push({ type: "done", reason: "stop", message });
		};
		if (holdNext) {
			holdNext = false;
			releaseStream = finish;
		} else finish();
		return response;
	};
	await session.bindExtensions({
		mode: "tui", uiContext: { setWidget() {}, notify() {} } as unknown as ExtensionUIContext,
		onError: error => errors.push(`${error.event}: ${error.error}`),
	});
	assert.ok(shared.fleet, errors.join("\n"));
	const fleet = shared.fleet;
	const wakeupAndWaitForSettled = (workerId: string) => {
		const settled = new Promise<void>(resolve => {
			const stop = session.subscribe(event => {
				if (event.type !== "agent_settled") return;
				stop();
				resolve();
			});
		});
		fleet.hold([buildRosterReadyEvent([workerId])]);
		fleet.commitBinding();
		return settled;
	};

	await session.prompt("first user prompt");
	const prompt = requests[0]?.prompt;
	assert.ok(prompt);
	assert.match(prompt, /<earlier>\nEarlier extension text\n<\/earlier>/);
	assert.match(prompt, /<addendum>\n\s*<Christina_mode>[\s\S]*?<\/Christina_mode>\s*\n<\/addendum>/);
	assert.ok(prompt.indexOf("<addendum>") < prompt.indexOf("<earlier>"), "the policy precedes every extension section");

	// Check the rendered section itself: a namespace in a later section must not satisfy this assertion.
	const lines = prompt.split("\n");
	const start = lines.indexOf("<codemode>");
	const end = lines.indexOf("</codemode>");
	assert.ok(start >= 0 && end > start, "the request includes a complete codemode section");
	const pendingDocs = lines.slice(start + 1, end).filter(line => line.includes("mcp__pending_docs"));
	assert.deepEqual(pendingDocs, [
		"- mcp__pending_docs (connecting: its tools are not listed yet; a call to one by name waits for it)",
	]);
	assert.doesNotMatch(prompt, /<mcp_servers>/, "the only server is already listed in codemode");

	assert.match(prompt, /<later>\nLater extension text\n<\/later>/);
	assert.doesNotMatch(session.systemPrompt, /<Christina_mode>/, "the policy is not part of Pi's base prompt");

	// Pi runs before_agent_start for an idle custom trigger, just as for user input.
	await session.sendCustomMessage({ customType: "other", content: "unrelated", display: false }, { triggerTurn: true });
	assert.equal(requests[1]?.prompt, prompt);
	await wakeupAndWaitForSettled("idle-worker");
	const wakeup = requests[2]!;
	assert.equal(wakeup.prompt, prompt);
	assert.match(wakeup.text, /wakeup_batch/);
	assert.match(wakeup.text, /Live workers: idle-worker\./);
	assert.doesNotMatch(wakeup.text, /<christina-mode-wakeup-policy>/, "the idle trigger gets policy from the native hook");

	// A wakeup during streaming must steer the existing run rather than start it again.
	holdNext = true;
	const second = session.prompt("second user prompt");
	await t.waitFor(() => assert.ok(releaseStream));
	const steered = wakeupAndWaitForSettled("steered-worker");
	await t.waitFor(() => assert.ok(session.agent.hasQueuedMessages()));
	assert.equal(requests.length, 4, "the wakeup waits for the in-flight provider request");
	releaseStream!();
	await second;
	await steered;
	assert.equal(requests.length, 5);
	assert.equal(requests[3]?.prompt, prompt);
	assert.equal(requests[4]?.prompt, prompt);
	assert.doesNotMatch(requests[3]!.text, /Live workers: steered-worker\./);
	assert.match(requests[4]!.text, /wakeup_batch/);
	assert.match(requests[4]!.text, /Live workers: steered-worker\./);

	const entries = sessionManager.getEntries();
	const wakeupNotices = entries.filter(entry => entry.type === "custom_message" && entry.customType === NOTICE_TYPE &&
		typeof entry.content === "string" && /Live workers: (idle|steered)-worker\./.test(entry.content));
	assert.equal(wakeupNotices.length, 2, "each triggered wakeup is persisted once");
	assert.equal(entries.filter(entry => entry.type === "message" && entry.message.role === "system" &&
		entry.message.sections?.[POLICY_SECTION]).length, 1, "Pi records a section patch, not one full override per request");
	assert.doesNotMatch(JSON.stringify(wakeupNotices), /<christina-mode-wakeup-policy>/, "notices never store an inline policy block");
	assert.deepEqual(errors, []);

	// Bound individual scenarios independently; keep the shorter waitFor limits.
	const scenarioOptions = { timeout: 5_000 };
	const worker = await offlineWorker(fleet);
	const { workerId, hooks } = worker;
	await t.test("a live offline worker cannot dispatch while its guard is rebinding", scenarioOptions, async () => {
		const { DISPATCH_PROOF } = await import("../../mpep/christina-mode/roster/slots.ts");
		let admitted = 0;
		const probe = () => fleet.roster.useWorker(workerId, () => ++admitted, DISPATCH_PROOF);
		const ready = worker.beginBinding();
		await assert.rejects(probe(), /Deletion approval is being verified/);
		assert.equal(admitted, 0);
		ready();
		assert.equal(await probe(), 1);
	});
	const reads = t.mock.method(fleet, "unreadIdsForRecovery");
	const steers = t.mock.method(session.agent, "steer");
	const finished = (summary: string) => ({
		eventType: "worker_finished" as const, summary, elapsedSeconds: 1, hasTextOutput: false, nextActions: [],
	});
	const record = (payload: ReturnType<typeof finished>) => {
		const wake = hooks.onRunCompletion!(payload);
		assert.ok(wake);
		return wake;
	};
	const unreadIds = () => fleet.listUnread(workerId).map(event => event.id);
	const duringStream = async (
		action: "deliver" | "escape" | "dequeue",
		wake: () => void,
		afterQueue?: () => void,
	) => {
		const before = requests.length;
		holdNext = true;
		const run = session.prompt("hold the provider");
		await t.waitFor(() => assert.ok(releaseStream));
		// Identical custom message in two roles. Only the actual steer can hide
		// another queue item. The passive one survives clearQueue in Pi's buffer.
		const reminder = { customType: "compact-forewarn-reminder", content: "fixture-reminder", display: false };
		if (action === "deliver") await session.sendCustomMessage(reminder, { triggerTurn: true, deliverAs: "steer" });
		if (action === "escape") await session.sendCustomMessage(reminder, { triggerTurn: false });
		const sent = steers.mock.callCount();
		wake();
		await t.waitFor(() => assert.ok(steers.mock.callCount() > sent && session.agent.hasQueuedMessages()));
		const queued = steers.mock.calls.at(-1)?.arguments[0];
		assert.ok(queued?.role === "custom" && queued.customType === NOTICE_TYPE && typeof queued.content === "string");
		assert.ok(queued.details);
		const content = queued.content;
		afterQueue?.();
		if (action !== "deliver") assert.deepEqual(session.clearQueue(), { steering: [], followUp: [] });
		const abort = action === "escape" ? session.abort() : undefined;
		releaseStream!();
		await Promise.all([run, abort]);
		assert.equal(requests.length - before, action === "deliver" ? 3 : 1, "a lost steer must not start another turn");
		return { content, details: queued.details };
	};

	await t.test("a real custom head protects a hidden completion until its own delivery", scenarioOptions, async () => {
		let received: unknown;
		const stop = session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "custom" && event.message.customType === NOTICE_TYPE) {
				received = event.message.details;
			}
		});
		const queued = await duringStream("deliver", record(finished("regular-completion")));
		stop();
		assert.equal(received, queued.details);
		assert.match(requests.at(-2)!.text, /fixture-reminder/);
		assert.doesNotMatch(requests.at(-2)!.text, /regular-completion/);
		assert.equal(requests.at(-1)!.text.match(/regular-completion/g)?.length, 1);
		await session.prompt("after normal delivery");
		assert.equal(requests.at(-1)!.text.match(/regular-completion/g)?.length, 1, "only the history copy remains");
		assert.equal(reads.mock.callCount(), 2, "one send check and one finalization, never a history scan");
	});

	await t.test("Esc with a passive reminder recovers only the unconsumed ID of equal completions", scenarioOptions, async () => {
		const previous = new Set(unreadIds());
		const priorReads = reads.mock.callCount();
		const payload = finished("twin-completion");
		const first = record(payload);
		const consumed = unreadIds().find(id => !previous.has(id));
		const second = record(payload);
		assert.ok(consumed);
		const queued = await duringStream("escape", () => { first(); second(); });
		const batch = JSON.parse(queued.content);
		const event = { ...payload, workerId, name: "Offline" };
		assert.deepEqual(batch.events, [event, event]);
		fleet.consumeUnread(workerId, [consumed]);
		const remaining = unreadIds();
		assert.equal(remaining.length, previous.size + 1);
		await session.prompt("first natural request after Esc");
		assert.equal(requests.at(-1)!.text.match(/fixture-reminder/g)?.length, 2, "the passive append survived Esc");
		const expected = JSON.stringify({ ...batch, events: batch.events.slice(1) });
		assert.ok(requests.at(-1)!.text.includes(expected), "preserves the original envelope and issuedAt");
		assert.equal(requests.at(-1)!.text.match(/twin-completion/g)?.length, 1);
		await session.prompt("second natural request after Esc");
		assert.doesNotMatch(requests.at(-1)!.text, /twin-completion/);
		assert.doesNotMatch(JSON.stringify(sessionManager.getEntries()), /twin-completion/);
		assert.deepEqual(unreadIds(), remaining);
		assert.equal(reads.mock.callCount() - priorReads, 2, "one send check and one recovery");
	});

	await t.test("dequeued approvals survive Pi's 429 retry unless withdrawn before the rebuilt context", scenarioOptions, async () => {
		await duringStream("dequeue", () => {
			for (const requestId of ["approval-live", "approval-withdrawn", "approval-decided"]) {
				worker.approvals.add(requestId);
				hooks.onWakeup({ eventType: "worker_awaiting_deletion_approval", requestId, summary: "review", nextActions: [] });
			}
			fleet.hold([buildRosterReadyEvent(["synthetic-only"])]);
			fleet.commitBinding();
		});
		const priorReads = reads.mock.callCount();
		worker.approvals.delete("approval-decided");
		const remaining = unreadIds();
		const before = requests.length;
		const stop = session.subscribe(event => {
			if (event.type === "auto_retry_start") worker.approvals.delete("approval-withdrawn");
		});
		rateLimitNext = true;
		try { await session.prompt("after queue retrieval"); }
		finally { stop(); }
		assert.equal(requests.length - before, 2, "only the natural request and Pi's retry");
		assert.match(requests[before]!.text, /approval-live/);
		assert.match(requests[before]!.text, /approval-withdrawn/);
		assert.doesNotMatch(requests[before]!.text, /approval-decided|synthetic-only/);
		assert.equal(requests.at(-1)!.text.match(/approval-live/g)?.length, 1);
		assert.doesNotMatch(requests.at(-1)!.text, /approval-withdrawn|approval-decided|synthetic-only/);
		assert.equal(worker.deliveryWrites(), 0);
		assert.deepEqual(unreadIds(), remaining);
		await session.prompt("after approval recovery");
		assert.doesNotMatch(requests.at(-1)!.text, /approval-live/);
		assert.equal(reads.mock.callCount() - priorReads, 2, "recheck once per attempt, not per event or after success");
	});

	await t.test("a failed publication stays recoverable after an inconclusive read without another journal write", scenarioOptions, async t => {
		const storage = fleet["unreadEvents"]!;
		const snapshot = join(fleet.store.archiveDirectory, "christina-unread-events.json");
		const journal = join(fleet.store.archiveDirectory, "christina-unread-pending.json");
		const readJournal = () => JSON.parse(fs.readFileSync(journal, "utf8"));
		const renameSync = fs.renameSync;
		const rename = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
			if (args[1] === snapshot) throw new Error("injected publication failure");
			renameSync(...args);
		});
		syncBuiltinESMExports();
		let id: string;
		let stagedJournal: string;
		try {
			await duringStream("dequeue", record(finished("journal-only-completion")));
			stagedJournal = fs.readFileSync(journal, "utf8");
			const { events, publication } = JSON.parse(stagedJournal);
			assert.equal(events.length, 1);
			id = events[0].id;
			assert.ok(fs.existsSync(join(fleet.store.archiveDirectory, publication)));
			assert.equal(fleet["pendingUnread"]?.size, 0);
			assert.ok(!storage.list(workerId).some(event => event.id === id));
			const writes = t.mock.method(storage, "persist");
			assert.equal(fleet.unreadIdsForRecovery()?.get(id), workerId);
			assert.equal(writes.mock.callCount(), 0, "the recovery read must not trigger a publication retry");

			// The provider succeeds, but the archive was unavailable for this request.
			t.mock.method(storage, "unreadIdsForRecovery", () => { throw new Error("transient read failure"); }, { times: 1 });
			await session.prompt("while the archive is unavailable");
			assert.doesNotMatch(requests.at(-1)!.text, /journal-only-completion/);
			await session.prompt("after the archive is readable again");
			assert.equal(requests.at(-1)!.text.match(/journal-only-completion/g)?.length, 1);
			await session.prompt("after journal recovery");
			assert.doesNotMatch(requests.at(-1)!.text, /journal-only-completion/);
			assert.deepEqual(readJournal().events, events, "C4 may retry publication, never append a duplicate ID");
		} finally {
			rename.mock.restore();
			syncBuiltinESMExports();
		}
		assert.deepEqual(unreadIds().filter(value => value === id), [id], "normal publication retains the original ID");
		fleet.consumeUnread(workerId, [id]);

		// Reproduce a committed rename with an unpruned journal and a predecessor
		// that consumed the snapshot without leaving a receipt. The stage is gone.
		fs.writeFileSync(journal, stagedJournal, { flag: "wx" });
		assert.equal(fleet.unreadIdsForRecovery()?.has(id), false, "a stale journal cannot revive a consumed ID");
		assert.equal(fs.readFileSync(journal, "utf8"), stagedJournal, "the read must leave cleanup to C4");
	});

	await t.test("a user queue head and a hidden completion survive only their own delivery path", scenarioOptions, async () => {
		for (const cleared of [false, true]) {
			const summary = cleared ? "lost-behind-user" : "queued-behind-user";
			const before = requests.length;
			const priorReads = reads.mock.callCount();
			holdNext = true;
			const run = session.prompt("hold for user input");
			await t.waitFor(() => assert.ok(releaseStream));
			await session.steer("user head");
			const sent = steers.mock.callCount();
			record(finished(summary))();
			await t.waitFor(() => assert.ok(steers.mock.callCount() > sent));
			// Public turn_end follows the extension preview but precedes Pi's drain.
			const stop = session.subscribe(event => {
				if (!cleared || event.type !== "turn_end") return;
				const [head] = session.agent.peekQueuedMessages();
				if (head?.role !== "user") return;
				session.clearQueue();
				session.agent.steer(structuredClone(head));
			});
			try {
				releaseStream!();
				await run;
			} finally { stop(); }
			await session.prompt("after user head");
			const copies = requests.slice(before).map(request => request.text.split(summary).length - 1);
			assert.deepEqual(copies, cleared ? [0, 1, 0] : [0, 0, 1, 1]);
			assert.equal(reads.mock.callCount() - priorReads, 2, "after send, only finalization or recovery reads again");
		}
	});

	const approval = (requestId: string) => {
		worker.approvals.add(requestId);
		hooks.onWakeup({ eventType: "worker_awaiting_deletion_approval", requestId, summary: "review", nextActions: [] });
	};
	const navigation = (receiptId: string) => {
		worker.navigation.add(receiptId);
		hooks.onWakeup({
			eventType: "worker_late_navigation_receipt", outcome: "navigated", summary: "late receipt",
			nextActions: [{ tool: "christina_status", args: { workerId, view: "navigation_receipt", receiptId, part: "draft" } }],
		});
	};
	const lastBatch = () => {
		const entry = sessionManager.getEntries().findLast(e => e.type === "custom_message" && e.customType === NOTICE_TYPE);
		assert.ok(entry?.type === "custom_message" && typeof entry.content === "string");
		return JSON.parse(entry.content) as ChristinaWakeupBatchEnvelope;
	};
	const waitForWake = async (wake: () => void | Promise<unknown>) => {
		const before = requests.length;
		await wake();
		await t.waitFor(() => assert.ok(requests.length > before && session.isIdle));
		assert.equal(requests.length, before + 1);
	};

	await t.test("a fully stale held batch never reaches Pi, even after a transient unread failure", scenarioOptions, async t => {
		const sent = t.mock.method(session, "sendCustomMessage");
		const before = requests.length;
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		try {
			approval("no-turn");
			const storage = fleet["unreadEvents"]!;
			const priorReads = reads.mock.callCount();
			t.mock.method(storage, "unreadIdsForRecovery", () => { throw new Error("offline"); }, { times: 1 });
			t.mock.timers.tick(1);
			assert.equal(sent.mock.callCount(), 0);
			worker.approvals.delete("no-turn");
			t.mock.timers.tick(1_000);
			assert.equal(reads.mock.callCount() - priorReads, 2, "retry rather than treating the unknown ID as consumed");
			assert.equal(sent.mock.callCount(), 0);
			assert.equal(requests.length, before);
		} finally { t.mock.timers.reset(); }
	});

	await t.test("unverifiable queued notices recover only on a readable request, with no duplicate wake", scenarioOptions, async t => {
		const valid = record(finished("unknown-valid"));
		const stale = record(finished("unknown-consumed"));
		const consumed = fleet.listUnread(workerId).find(event => event.message.includes("unknown-consumed"))!;
		await duringStream("deliver", () => { valid(); stale(); }, () => {
			// Both the message_end check and this turn's request projection fail.
			t.mock.method(fleet["unreadEvents"]!, "unreadIdsForRecovery", () => { throw new Error("offline"); }, { times: 2 });
		});
		assert.deepEqual(lastBatch().events, []);
		assert.doesNotMatch(requests.at(-1)!.text, /unknown-valid|unknown-consumed/);
		fleet.consumeUnread(workerId, [consumed.id]);
		await session.prompt("retry verification");
		assert.equal(requests.at(-1)!.text.match(/unknown-valid/g)?.length, 1);
		assert.doesNotMatch(requests.at(-1)!.text, /unknown-consumed/);
		await session.prompt("already verified");
		assert.doesNotMatch(requests.at(-1)!.text, /unknown-valid|unknown-consumed/);
		assert.doesNotMatch(JSON.stringify(sessionManager.getEntries()), /unknown-valid|unknown-consumed/);
	});

	await t.test("consumption before the delayed callback and during coalescing leaves ordered live twins", scenarioOptions, async () => {
		const duplicate = finished("held-twin");
		const previous = new Set(unreadIds());
		const first = record(duplicate);
		const id = unreadIds().find(key => !previous.has(key))!;
		fleet.consumeUnread(workerId, [id]);
		first();
		record(finished("held-middle"))();
		record(duplicate)();
		record(finished("held-consumed"))();
		const consumed = fleet.listUnread(workerId).find(event => event.message.includes("held-consumed"))!;
		fleet.consumeUnread(workerId, [consumed.id]);
		const last = record(finished("held-last"));
		const remaining = unreadIds();
		await waitForWake(last);
		assert.deepEqual(lastBatch().events.map(event => event.summary), ["held-middle", "held-twin", "held-last"]);
		assert.equal(requests.at(-1)!.text.match(/held-twin/g)?.length, 1);
		assert.doesNotMatch(requests.at(-1)!.text, /held-consumed/);
		assert.deepEqual(unreadIds(), remaining);
	});

	await t.test("a live approval bypasses the normal deadline without advancing the held batch", scenarioOptions, async t => {
		// Observe the two real sends at the Pi boundary without starting a turn on a virtual clock.
		const batches: ChristinaWakeupBatchEnvelope[] = [];
		t.mock.method(session, "sendCustomMessage", async (message: Parameters<typeof session.sendCustomMessage>[0]) => {
			batches.push(JSON.parse(String(message.content)));
		});
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		try {
			record(finished("normal-first"))();
			t.mock.timers.tick(50);
			record(finished("normal-second"))();
			approval("live-urgent");
			t.mock.timers.tick(1);
			assert.equal(batches.length, 1);
			assert.deepEqual(batches[0].events.map(event => event.eventType), ["worker_awaiting_deletion_approval"]);
			t.mock.timers.tick(48);
			assert.equal(batches.length, 1);
			t.mock.timers.tick(1);
			assert.deepEqual(batches[1].events.map(event => event.summary), ["normal-first", "normal-second"]);
		} finally { t.mock.timers.reset(); }
	});

	await t.test("withdrawal before send drops only the stale approval, without crediting delivery", scenarioOptions, async () => {
		await waitForWake(() => {
			approval("held-revoked");
			approval("held-valid");
			worker.approvals.delete("held-revoked");
		});
		assert.doesNotMatch(requests.at(-1)!.text, /held-revoked/);
		assert.match(requests.at(-1)!.text, /held-valid/);
		assert.equal(worker.deliveryWrites(), 0);
		worker.approvals.delete("held-valid");
		await session.prompt("history after withdrawal");
		assert.equal(requests.at(-1)!.text.match(/held-valid/g)?.length, 1);
	});

	await t.test("normal steer rechecks consumption and reset receipt IDs before persistence", scenarioOptions, async () => {
		const payload = finished("queue-twin");
		const previous = new Set(unreadIds());
		const first = record(payload);
		const id = unreadIds().find(key => !previous.has(key))!;
		const queued = await duringStream("deliver", () => {
			first();
			navigation("queue-reset");
			record(finished("queue-middle"))();
			record(payload)();
			navigation("queue-valid");
		}, () => {
			fleet.consumeUnread(workerId, [id]);
			worker.navigation.delete("queue-reset");
		});
		const original = JSON.parse(queued.content) as ChristinaWakeupBatchEnvelope;
		assert.equal(original.events.length, 5);
		assert.deepEqual(lastBatch(), { ...original, events: original.events.slice(2) });
		assert.equal(requests.at(-1)!.text.match(/queue-twin/g)?.length, 1);
		assert.doesNotMatch(requests.at(-1)!.text, /queue-reset/);
		assert.match(requests.at(-1)!.text, /queue-valid/);
		assert.equal(unreadIds().length, previous.size + 4);
	});

	await t.test("a queued approval can expire without erasing a roster sibling or rewriting history", scenarioOptions, async () => {
		const queued = await duringStream("deliver", () => {
			approval("queue-revoked");
			fleet.hold([buildRosterReadyEvent(["queue-roster"])]);
			fleet.commitBinding();
		}, () => { worker.approvals.delete("queue-revoked"); });
		const original = JSON.parse(queued.content) as ChristinaWakeupBatchEnvelope;
		assert.equal(original.events.length, 2);
		assert.deepEqual(lastBatch(), { ...original, events: original.events.slice(1) });
		assert.doesNotMatch(requests.at(-1)!.text, /queue-revoked/);
		assert.match(requests.at(-1)!.text, /queue-roster/);
		assert.equal(worker.deliveryWrites(), 0);
	});

	await t.test("expiry after an idle trigger starts leaves no actionable event in the committed batch", scenarioOptions, async () => {
		const stop = session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "custom" && event.message.customType === NOTICE_TYPE) {
				worker.approvals.delete("idle-revoked");
			}
		});
		try { await waitForWake(() => approval("idle-revoked")); }
		finally { stop(); }
		assert.deepEqual(lastBatch().events, []);
		assert.doesNotMatch(requests.at(-1)!.text, /idle-revoked/);
		assert.equal(worker.deliveryWrites(), 0);
	});

	await t.test("reset removes report references, but release preserves even an older exact output", scenarioOptions, async () => {
		const { workerId, hooks } = await offlineWorker(fleet, "Reports");
		const output = (summary: string) => {
			const wake = hooks.onRunCompletion!({ ...finished(summary), hasTextOutput: true }, {
				text: `body:${summary}`, completedAt: Date.now(),
			});
			assert.ok(wake);
			wake();
			return fleet.getLatestOutput(workerId)!.outputId;
		};
		const expired = output("report-reset");
		// Model just the observable reset boundary without a control command,
		// process or deletion: the old files leave the slot; unread IDs stay.
		fs.renameSync(join(fleet.store.archiveDirectory, "workers", workerId, "outputs"), join(root, "previous-outputs"));
		const older = output("report-older");
		const newer = output("report-newer");
		const saved = fleet.listUnread(workerId);
		await waitForWake(() => fleet.roster.manage("release", workerId));
		assert.equal(fleet.roster.row(workerId).state, "released");
		assert.equal(fleet.getOutput(workerId, expired), undefined);
		assert.equal(fleet.getOutput(workerId, older)?.text, "body:report-older");
		assert.equal(fleet.getOutput(workerId, newer)?.text, "body:report-newer");
		assert.deepEqual(fleet.listUnread(workerId), saved);
		assert.ok(saved.some(event => event.message.includes(expired)));
		assert.equal(requests.at(-1)!.text.includes(expired), false);
		assert.deepEqual(lastBatch().events.map(event => event.summary), ["report-older", "report-newer"]);
	});

	await t.test("switching the foreground session abandons a lost steer", scenarioOptions, async () => {
		await duringStream("dequeue", record(finished("previous-session-only")));
		const priorReads = reads.mock.callCount();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
		await Promise.all(shared.retiringFleets.values());
		sessionManager.newSession();
		sessionManager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
		await session.extensionRunner.emit({ type: "session_start", reason: "new" });
		assert.ok(shared.fleet && shared.fleet !== fleet);
		const projected = await session.extensionRunner.emitContext([]);
		assert.doesNotMatch(JSON.stringify(projected), /previous-session-only/);
		assert.equal(reads.mock.callCount(), priorReads, "the new foreground never touches the previous archive");
	});
	assert.deepEqual(errors, []);
});
