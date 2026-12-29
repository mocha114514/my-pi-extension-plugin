import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { AgentSession, ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { askChildEnv, askReplyPrompt, createAskChannel, readChildAsk } from "../../mpep/shared/ask.ts";
import { DELETE_GUARD_CHILD_ENV } from "../../mpep/shared/delete-approval.ts";
import { ASK_SUPERVISOR } from "../../mpep/subagent/rpc/ask-submission.ts";
import { RpcCommandError, RpcSubprocess, type RpcEvent } from "../../mpep/subagent/rpc/client.ts";
import {
	COMMAND_WORK_EVENT, framePrompt, framePromptSeal, frameTaskSteer, observeCommandWork, readCommandWork,
} from "../../mpep/subagent/rpc/command-work.ts";
import { bindReportTool, readReport, registerReportTool, REPORT_EVENT } from "../../mpep/subagent/rpc/report.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/startup/extensions.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

type Options = NonNullable<Parameters<AgentSession["prompt"]>[1]>;
const token = `guard:${randomUUID()}`;

function child(prompt: (text: string, options: Options) => Promise<void>) {
	const notices: string[] = [];
	const registry = {};
	let definition: ToolDefinition;
	registerReportTool({ registerTool(tool: ToolDefinition) { definition = tool; } } as ExtensionAPI);
	const session = {
		isIdle: true,
		pendingMessageCount: 0,
		agent: { hasQueuedMessages: () => false },
		sessionManager: {},
		extensionRunner: { getToolDefinition: () => definition, getModelRegistry: () => registry },
		getToolDefinition: () => definition,
		prompt,
		async sendCustomMessage() {},
	} as unknown as AgentSession;
	// Deliberately no Ask channel or event subscription.
	const send = observeCommandWork(session, token, notice => notices.push(notice));
	const unbind = bindReportTool(session, send);
	const ctx = { mode: "rpc", sessionManager: session.sessionManager, modelRegistry: registry } as unknown as ExtensionToolContext;
	return {
		session, notices, unbind, definition: definition!,
		report: (message: string, signal?: AbortSignal) => definition.execute("call", { message }, signal, undefined, ctx),
		root: (id: string) => session.prompt(framePrompt(token, id, "root"), { source: "rpc", streamingBehavior: "followUp" }),
		steer: (id: string, message: string) => session.prompt(frameTaskSteer(token, id, message), { source: "rpc", streamingBehavior: "steer" }),
		async seal(id: string) {
			let receipt: string | undefined;
			await session.prompt(framePromptSeal(token, id), { source: "rpc", preflightResult(value) { receipt = value; } });
			return receipt;
		},
	};
}

test("supplements disable command expansion and hold the original seal through preflight", async () => {
	const id = randomUUID();
	const release = Promise.withResolvers<void>();
	const run = child(async (text, options) => {
		if (text === "root") return;
		assert.equal(options.streamingBehavior, "steer");
		assert.equal(options.expandPromptTemplates, false);
		assert.ok(text.endsWith("/reload\nfollow this literally"));
		await release.promise;
		options.preflightResult?.("queued");
	});
	await run.root(id);
	await assert.rejects(run.steer(randomUUID(), "stale"), /different or sealed/);
	const pending = run.steer(id, "/reload\nfollow this literally");
	assert.equal(await run.seal(id), "queued");
	release.resolve();
	await pending;
	assert.deepEqual(readCommandWork(token, run.notices.at(-1)), { promptId: id, open: false, pending: 0, error: undefined });
	assert.equal(await run.seal(id), "handled");
	await assert.rejects(run.steer(id, "late"), /different or sealed/);
	assert.doesNotMatch(run.notices.join(""), /reload/);
});

test("deferred ordinary input cannot re-enter Pi after sealing or during the next root", async () => {
	const id = randomUUID();
	const calls: Array<[string, Options]> = [];
	const run = child(async (text, options) => { if (text !== "root") calls.push([text, options]); });
	await run.root(id);
	await run.steer(id, "deferred");
	assert.equal(await run.seal(id), "handled");
	await run.session.prompt(...calls[0]);
	await run.root(randomUUID());
	await run.session.prompt(...calls[0]);
	await assert.rejects(run.steer(id, "late"), /different or sealed/);
	assert.equal(calls.length, 1);
});

test("a model-only report uses its executing root, not the latest visible task or an Ask channel", async () => {
	const first = randomUUID();
	const next = randomUUID();
	const late = Promise.withResolvers<void>();
	let delayed: Promise<unknown> | undefined;
	const run = child(async () => {
		if (delayed) return;
		delayed = late.promise.then(() => run.report("stale"));
		await assert.rejects(run.report("  "), /non-blank/);
		await assert.rejects(run.report("cancelled", AbortSignal.abort()), { name: "AbortError" });
		const result = await run.report("supplement");
		assert.deepEqual(result.details, {});
	});
	assert.equal(run.definition.name, "subagent_report");
	assert.equal(run.definition.exposure, "model-only");
	await assert.rejects(run.report("no task"), /No active/);
	await run.root(first);
	await assert.rejects(run.report("outside the task context"), /No active/);
	assert.equal(await run.seal(first), "handled");
	await run.root(next);
	late.resolve();
	await assert.rejects(delayed!, /No active/);
	const reports = run.notices.map(notice => readReport(token, first, notice)).filter(Boolean);
	assert.deepEqual(reports, [{ type: REPORT_EVENT, promptId: first, message: "supplement" }]);
	assert.equal(run.notices.some(notice => readReport(token, next, notice)), false);
	run.unbind();
	await assert.rejects(run.report("retired"), /report channel/);
});

// Only the provider is synthetic. The CLI, managed final entry, prompt hooks,
// tool execution, Ask results, RPC receipts and JSONL notifications are real.
const providerSource = `
import { createFauxCore, fauxAssistantMessage as answer, fauxToolCall as call } from "@earendil-works/pi-ai";

export default pi => {
	const faux = createFauxCore({ provider: "rpc-fixture", models: [{ id: "offline" }] });
	pi.registerProvider(faux.provider, {
		api: faux.api, baseUrl: "https://offline.invalid", apiKey: "fixture",
		models: faux.models, streamSimple: faux.streamSimple,
	});
	const report = () => call("subagent_report", { message: "one-way context" });
	const tools = (...calls) => answer(calls, { stopReason: "toolUse" });
	if (!process.env.MPEP_ASK_CHANNEL) {
		faux.setResponses([tools(report()), answer("finished without Ask")]);
		return;
	}
	// Keep the model busy until the actual input hook sees the supplement.
	// Release on the next tick so Pi can enqueue it before ending this turn.
	const gate = Promise.withResolvers();
	pi.registerCommand("fixture-command", { handler: () => { throw new Error("Executed a supplement"); } });
	pi.on("input", event => {
		if (event.text.includes("/fixture-command")) setImmediate(gate.resolve);
	});
	faux.setResponses([
		tools(call("ask", { question: "Choose?" }), report()),
		async () => { await gate.promise; return answer("waiting"); },
		answer("received queued context"),
		answer("received quoted context"),
		answer("received actual reply"),
		tools(report()), answer("next task"),
	]);
};
`;

for (const withAsk of [true, false]) {
	test(`managed Pi RPC: report and task input with Ask ${withAsk ? "enabled" : "absent"}`, { timeout: 45_000 }, async t => {
		const { root } = sandbox(t);
		const provider = join(root, "offline-provider.ts");
		writeFileSync(provider, providerSource);
		const channel = withAsk ? createAskChannel() : undefined;
		const ask = fileURLToPath(new URL("../../mpep/ask/index.ts", import.meta.url));
		const plan = resolveSpawnExtensions(withAsk ? [provider, ask] : [provider], {
			instanceDir: root, guard: fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url)),
		});
		const client = new RpcSubprocess(root, [
			"--mode", "rpc", "--offline", "--no-session", "--no-approve", "--no-extensions",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
			"--model", "rpc-fixture/offline",
			...(withAsk ? [] : ["--tools", "read,subagent_report"]),
			...plan.paths.flatMap(entry => ["--extension", entry]),
		], {
			...askChildEnv(channel), [DELETE_GUARD_CHILD_ENV]: plan.finalGuard,
			HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CACHE_HOME: root,
			PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1", NODE_OPTIONS: "", JITI_FS_CACHE: "false",
		}, plan.assertUnchanged);
		const events: RpcEvent[] = [];
		client.onEvent(event => events.push(event));
		const reports = () => events.filter(event => event.type === REPORT_EVENT);
		const waitFor = async (description: string, ready: () => boolean) => {
			for (let retry = 0; retry < 300 && client.alive; retry++) {
				if (ready()) return;
				await delay(20);
			}
			const errors = events.filter(e => e.type === "extension_error" || e.isError || e.type === "agent_end");
			assert.fail(`Missing ${description}: ${JSON.stringify(errors).slice(-1600)} ${client.stderrText()}`);
		};
		const settled = (count: number) => waitFor(`settlement ${count}`, () => {
			const work = events.findLast(event => event.type === COMMAND_WORK_EVENT);
			return events.filter(event => event.type === "agent_settled").length >= count && !work?.open && work?.pending === 0;
		});
		const start = (promptId: string) => client.prompt("task", { promptId, onSent() {}, onPreflightRejected() {} });
		const id = randomUUID();
		try {
			await client.start(AbortSignal.timeout(20_000));
			const proc = client["proc"]!;
			proc.ref();
			t.diagnostic(`Managed Pi launcher PID ${proc.pid}`);
			assert.equal(client["childCapabilities"]?.guard, "registered");
			assert.equal((await start(id)).disposition, "started");
			await waitFor("report", () => reports().length === 1);
			assert.deepEqual(reports(), [{ type: REPORT_EVENT, promptId: id, message: "one-way context" }]);
			if (withAsk) {
				await waitFor("Ask card", () => events.some(event => readChildAsk(event, channel)));
				const card = events.map(event => readChildAsk(event, channel)).find(Boolean)!;
				assert.equal(await client.sealPrompt(id), false, "the report cannot settle the running turn");
				assert.equal(await client.steerTask("/fixture-command", t.signal), "queued");
				await settled(1);
				const quote = askReplyPrompt(ASK_SUPERVISOR, card, "quoted").message;
				assert.equal(await client.steerTask(quote, t.signal), "started");
				await settled(2);
				assert.equal(await client.sealPrompt(id), false, "the quoted reply cannot consume the Ask");
				assert.equal(await client.replyToAsk(id, card, "actual"), "started");
				await settled(3);
				assert.equal(await client.replyToAsk(id, card, "actual"), "started", "replay only the receipt");
			} else await settled(1);
			assert.equal(await client.sealPrompt(id), true);
			await assert.rejects(client.steerTask("too late"), RpcCommandError);
			if (withAsk) {
				const next = randomUUID();
				await start(next);
				await settled(4);
				assert.deepEqual(reports().map(event => event.promptId), [id, next]);
				assert.equal(await client.sealPrompt(next), true);
			}
		} finally {
			await client.stopAndConfirm();
			assert.equal(client.hasConfirmedExit(), true);
			t.diagnostic(`Launcher exit ${client["proc"]?.exitCode}; managed tree drained`);
		}
	});
}
