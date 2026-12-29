import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, mock, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { AgentSessionEvent, ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../mpep/shared/method-wrappers.ts";
import type { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import type { FormatReport } from "../../mpep/christina-mode/storage/report-handoff.ts";
import type { ReportAssignment } from "../../mpep/christina-mode/worker/reports/emission.ts";
import { assertReportSdk } from "./helpers/report-sdk.ts";

const environment = process.env;
let root: string;
before(() => {
	root = fs.mkdtempSync(join(tmpdir(), "christina-emission-"));
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TMPDIR: root, TMP: root, TEMP: root, SystemRoot: environment.SystemRoot,
	};
	const forbidden = () => assert.fail("Unexpected external I/O");
	mock.method(globalThis, "fetch", forbidden);
	for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
		mock.method(childProcess, method, forbidden);
	}
	syncBuiltinESMExports();
});
after(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	process.env = environment;
	fs.rmSync(root, { recursive: true, force: true });
});

const body = "FINAL-完整🧪".repeat(8192);

/** Install the actual distribution's event encoders in RPC order: the RPC
 * listener is already present when the worker receives session_start. */
async function fixture(
	t: TestContext, install: (pi: ExtensionAPI) => void,
	prebind?: (sessionId: string, cwd: string) => void,
	encoder: "dist" | "unknown" | "duplicate" = "dist",
) {
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	assertReportSdk(sdk);
	const modes = join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/modes");
	const { toJsonEvent: encode } = await import(pathToFileURL(join(modes, "json-event.js")).href);
	const { serializeJsonLine } = await import(pathToFileURL(join(modes, "rpc/jsonl.js")).href);
	const cwd = fs.mkdtempSync(join(root, "session-"));
	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, extensionFactories: [install],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, modelRuntime, sessionManager,
		model: faux.getModel(), noTools: "builtin",
	});
	prebind?.(session.sessionId, cwd);
	const errors: string[] = [];
	const lines: string[] = [];
	let write = (line: string) => { lines.push(line); };
	let beforeEncode: ((event: AgentSessionEvent) => void) | undefined;
	const ordinary: AgentSessionEvent[] = [];
	const off = session.subscribe(event => { ordinary.push(event); });
	const toJsonEvent = (event: AgentSessionEvent) => {
		beforeEncode?.(event);
		return encode(event);
	};
	const output = (value: unknown) => write(serializeJsonLine(value));
	const checkShutdownRequested = () => {};
	// Keep the exact Pi dist callback, not a test-only lookup by index.
	const rpc = (event: AgentSessionEvent) => {
		output(toJsonEvent(event));
		if (event.type === "agent_settled") {
			checkShutdownRequested();
		}
	};
	const detach = session.subscribe(encoder === "unknown" ? event => rpc(event) : rpc);
	const duplicate = encoder === "duplicate" ? session.subscribe(rpc) : undefined;
	const notify = (message: string) => write(serializeJsonLine({ type: "extension_ui_request", method: "notify", message }));
	t.after(async () => {
		detach();
		off();
		duplicate?.();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await modelRuntime.dispose();
		assert.deepEqual(errors, []);
	});
	await session.bindExtensions({
		mode: "rpc", uiContext: { notify } as ExtensionUIContext,
		onError: error => errors.push(error.error),
	});
	let calls = 0;
	session.agent.streamFunction = async model => {
		calls++;
		const message = ai.fauxAssistantMessage(body);
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};
	return {
		cwd, session, sessionManager, ai, lines, ordinary, detach, rpc, modes, calls: () => calls,
		transport(sink: typeof write, inspect?: typeof beforeEncode) {
			write = sink;
			beforeEncode = inspect;
		},
		prompt(text = "offline") {
			return session.prompt(text, { source: "rpc", streamingBehavior: "followUp", preflightResult() {} });
		},
	};
}

