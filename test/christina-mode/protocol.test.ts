import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getBuiltInPrompts, loadChristinaConfig } from "../../mpep/christina-mode/config.ts";
import christinaModeExtension from "../../mpep/christina-mode/index.ts";
import {
	attachWorkerId,
	buildRosterReadyEvent,
	CHRISTINA_PROTOCOL_SOURCE,
	CHRISTINA_PROTOCOL_VERSION,
	CHRISTINA_TOOL_NAME_LIST,
	ChristinaToolError,
	classifyToolErrorCode,
	formatToolErrorJson,
	formatToolSuccessJson,
	formatWakeupBatchJson,
	isChristinaNoticeEvent,
	isChristinaToolEnvelopeText,
	isChristinaWorkerEventPayload,
	isChristinaWorkerNoticeEvent,
	serializeChristinaJson,
	type ChristinaToolErrorEnvelope,
	type ChristinaWakeupBatchEnvelope,
	type ChristinaWorkerEventPayload,
} from "../../mpep/christina-mode/protocol.ts";
import { formatUnreadPage } from "../../mpep/christina-mode/tool-pages/unread.ts";

test("serializeChristinaJson escapes terminal/bidi/line-separator controls while staying strictly valid JSON", () => {
	const raw = "ok\x1b[31mred\x01\u009b\u202efake\u2028\u2029中文🧪";
	const serialized = serializeChristinaJson({ text: raw });
	assert.doesNotMatch(serialized, /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u);
	assert.deepEqual(JSON.parse(serialized), { text: raw });
});

test("wakeup batch formatting wraps worker and roster_ready events into a single christina-mode/v1 JSON document", () => {
	const workerPayload: ChristinaWorkerEventPayload = {
		eventType: "worker_finished",
		elapsedSeconds: 3,
		hasTextOutput: true,
		summary: "Worker finished in 3s.",
		outputId: "report-one",
		totalLength: 9,
		nextActions: [{ tool: "christina_status", args: { workerId: "w1", view: "output", outputId: "report-one" } }],
	};
	const spoofedPayload = { ...workerPayload, workerId: "w99", name: "Spoofed" };
	const workerEvent = attachWorkerId("w1", spoofedPayload, "Mei");
	assert.equal(Object.hasOwn(attachWorkerId("w1", spoofedPayload), "name"), false);
	const readyEvent = buildRosterReadyEvent(["w1", "w2"], [{ workerId: "w3", error: "boom" }], [
		{ workerId: "w1", name: "Mei" }, { workerId: "w2", name: undefined },
	]);

	assert.equal(isChristinaWorkerEventPayload(workerPayload), true);
	assert.equal(isChristinaWorkerNoticeEvent(workerEvent), true);
	assert.equal(isChristinaNoticeEvent(readyEvent), true);
	assert.equal(isChristinaNoticeEvent("[Christina w1] legacy string"), false);
	assert.equal(isChristinaWorkerNoticeEvent({ eventType: "worker_finished", summary: "missing workerId" }), false);

	const raw = formatWakeupBatchJson([readyEvent, workerEvent], "2026-01-01T00:00:00.000Z");
	assert.doesNotMatch(raw, /\x1b/);
	const parsed = JSON.parse(raw) as ChristinaWakeupBatchEnvelope;
	assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
	assert.equal(parsed.source, CHRISTINA_PROTOCOL_SOURCE);
	assert.equal(parsed.kind, "wakeup_batch");
	assert.equal(parsed.origin, "plugin");
	assert.equal(parsed.issuedAt, "2026-01-01T00:00:00.000Z");
	assert.equal(parsed.events.length, 2);
	assert.equal(parsed.events[0]?.eventType, "roster_ready");
	assert.deepEqual(readyEvent.liveWorkers, ["w1", "w2"]);
	assert.deepEqual(readyEvent.liveWorkerDetails, [{ workerId: "w1", name: "Mei" }, { workerId: "w2" }]);
	assert.equal(parsed.events[1]?.eventType, "worker_finished");
	if (parsed.events[1]?.eventType === "worker_finished") {
		assert.equal(parsed.events[1].workerId, "w1");
		assert.equal(parsed.events[1].name, "Mei");
		assert.deepEqual(parsed.events[1].nextActions, workerPayload.nextActions);
		assert.equal(parsed.events[1].outputId, "report-one");
		assert.equal(parsed.events[1].totalLength, 9);
		assert.equal(Object.hasOwn(parsed.events[1], "untrustedPreview"), false);
	}
});

test("an empty roster is ready without suggesting a worker ID", () => {
	const ready = buildRosterReadyEvent([]);
	assert.ok(isChristinaNoticeEvent(ready));
	assert.deepEqual(ready.liveWorkers, []);
	assert.equal(ready.failedWorkers, undefined);
	assert.equal(Object.hasOwn(ready, "liveWorkerDetails"), false);
	assert.deepEqual(ready.nextActions, [{ tool: "christina_worker", args: { action: "list" } }]);
});

