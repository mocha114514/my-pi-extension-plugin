import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

const tool = "christina_approval";

function textOf(result: ToolResultMessage): string {
	const [block] = result.content;
	assert.ok(block?.type === "text");
	return block.text;
}

test("real Pi delivers direct approval reads only at a successful turn boundary", { timeout: 20_000 }, async t => {
	// Isolate the profile and launch directory before importing the foreground extension.
	const root = mkdtempSync(join(tmpdir(), "christina-approval-pi-"));
	const cwd = process.cwd();
	const env = process.env;
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try { await close?.(); }
		finally {
			process.chdir(cwd);
			process.env = env;
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		}
	});
	process.chdir(root);
	process.env = {
		HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1",
		TEMP: root, TMP: root, TMPDIR: root, PATH: env.PATH, SystemRoot: env.SystemRoot,
	};
	const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected network request"); });
	const ai = await import("@earendil-works/pi-ai");
	const sdk = await import("@earendil-works/pi-coding-agent");
	const { default: christina } = await import("../../mpep/christina-mode/index.ts");
	const { getSharedLifecycle } = await import("../../mpep/christina-mode/foreground/lifecycle.ts");
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const { WorkerApprovalBroker } = await import("../../mpep/christina-mode/worker/approvals/broker.ts");
	const { encodeDeleteRequest } = await import("../../mpep/shared/delete-approval.ts");

	const faux = ai.fauxProvider();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-fixture");
	const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const turns: Array<{ results: ToolResultMessage[]; aborted?: boolean }> = [];
	const originalDetails = new Map<string, unknown>();
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd: root, agentDir: root, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true, systemPrompt: "Offline fixture",
		extensionFactories: [christina, pi => {
			// Change a successful read after execute() staged it. Never drive Christina's
			// delivery controller directly: Pi must construct and dispatch the final result.
			pi.on("tool_result", event => {
				if (event.toolName !== tool || event.isError) return;
				originalDetails.set(event.toolCallId, event.details);
				if (event.toolCallId === "error") return { isError: true };
				if (event.toolCallId === "redact") return { content: [{ type: "text", text: "replacement" }] };
				if (event.toolCallId === "clone") return { details: structuredClone(event.details) };
			});
			pi.on("tool_execution_end", (event, ctx) => {
				if (event.toolCallId === "abort") ctx.abort();
			});
			pi.on("message_end", ({ message }) => {
				if (message.role === "toolResult" && message.toolCallId === "replace") {
					return { message: { ...message, content: [{ type: "text", text: "replacement" }] } };
				}
			});
			pi.on("turn_end", (event, ctx) => {
				if (event.toolResults.length) {
					turns.push({ results: event.toolResults, aborted: ctx.signal?.aborted });
				}
			});
		}],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const sessionManager = sdk.SessionManager.inMemory(root);
	sessionManager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
	const { session } = await sdk.createAgentSession({
		cwd: root, agentDir: root, resourceLoader, settingsManager, sessionManager,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	const shared = getSharedLifecycle();
	close = async () => {
		try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
		finally { session.dispose(); }
		await Promise.all(shared.retiringFleets.values());
	};
	const errors: string[] = [];
	await session.bindExtensions({
		mode: "tui", uiContext: { setWidget() {}, notify() {} } as unknown as ExtensionUIContext,
		onError: error => errors.push(`${error.event}: ${error.error}`),
	});
	assert.ok(shared.fleet, errors.join("\n"));
	assert.ok(session.getActiveToolNames().includes(tool));

	// Use the real manager's delivery closures and broker, without constructing a
	// worker, opening a pipe or handing a decision to anything outside this test.
	const approvals = new WorkerApprovalBroker();
	const worker = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		approvals, client: { alive: true }, generation: 1, activity: { status: "idle", touchHeartbeat() {} },
	});
	shared.fleet.roster.useWorker = async (id, operation) => {
		assert.equal(id, "w1");
		return operation(worker);
	};
	const run = async (...batches: ToolCall[][]) => {
		turns.length = 0;
		faux.setResponses([
			...batches.map(calls => ai.fauxAssistantMessage(calls, { stopReason: "toolUse" })),
			ai.fauxAssistantMessage("done"),
		]);
		await session.prompt("Inspect the synthetic request.");
		assert.deepEqual(errors, []);
		assert.equal(turns.length, batches.length);
	};

	for (const mode of ["sequential", "parallel"] as const) {
		await t.test(`${mode}: an earlier batch must deliver the complete request`, async () => {
			session.agent.toolExecution = mode;
			const replies: string[] = [];
			const pending = approvals.tryCaptureDeletePrompt({
				method: "select", options: ["deny", "approve"],
				title: encodeDeleteRequest({
					toolCallId: mode, toolName: "fixture", cwd: "/fixture",
					command: "synthetic", reasons: ["fixture"], arguments: { marker: mode },
				}),
			}, async reply => {
				assert.ok("value" in reply);
				replies.push(JSON.parse(reply.value).decision);
				return true;
			});
			assert.ok(pending);
			const args = { workerId: "w1", requestId: pending.requestId };
			const read = (id: string) => ai.fauxToolCall(tool, { ...args, action: "list" }, { id });
			const decide = (id: string) => ai.fauxToolCall(tool, { ...args, action: "deny", reason: "fixture" }, { id });

			// A cancelled read can still look successful in Pi's final tool message.
			// Retry the same pending request after each failed delivery.
			if (mode === "sequential") {
				for (const id of ["error", "redact", "replace", "clone", "abort"]) {
					await run([read(id)]);
					const [result] = turns[0].results;
					assert.equal(turns[0].aborted, id === "abort", id);
					assert.ok(originalDetails.has(id), `${id}: the read succeeded before interception`);
					assert.equal(result.isError, id === "error");
					if (id === "redact" || id === "replace") assert.equal(textOf(result), "replacement");
					if (id === "clone") assert.notEqual(result.details, originalDetails.get(id));
					assert.equal(approvals.readDetail(pending.requestId)?.deliveredThrough, 0, id);
				}
			}

			await run([read(mode), decide(`${mode}-early`)], [decide(`${mode}-later`)]);
			const [detail, early] = turns[0].results;
			const [later] = turns[1].results;
			assert.equal(turns[0].aborted, false);
			assert.equal(detail.isError, false);
			assert.equal(detail.details, originalDetails.get(mode));
			const { workerRequestText } = JSON.parse(textOf(detail)).data;
			assert.deepEqual(JSON.parse(workerRequestText), pending.request);
			assert.equal(early.isError, true);
			assert.match(textOf(early), /Read the full details/);
			assert.equal(later.isError, false, textOf(later));
			assert.deepEqual(replies, ["deny"]);
		});
	}
	assert.equal(network.mock.callCount(), 0);
});