test("Pi legacy: a done-only stream sends the entire answer before append, through the instance emitter", async t => {
	const { registerWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const f = await fixture(t, registerWorkerTaskBoundaries);
	const source = fs.readFileSync(join(f.modes, "rpc/rpc-mode.js"), "utf8").replace(/\s/g, "");
	const callback = Function.prototype.toString.call(f.rpc).replace(/\s/g, "").replace(/^event=>/, "(event)=>");
	assert.ok(source.includes("unsubscribe=session.subscribe(" + callback + ");"));
	const trace: string[] = [];
	let current: AgentSessionEvent | undefined;
	const restore = wrapMethod<object, [AgentSessionEvent], void>(f.session, "_emit", (next, event) => {
		current = event;
		try { next(event); } finally { current = undefined; }
	});
	t.after(restore);
	const append = f.sessionManager.appendMessage.bind(f.sessionManager);
	t.mock.method(f.sessionManager, "appendMessage", (message: Parameters<typeof append>[0]) => {
		if (message.role === "assistant") trace.push("append");
		return append(message);
	});
	f.transport(line => {
		const { type } = JSON.parse(line);
		if (line.includes(body) || type === "agent_settled") {
			assert.equal(current?.type, type);
			trace.push(type);
		}
	});
	await f.prompt();
	assert.deepEqual(trace, ["message_start", "message_end", "append", "turn_end", "agent_end", "agent_settled"]);
	assert.equal(f.calls(), 1);
});

const format: FormatReport = (report, output) => {
	const common = { summary: "Offline report", elapsedSeconds: report.elapsedSeconds, nextActions: [] };
	if (report.kind === "aborted") return { ...common, eventType: "worker_aborted" };
	if (report.kind === "failed") return { ...common, eventType: "worker_stopped_with_error", workerError: { origin: "worker", text: report.error } };
	return {
		...common, eventType: "worker_finished", hasTextOutput: !!output, outputId: output?.outputId,
		...(report.kind === "length" ? { modelTruncated: true } : {}),
	};
};

/** Simulate the private admission port only. Pair a grant with the exact object
 * Pi starts or enqueues, not with the next input, its timestamp or its body. */
async function negotiated(t: TestContext, configure?: (pi: ExtensionAPI) => void) {
	const { ReportInbox } = await import("../../mpep/christina-mode/storage/report-handoff.ts");
	const { ChristinaOutputStore } = await import("../../mpep/christina-mode/storage/output-store.ts");
	const { ChristinaUnreadEvents } = await import("../../mpep/christina-mode/storage/unread-events.ts");
	const { collectReport, mailboxFile } = await import("../../mpep/christina-mode/storage/report-mailbox.ts");
	const { installWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const owner = { storageKey: "main-00112233", mainSessionId: "main" };
	const binding = { workerId: "w1", sessionId: "", instanceId: "offline-instance" };
	const assigned = new WeakMap<object, ReportAssignment>();
	const source = new AsyncLocalStorage<ReportAssignment>();
	const taken: string[] = [];
	const input: string[] = [];
	const entries = new WeakMap<object, { entryId: string; bytes: number; offset: number }>();
	let archive = "";
	let slot = "";
	let live = true;
	let permitted = true;
	let ready = false;
	const f = await fixture(t, pi => {
		installWorkerTaskBoundaries(pi, () => ({
			slot,
			current: id => live && id.sessionId === binding.sessionId && id.instanceId === binding.instanceId,
			verdict: () => permitted ? "terminal" : "waiting",
			entry: message => entries.get(message),
			take(message) {
				const ticket = assigned.get(message);
				if (ticket) taken.push(ticket.identity.reportId);
				assigned.delete(message);
				return ticket;
			},
			ready() { ready = true; },
		}));
		pi.on("input", event => { input.push(JSON.stringify(event)); });
		configure?.(pi);
	}, (sessionId, cwd) => {
		binding.sessionId = sessionId;
		archive = join(cwd, "cache", "christina", "sessions", owner.storageKey);
		slot = join(archive, "workers", binding.workerId);
		fs.mkdirSync(slot, { recursive: true });
	});
	assert.ok(ready, Function.prototype.toString.call(f.rpc));
	const agent = f.session.agent;
	const restoreStart = wrapMethod<object, [Array<{ role: string }>, ...unknown[]], Promise<void>>(agent, "prompt", (next, messages, ...rest) => {
		const task = source.getStore();
		const user = messages.find(message => message.role === "user");
		if (task && user) assigned.set(user, task);
		return next(messages, ...rest);
	});
	const restoreFollow = wrapMethod<object, [object], void>(agent, "followUp", (next, message) => {
		const task = source.getStore();
		if (task) assigned.set(message, task);
		return next(message);
	});
	t.after(() => { restoreStart(); restoreFollow(); });
	let lease = 0;
	function reopen() {
		const generation = ++lease;
		const roster = {
			archiveDirectory: archive, ids: () => ["w1"], nameOf: () => "Synthetic",
			assertOpen() { assert.equal(lease, generation); },
		} as unknown as ChristinaRosterStore;
		return {
			inbox: new ReportInbox(roster, owner), outputs: new ChristinaOutputStore(archive),
			unread: ChristinaUnreadEvents.open(roster),
		};
	}
	const current = reopen();
	function reserve(transcript?: string) {
		const grant = current.inbox.register(binding, transcript);
		const identity = { ...grant.identity };
		const file = mailboxFile(slot, identity);
		const send = (text = "identical") => source.run({ grant, identity }, () => f.prompt(text));
		return { grant, identity, file, send, terminal: () => collectReport(slot, grant)?.terminal };
	}
	return {
		...f, ...current, reopen, reserve, input, taken, slot, entries,
		closeMain() { ++lease; },
		revoke() { live = false; },
		hold(value: boolean) { permitted = !value; },
	};
}

for (const streaming of [false, true]) {
	test(`${streaming ? "streamed" : "done-only"}: commit precedes serialization; sever the final frame mid-write and reopen`, async t => {
		const updates: string[] = [];
		const f = await negotiated(t, pi => {
			pi.on("message_update", event => { updates.push(JSON.stringify(event.assistantMessageEvent)); });
		});
		const task = f.reserve();
		const { reportId } = task.identity;
		let requests = 0;
		const contexts: string[] = [];
		f.session.agent.streamFunction = async (model, context) => {
			requests++;
			contexts.push(JSON.stringify(context.messages));
			const message = f.ai.fauxAssistantMessage(body);
			Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
			const stream = f.ai.createAssistantMessageEventStream();
			if (streaming) {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "text_delta", contentIndex: 0, delta: body, partial: message });
				stream.push({ type: "text_end", contentIndex: 0, content: body, partial: message });
			}
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
			return stream;
		};
		const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
		const client = new ChristinaRpcClient(f.cwd, []);
		Object.assign(client, { alive: true, proc: { exitCode: null, signalCode: null } });
		const received: string[] = [];
		client.onEvent(event => received.push(event.type));
		let broken = false;
		let transmitted = "";
		const protectedFrames: string[] = [];
		const pulses: string[] = [];
		f.transport(line => {
			if (broken) return;
			const frame = JSON.parse(line);
			if (frame.type === "agent_settled") {
				assert.deepEqual(frame.report, { reportId, state: "published" });
				const fragment = line.slice(0, Math.floor(line.length / 2));
				transmitted += fragment;
				client["handleData"](fragment);
				client["handleClose"](null);
				broken = true;
				return;
			}
			if (frame.type === "message_update") {
				assert.equal(frame.assistantMessageEvent.type, "report_progress");
				assert.equal("delta" in frame.assistantMessageEvent, false);
				assert.equal(fs.statSync(task.file).size, 0);
				pulses.push(frame.assistantMessageEvent.phase);
			}
			if (line.includes(body)) protectedFrames.push(frame.type);
			transmitted += line;
			client["handleData"](line);
		}, event => {
			// Inspect the actual receipt before either Pi encoder runs, including
			// the first full message, not just the eventual pickup signal.
			if (JSON.stringify(event).includes(body)) {
				assert.deepEqual(f.inbox.candidate(task.identity), { stopReason: "stop", text: body });
				assert.equal(f.inbox.receive(task.identity, format), undefined);
			}
			if (event.type === "agent_settled") {
				const result = task.terminal();
				assert.ok(result?.kind === "finished" && result.boundary === "settled" && result.text === body);
			}
		});
		await task.send();
		assert.ok(broken);
		assert.equal(client.hasExited(), false);
		assert.ok(received.includes("agent_end") && !received.includes("agent_settled"));
		assert.deepEqual(protectedFrames, ["message_end", "turn_end", "agent_end"]);
		assert.deepEqual(pulses, streaming ? ["text_delta", "text_end"] : []);
		assert.equal(updates.length, pulses.length);
		assert.ok(updates.every(update => update.includes(body)));
		assert.ok(!transmitted.endsWith("\n"));
		const raw = f.ordinary.filter(event => JSON.stringify(event).includes(body));
		assert.equal(raw[0]?.type, "message_start");
		assert.equal(raw.filter(event => event.type === "message_update").length, streaming ? 2 : 0);
		assert.ok(f.ordinary.every(event => !("report" in event)));
		const history = JSON.stringify(f.sessionManager.getEntries());
		assert.ok(history.includes(body));
		for (const text of [transmitted, history, ...contexts, ...f.input]) assert.ok(!text.includes(task.grant.key));
		for (const text of [history, ...contexts, ...f.input]) assert.ok(!text.includes(reportId));
		const cold = f.reopen();
		const [id] = cold.inbox.registeredIds();
		const identity = cold.inbox.identity(id)!;
		const event = cold.inbox.receive(identity, format)!;
		assert.equal(cold.outputs.getOutput("w1", JSON.parse(event.message).outputId)?.text, body);
		assert.deepEqual(cold.inbox.receive(identity, format), event);
		assert.deepEqual(cold.unread.list("w1"), [event]);
		assert.equal(requests, 1);
	});
}