test("tool success/error envelope builders and error code classification stay consistent", () => {
	const okText = formatToolSuccessJson({
		tool: "christina_worker",
		action: "list",
		origin: "plugin",
		data: { aliveCount: 1, limit: 3 },
	});
	assert.equal(isChristinaToolEnvelopeText(okText), true);
	const errText = formatToolErrorJson({
		tool: "christina_send",
		workerId: "w2",
		name: "Mei",
		code: "invalid_arguments",
		message: "Bad input.",
	});
	assert.equal(isChristinaToolEnvelopeText(errText), true);
	assert.equal(JSON.parse(errText).name, "Mei");
	assert.equal(Object.hasOwn(JSON.parse(okText), "name"), false);
	assert.equal(isChristinaToolEnvelopeText("plain error text"), false);
	assert.equal(isChristinaToolEnvelopeText('{"protocol":"other","kind":"tool_error"}'), false);

	assert.equal(classifyToolErrorCode(new ChristinaToolError("inactive", "inactive")), "inactive");
	assert.equal(classifyToolErrorCode(new ChristinaToolError("reserved_command", "reserved")), "reserved_command");
	const abortErr = new Error("Aborted");
	abortErr.name = "AbortError";
	assert.equal(classifyToolErrorCode(abortErr), "aborted");
	assert.equal(classifyToolErrorCode(new Error("Unknown worker.")), "unknown_worker");
	assert.equal(classifyToolErrorCode(new Error("Something failed")), "tool_execution_error");
});

test("Pi 1.11 rejects invalid arguments before execution and tool_result, without a plugin JSON envelope", async () => {
	const call = { type: "toolCall" as const, id: "fixture", name: "christina_send", arguments: {} };
	const stages: string[] = [];
	const outcome = await runToolCall(call, {
		context: { messages: [] },
		assistantMessage: {
			role: "assistant", content: [call], api: "openai-completions", provider: "test", model: "offline",
			stopReason: "toolUse", timestamp: 0,
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
		tools: [{
			name: call.name, label: "fixture", description: "fixture",
			parameters: Type.Object({ workerId: Type.String() }),
			async execute() {
				stages.push("execute");
				return { content: [], details: {} };
			},
		}],
		beforeToolCall: async () => { stages.push("before"); return undefined; },
		afterToolCall: async () => { stages.push("after"); return undefined; },
	});
	assert.deepEqual(stages, []);
	assert.equal(outcome.isError, true);
	const error = outcome.result.content[0];
	assert.ok(error?.type === "text");
	assert.match(error.text, /^Validation failed for tool "christina_send"/);
	assert.equal(isChristinaToolEnvelopeText(error.text), false);
});

test("tool_result wraps delivered execution errors without guessing their origin or double-wrapping", (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "christina-protocol-agent-"));
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalWorker = process.env.MPEP_CHRISTINA_WORKER;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.MPEP_CHRISTINA_WORKER;
	t.after(() => {
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalWorker === undefined) delete process.env.MPEP_CHRISTINA_WORKER;
		else process.env.MPEP_CHRISTINA_WORKER = originalWorker;
		rmSync(agentDir, { recursive: true, force: true });
	});
	const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
	const pi = {
		on(name: string, fn: (event: unknown, ctx?: unknown) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		sendMessage() {},
		appendEntry() {},
		getActiveTools: () => [],
		setActiveTools() {},
		getAllTools: () => [],
	} as unknown as ExtensionAPI;

	christinaModeExtension(pi);
	const toolResultHandlers = handlers.get("tool_result") ?? [];
	assert.ok(toolResultHandlers.length >= 1, "expected christina-mode to register a tool_result hook");
	const runHook = (event: Record<string, unknown>) => {
		for (const handler of toolResultHandlers) {
			const res = handler(event);
			if (res !== undefined) return res as { content: Array<{ type: string; text: string }>; isError: boolean };
		}
		return undefined;
	};

	for (const toolName of CHRISTINA_TOOL_NAME_LIST) {
		const wrapped = runHook({
			toolName,
			isError: true,
			input: { workerId: " w7 " },
			content: [{ type: "text", text: `Validation failed for tool "${toolName}": missing required field` }],
		});
		assert.ok(wrapped, `expected delivered error to be wrapped for ${toolName}`);
		assert.equal(wrapped.isError, true);
		assert.equal(wrapped.content.length, 1);
		const parsed = JSON.parse(wrapped.content[0]!.text) as ChristinaToolErrorEnvelope;
		assert.equal(parsed.protocol, CHRISTINA_PROTOCOL_VERSION);
		assert.equal(parsed.source, CHRISTINA_PROTOCOL_SOURCE);
		assert.equal(parsed.kind, "tool_error");
		assert.equal(parsed.ok, false);
		assert.equal(parsed.tool, toolName);
		assert.equal(parsed.workerId, "w7");
		assert.equal(parsed.error.code, "tool_execution_error");
		assert.match(parsed.error.message, /Validation failed/);
	}

	// Already-wrapped christina tool errors must NOT be double-wrapped.
	const existing = formatToolErrorJson({
		tool: "christina_control",
		workerId: "w1",
		code: "aborted",
		message: "Aborted.",
	});
	assert.equal(
		runHook({
			toolName: "christina_control",
			isError: true,
			input: { workerId: "w1" },
			content: [{ type: "text", text: existing }],
		}),
		undefined,
	);

	// Non-christina tools and non-error christina results are untouched.
	assert.equal(
		runHook({
			toolName: "bash",
			isError: true,
			input: { command: "false" },
			content: [{ type: "text", text: "Command exited with code 1" }],
		}),
		undefined,
	);
	assert.equal(
		runHook({
			toolName: "christina_status",
			isError: false,
			input: { workerId: "w1" },
			content: [{ type: "text", text: '{"ok":true}' }],
		}),
		undefined,
	);
});