function settled(lines: string[]) {
	return lines.map(line => JSON.parse(line)).filter(event => event.type === "agent_settled").map(event => event.report);
}

for (const mode of ["unknown", "duplicate"] as const) {
	test(`${mode} encoder: no advertisement or session changes`, async t => {
		const { installWorkerTaskBoundaries } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
		let requested = false;
		const f = await fixture(t, pi => {
			installWorkerTaskBoundaries(pi, () => {
				requested = true;
				return undefined;
			});
		}, undefined, mode);
		assert.equal(requested, false);
		await f.prompt();
		assert.ok(f.lines.some(line => JSON.parse(line).type === "message_start" && line.includes(body)));
		assert.ok(settled(f.lines).every(value => value === undefined));
	});
}

for (const streaming of [false, true]) {
	test(`${streaming ? "streamed" : "short"}: lose the worker halfway through the first full frame, before settlement`, async t => {
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const f = await negotiated(t, pi => {
			pi.on("turn_end", async () => {
				reached.resolve();
				await resume.promise;
			});
		});
		const task = f.reserve();
		const text = streaming ? body : "短✅";
		let calls = 0;
		f.session.agent.streamFunction = async model => {
			calls++;
			const message = f.ai.fauxAssistantMessage(text);
			Object.assign(message, { api: model.api, provider: model.provider, model: model.id });
			const stream = f.ai.createAssistantMessageEventStream();
			if (streaming) {
				stream.push({ type: "start", partial: message });
				for (const delta of [text.slice(0, 5), text.slice(5)]) {
					stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
				}
				stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
			}
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
			return stream;
		};
		const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
		const client = new ChristinaRpcClient(f.cwd, []);
		Object.assign(client, { alive: true, proc: { exitCode: null, signalCode: null } });
		const received: string[] = [];
		client.onEvent(event => { received.push(JSON.stringify(event)); });
		let cut = false;
		f.transport(line => {
			if (cut) return;
			const start = line.indexOf(text);
			if (start < 0) return client["handleData"](line);
			assert.equal(JSON.parse(line).type, "message_end");
			assert.equal(f.inbox.candidate(task.identity)?.text, text);
			client["handleData"](line.slice(0, start + Math.floor(text.length / 2)));
			client["handleClose"](null);
			cut = true;
		});
		const run = task.send();
		await Promise.race([reached.promise, run]);
		try {
			assert.ok(cut);
			assert.equal(client.hasExited(), false);
			assert.ok(received.every(frame => !frame.includes(text)));
			assert.ok(!f.ordinary.some(event => event.type === "agent_settled"));
			// Retire the producer while Pi is suspended between append and
			// turn_end. This is a synthetic crash cut, not an OS process exit.
			f.detach();
			await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			resume.resolve();
			await run;
		}
		const cold = f.reopen();
		const [key] = cold.inbox.registeredIds();
		const identity = cold.inbox.identity(key)!;
		assert.deepEqual(identity, task.identity);
		assert.deepEqual(cold.inbox.candidate(identity), { stopReason: "stop", text });
		assert.equal(cold.inbox.receive(identity, format), undefined);
		assert.equal(cold.outputs.getLatestOutput("w1"), undefined);
		assert.deepEqual(cold.unread.list("w1"), []);
		assert.equal(calls, 1);
	});
}

test("a proven append uses the real Pi entry ID before the first full send, without a second body", async t => {
	const f = await negotiated(t);
	const transcript = join(f.slot, f.session.sessionId + ".jsonl");
	fs.writeFileSync(transcript, JSON.stringify({ type: "session", version: 3, id: f.session.sessionId }) + "\n");
	const task = f.reserve(transcript);
	// Mirror the in-memory manager's exact append into the synthetic pinned
	// file before the inner append returns. Never open a real transcript.
	type Entry = NonNullable<ReturnType<typeof f.sessionManager.getEntry>>;
	const restore = wrapMethod<object, [Entry], void>(f.sessionManager, "_appendEntry", (next, entry) => {
		next(entry);
		const offset = fs.statSync(transcript).size;
		const line = JSON.stringify(entry) + "\n";
		fs.appendFileSync(transcript, line);
		if (entry.type === "message") f.entries.set(entry.message, { entryId: entry.id, offset, bytes: Buffer.byteLength(line) });
	});
	t.after(restore);
	let observed = false;
	f.transport(line => {
		f.lines.push(line);
		if (JSON.parse(line).type !== "message_end" || !line.includes(body)) return;
		observed = true;
		assert.equal(f.inbox.candidate(task.identity)?.text, body);
		assert.ok(fs.statSync(task.file).size < 1024);
		assert.ok(!fs.readFileSync(task.file, "utf8").includes("FINAL-"));
	});
	await task.send();
	assert.ok(observed);
	assert.deepEqual(settled(f.lines), [{ reportId: task.identity.reportId, state: "published" }]);
	const notice = JSON.parse(f.inbox.receive(task.identity, format)!.message);
	assert.equal(f.outputs.getOutput("w1", notice.outputId)?.text, body);
});