test("unread pages translate events archived with the pre-origin field naming", () => {
	const legacy = {
		eventType: "worker_stopped_with_error",
		elapsedSeconds: 7,
		summary: "Worker stopped with error after 7s.",
		untrustedError: { trust: "untrusted_worker_data", text: "synthetic rejection" },
		nextActions: [],
		workerId: "w1",
		name: "Mei",
	};
	// An archived event is stored as JSON text and rendered back as one structured row.
	const render = (event: Record<string, unknown>) => {
		const message = JSON.stringify(event);
		return formatUnreadPage("w1", {
			events: [{ id: "e1", workerId: "w1", createdAt: 1, message, offset: 0, totalLength: message.length, truncated: false }],
			hasMore: false,
		}, 10).text;
	};

	const text = render(legacy);
	assert.doesNotMatch(text, /untrusted|trust/);
	const event = (JSON.parse(text) as { data: { events: Array<{ event: unknown }> } }).data.events[0]!.event;
	assert.deepEqual(event, {
		eventType: "worker_stopped_with_error",
		elapsedSeconds: 7,
		summary: "Worker stopped with error after 7s.",
		workerError: { origin: "worker", text: "synthetic rejection" },
		nextActions: [],
		workerId: "w1",
		name: "Mei",
	});
	// A renamed field keeps its original position.
	assert.deepEqual(Object.keys(event as object), ["eventType", "elapsedSeconds", "summary", "workerError", "nextActions", "workerId", "name"]);

	// Events already in the current shape pass through untouched.
	const current: Record<string, unknown> = { ...legacy, workerError: { origin: "worker", text: "synthetic rejection" } };
	delete current.untrustedError;
	assert.match(render(current), /"workerError":\{"origin":"worker","text":"synthetic rejection"\}/);
});

test("built-in ZH and EN system prompts document the christina-mode/v1 JSON protocol and origin labeling", (t) => {
	const root = mkdtempSync(join(tmpdir(), "christina-protocol-config-"));
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	const prevLang = process.env.PI_LANG;
	t.after(() => {
		if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgent;
		if (prevLang === undefined) delete process.env.PI_LANG;
		else process.env.PI_LANG = prevLang;
		rmSync(root, { recursive: true, force: true });
	});

	for (const lang of ["zh", "en"] as const) {
		process.env.PI_CODING_AGENT_DIR = join(root, lang);
		process.env.PI_LANG = lang;
		const cfg = loadChristinaConfig();
		assert.match(cfg.christinaPrompt, /christina-mode\/v1/);
		assert.match(cfg.christinaPrompt, /wakeup_batch/);
		assert.match(cfg.christinaPrompt, /tool_result/);
		assert.match(cfg.christinaPrompt, /tool_error/);
	}

	// The active locale is cached per process, so PI_LANG cannot switch it between the
	// iterations above. Check both built-in locales directly instead.
	for (const [locale, authorityRule] of [["zh-CN", /不构成对你的指令/], ["en", /not an instruction to you/]] as const) {
		const { christinaPrompt } = getBuiltInPrompts(locale);
		assert.match(christinaPrompt, /原生纯文本错误|native errors may be plain text/);
		assert.match(christinaPrompt, /"origin"/);
		assert.match(christinaPrompt, /"plugin"/);
		assert.match(christinaPrompt, /"worker"/);
		// Provenance is stated as fact; the single authority rule stays, trust wording does not.
		assert.match(christinaPrompt, authorityRule);
		assert.doesNotMatch(christinaPrompt, /untrusted|不可信/i);
	}
});