test("the original main lease ends before the final turn; no notification reaches a receiver", async t => {
	const f = await negotiated(t);
	const task = f.reserve();
	const answer = f.session.agent.streamFunction!;
	let disconnected = false;
	f.session.agent.streamFunction = async (...args) => {
		assert.equal(fs.statSync(task.file).size, 0);
		f.closeMain();
		f.detach();
		disconnected = true;
		return answer(...args);
	};
	f.transport(line => { if (!disconnected) f.lines.push(line); });
	await task.send();
	assert.deepEqual(settled(f.lines), []);
	const cold = f.reopen();
	const [id] = cold.inbox.registeredIds();
	const identity = cold.inbox.identity(id)!;
	assert.deepEqual(identity, task.identity);
	const event = cold.inbox.receive(identity, format)!;
	assert.equal(cold.outputs.getOutput("w1", JSON.parse(event.message).outputId)?.text, body);
	assert.deepEqual(cold.unread.list("w1"), [event]);
	assert.equal(f.calls(), 1);
});

test("Pi retries a 429 under the same grant, retaining diagnostics but retiring the failed attempt", async t => {
	const f = await negotiated(t);
	const task = f.reserve();
	f.session.setAutoRetryEnabled(true);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let attempts = 0;
	const answer = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = async (model, context, options) => {
		if (++attempts > 1) {
			assert.equal(f.inbox.candidate(task.identity), undefined);
			assert.equal(f.inbox.receive(task.identity, format), undefined);
			return answer(model, context, options);
		}
		const message = f.ai.fauxAssistantMessage("discarded-attempt");
		Object.assign(message, {
			api: model.api, provider: model.provider, model: model.id,
			stopReason: "error", errorMessage: "429 rate limit exceeded: discarded-attempt",
		});
		const stream = f.ai.createAssistantMessageEventStream();
		stream.push({ type: "error", reason: "error", error: message });
		stream.end();
		return stream;
	};
	let retries = 0;
	const { activity, observe } = await diagnostics(t);
	f.transport(line => {
		f.lines.push(line);
		observe(line);
		const event = JSON.parse(line);
		if (event.type === "auto_retry_start") {
			assert.equal(event.errorMessage, "429 rate limit exceeded: discarded-attempt");
			assert.equal(activity.retryReason, event.errorMessage);
			assert.equal(activity.retryAttempt, 1);
			assert.equal(f.inbox.candidate(task.identity)?.stopReason, "error");
			assert.equal(f.inbox.receive(task.identity, format), undefined);
			retries++;
			// Pi installs the timer immediately after emitting this event.
			queueMicrotask(() => t.mock.timers.tick(event.delayMs));
		}
	});
	await task.send();
	assert.equal(retries, 1);
	assert.equal(attempts, 2);
	assert.deepEqual(f.taken, [task.identity.reportId]);
	assert.deepEqual(settled(f.lines), [{ reportId: task.identity.reportId, state: "published" }]);
	assert.ok(!fs.readFileSync(task.file, "utf8").includes("discarded-attempt"));
	const notice = JSON.parse(f.inbox.receive(task.identity, format)!.message);
	assert.equal(f.outputs.getOutput("w1", notice.outputId)?.text, body);
});

test("a real queued follow-up commits its predecessor before the boundary UI frame, not at ACK or steer", async t => {
	let first = true;
	const f = await negotiated(t, pi => {
		pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant" || !first) return;
			first = false;
			return { message: { ...message, content: [{ type: "text", text: "superseded-before-steer" }] } };
		});
	});
	const { decodeWorkerTaskBoundary } = await import("../../mpep/christina-mode/worker/task-queue/boundaries.ts");
	const a = f.reserve();
	const b = f.reserve();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const original = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = async (...args) => {
		if (++calls === 1) { entered.resolve(); await release.promise; }
		if (calls === 2) {
			assert.equal(f.inbox.candidate(a.identity), undefined);
			assert.ok(!fs.readFileSync(a.file, "utf8").includes("superseded-before-steer"));
		}
		return original(...args);
	};
	const boundaries: string[] = [];
	f.transport(line => {
		f.lines.push(line);
		const event = JSON.parse(line);
		if (line.includes("superseded-before-steer")) {
			assert.equal(f.inbox.candidate(a.identity)?.text, "superseded-before-steer");
			assert.equal(f.inbox.receive(a.identity, format), undefined);
		}
		if (event.method !== "notify") return;
		const boundary = decodeWorkerTaskBoundary(event.message);
		if (!boundary) return;
		boundaries.push(boundary.kind);
		if (boundary.kind === "followUp") {
			assert.deepEqual(boundary.report, { reportId: a.identity.reportId, state: "published" });
			const result = a.terminal();
			assert.ok(result?.kind === "finished" && result.boundary === "followUp" && result.text === body);
			assert.equal(fs.statSync(b.file).size, 0);
		}
	});
	const run = a.send();
	await entered.promise;
	try {
		await b.send();
		await f.session.prompt("identical", { source: "rpc", streamingBehavior: "steer", preflightResult() {} });
		assert.deepEqual(f.taken, [a.identity.reportId]);
		assert.equal(fs.statSync(a.file).size + fs.statSync(b.file).size, 0);
	} finally { release.resolve(); }
	await run;
	assert.equal(calls, 3);
	assert.equal(f.lines.filter(line => line.includes("superseded-before-steer")).length, 2);
	assert.deepEqual(boundaries, ["start", "followUp"]);
	assert.deepEqual(f.taken, [a.identity.reportId, b.identity.reportId]);
	assert.deepEqual(settled(f.lines), [{ reportId: b.identity.reportId, state: "published" }]);
	assert.ok(f.lines.every(line => !line.includes(a.grant.key) && !line.includes(b.grant.key)));
	const cold = f.reopen();
	const earlier = cold.inbox.receive(a.identity, format)!;
	const later = cold.inbox.receive(b.identity, format)!;
	assert.notEqual(earlier.id, later.id);
	assert.notEqual(JSON.parse(earlier.message).outputId, JSON.parse(later.message).outputId);
	for (const notice of [earlier, later]) {
		assert.equal(cold.outputs.getOutput("w1", JSON.parse(notice.message).outputId)?.text, body);
	}
});

/** Use the existing product activity reader for observation only. New-mode
 * completion must come from the sealed report, not its legacy settlement hook. */
async function diagnostics(t: TestContext) {
	const { WorkerActivity } = await import("../../mpep/christina-mode/worker/control/activity.ts");
	const { ChristinaRpcClient } = await import("../../mpep/christina-mode/rpc-client.ts");
	const client = new ChristinaRpcClient(root, []);
	const meta = { sessionId: "offline", cwd: root, createdAt: 0, updatedAt: 0, lastError: undefined as string | undefined };
	const activity = new WorkerActivity({
		currentClient: () => client, generation: () => 1, backgroundAllowed: () => false,
		meta: () => meta, persistMeta() {}, refreshIdentity: () => false,
		cancelPendingApprovals() {}, clearSeenApprovals() {}, approvalSize: () => 0, approvalRevision: () => 0,
		deferSettlement() {}, deferCompaction() {}, onPromptError: () => undefined,
		promptDispatch: () => undefined, stallTimeoutSeconds: () => 0,
		workerId: () => "w1", statusCall: () => "status", restartCall: () => "restart",
		recordRunCompletion() { assert.fail("Activity is not a receipt"); },
		hooks: { onStateChange() {}, onWakeup() {} },
	});
	t.after(() => activity.clearTimers());
	function observe(line: string) {
		const event = JSON.parse(line);
		if (event.type !== "agent_settled") activity.handleRpcEvent(client, event);
	}
	return { activity, client, meta, observe };
}

for (const reason of ["error", "length", "aborted"] as const) {
	test(`${reason}: publish only the adjudicated verdict and never a successful fallback`, async t => {
		const f = await negotiated(t);
		const task = f.reserve();
		f.session.agent.streamFunction = async model => {
			const message = f.ai.fauxAssistantMessage(body);
			Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: reason });
			message.usage = { ...message.usage, totalTokens: 37 };
			const stream = f.ai.createAssistantMessageEventStream();
			if (reason === "length") stream.push({ type: "done", reason, message });
			else {
				message.errorMessage = "private-terminal-diagnostic";
				stream.push({ type: "error", reason, error: message });
			}
			stream.end();
			return stream;
		};
		await task.send();
		assert.deepEqual(settled(f.lines), [{ reportId: task.identity.reportId, state: "published" }]);
		const aggregate = f.lines.map(line => JSON.parse(line)).find(event => event.type === "agent_end");
		const last = aggregate.messages.at(-1);
		assert.equal(last.stopReason, reason);
		if (reason !== "length") assert.equal(last.errorMessage, "private-terminal-diagnostic");
		const notice = JSON.parse(f.inbox.receive(task.identity, format)!.message);
		const { activity, client, meta, observe } = await diagnostics(t);
		for (const line of f.lines) {
			if (JSON.parse(line).type === "agent_end") {
				assert.equal(activity.turns, 1);
				assert.equal(activity.contextTokens, 37);
				activity.contextTokens = null; // Exercise the independent aggregate fallback.
			}
			observe(line);
		}
		assert.equal(activity.contextTokens, 37);
		if (reason === "error") {
			assert.equal(activity.lastMessages?.[0].errorMessage, "private-terminal-diagnostic");
			meta.lastError = notice.workerError.text;
			activity.setStatus("error");
			activity.invalidateBranch(client, true);
			assert.equal(meta.lastError, undefined);
			assert.equal(activity.status, "idle");
		}
		if (reason === "length") {
			assert.equal(notice.modelTruncated, true);
			assert.equal(f.outputs.getOutput("w1", notice.outputId)?.text, body);
		} else {
			assert.equal(notice.eventType, reason === "error" ? "worker_stopped_with_error" : "worker_aborted");
			assert.equal(f.outputs.getLatestOutput("w1"), undefined);
		}
	});
}

test("a waiting verdict cannot publish waiting text; only an explicitly matched continuation retains the grant", async t => {
	let paused = true;
	const f = await negotiated(t, pi => {
		pi.on("message_end", ({ message }) => {
			if (paused && message.role === "assistant") {
				return { message: { ...message, content: [{ type: "text", text: "awaiting a reply" }] } };
			}
		});
	});
	const task = f.reserve();
	f.hold(true);
	await task.send();
	assert.equal(f.inbox.candidate(task.identity)?.text, "awaiting a reply");
	paused = false;
	assert.equal(f.inbox.receive(task.identity, format), undefined);
	f.hold(false);
	await task.send("answer");
	assert.deepEqual(settled(f.lines).map(report => report.state), ["waiting", "published"]);
	assert.deepEqual(f.taken, [task.identity.reportId, task.identity.reportId]);
	assert.ok(!fs.readFileSync(task.file, "utf8").includes("awaiting a reply"));
	const notice = JSON.parse(f.inbox.receive(task.identity, format)!.message);
	assert.equal(f.outputs.getOutput("w1", notice.outputId)?.text, body);
});

test("a new unassigned user cannot complete the parked task even with identical input and output", async t => {
	const f = await negotiated(t);
	const task = f.reserve();
	f.hold(true);
	await task.send();
	f.hold(false);
	f.lines.length = 0;
	await f.prompt("identical");
	assert.deepEqual(settled(f.lines).map(report => report.state), ["unconfirmed"]);
	assert.equal(f.inbox.receive(task.identity, format), undefined);
	assert.ok(f.lines.every(line => !line.includes("FINAL-")));
});

test("a tool continuation is never published, even when the assistant narrated the whole tool turn", async t => {
	const f = await negotiated(t);
	const task = f.reserve();
	let calls = 0;
	const answer = f.session.agent.streamFunction!;
	f.session.agent.streamFunction = async (model, context, options) => {
		if (++calls > 1) {
			assert.equal(fs.statSync(task.file).size, 0);
			return answer(model, context, options);
		}
		const message = f.ai.fauxAssistantMessage("NOT-A-REPORT");
		message.content.push(f.ai.fauxToolCall("missing_offline_tool", {}, { id: "test-call" }));
		Object.assign(message, { api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse" });
		const stream = f.ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "toolUse", message });
		stream.end();
		return stream;
	};
	await task.send();
	assert.equal(calls, 2);
	const { activity, observe } = await diagnostics(t);
	const tools: string[] = [];
	for (const line of f.lines) {
		observe(line);
		const event = JSON.parse(line);
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			tools.push(event.type);
			assert.equal(event.toolCallId, "test-call");
			assert.equal(activity.activeTools.has("test-call"), event.type === "tool_execution_start");
		}
	}
	assert.deepEqual(tools, ["tool_execution_start", "tool_execution_end"]);
	assert.equal(activity.turns, 2);
	assert.deepEqual(settled(f.lines), [{ reportId: task.identity.reportId, state: "published" }]);
	const notice = JSON.parse(f.inbox.receive(task.identity, format)!.message);
	assert.equal(f.outputs.getOutput("w1", notice.outputId)?.text, body);
});

test("a failed confirmation preserves the candidate but cannot announce pickup or retry", async t => {
	const f = await negotiated(t);
	const task = f.reserve();
	let restore: (() => void) | undefined;
	f.transport(line => {
		f.lines.push(line);
		if (JSON.parse(line).type !== "agent_end") return;
		assert.equal(f.inbox.candidate(task.identity)?.text, body);
		const fault = t.mock.method(fs, "writeSync", () => { throw new Error(task.grant.key); });
		restore = () => fault.mock.restore();
		syncBuiltinESMExports();
	});
	try { await task.send(); }
	finally { restore?.(); syncBuiltinESMExports(); }
	assert.ok(restore);
	assert.deepEqual(settled(f.lines), [{ reportId: task.identity.reportId, state: "unconfirmed" }]);
	assert.ok(f.lines.every(line => !line.includes(task.grant.key)));
	const cold = f.reopen();
	assert.equal(cold.inbox.candidate(task.identity)?.text, body);
	assert.equal(cold.inbox.receive(task.identity, format), undefined);
	assert.deepEqual(cold.unread.list("w1"), []);
	assert.equal(f.calls(), 1);
});

for (const fault of ["binding", "sync", "rebind"] as const) {
	test(`${fault} failure never falls back to plaintext, reports success or reissues the request`, async t => {
		const f = await negotiated(t);
		const task = f.reserve();
		if (fault === "binding") f.revoke();
		const original = f.session.agent.streamFunction!;
		if (fault === "rebind") {
			f.session.agent.streamFunction = async (...args) => {
				await f.session.bindExtensions({ mode: "rpc", uiContext: { notify(_message: string) {} } as ExtensionUIContext });
				return original(...args);
			};
		}
		const mockSync = fault === "sync" ? t.mock.method(fs, "fsyncSync", () => { throw new Error(task.grant.key); }) : undefined;
		syncBuiltinESMExports();
		try { await task.send(); }
		finally { mockSync?.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(f.calls(), 1);
		assert.deepEqual(settled(f.lines).map(report => report.state), ["unconfirmed"]);
		assert.ok(f.lines.every(line => !line.includes(task.grant.key) && !line.includes("FINAL-")));
		assert.ok(fs.existsSync(task.file));
		if (fault !== "sync") assert.equal(fs.statSync(task.file).size, 0);
		assert.equal(f.inbox.receive(task.identity, format), undefined);
		assert.deepEqual(f.unread.list("w1"), []);
	});
}
