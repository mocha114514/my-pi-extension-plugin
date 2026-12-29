import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ThemeColor } from "@earendil-works/pi-coding-agent";
import extension from "../../mpep/subagent/index.ts";
import { emptyUsage, InstancePool, type Instance } from "../../mpep/subagent/pool.ts";
import { renderSubagentResult } from "../../mpep/subagent/ui/render.ts";
import { finalizeOutcome, HANDLED_NOTICE, TOKEN_LIMIT_NOTICE } from "../../mpep/subagent/delivery/outcome.ts";
import { toolContent } from "../../mpep/subagent/tools/protocol.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

const theme = { fg: (_color: ThemeColor, text: string) => text, bold: (text: string) => text };

test("a free-text result is never reparsed, prefixed or trimmed by the mailbox", () => {
	const output = '  {"findings": ["verified", "partial"]}  ';
	const result = finalizeOutcome({ output, truncated: true }, 12);
	assert.deepEqual(result, { output, lastError: undefined, outputTruncated: true, runEndedAt: 12 });
});

test("local handling is an explicit origin, not a reserved sentence in child reports", () => {
	const local = finalizeOutcome({ output: "", handled: true }, 12);
	assert.deepEqual(local, { output: HANDLED_NOTICE, handledLocally: true, runEndedAt: 12 });
	for (const handled of [undefined, true] as const) {
		const child = finalizeOutcome({ output: HANDLED_NOTICE, handled, ran: true });
		assert.equal(child.output, HANDLED_NOTICE);
		assert.ok(!("handledLocally" in child));
	}
	for (const extra of [{ ran: true }, { truncated: true }, { aborted: true }, { problem: "failed" }] as const) {
		const invalid = finalizeOutcome({ output: "", handled: true, ...extra });
		assert.equal(invalid.output, undefined);
		assert.ok(!("handledLocally" in invalid));
	}
});

test("Pi SDK marks interrupted checks as actual tool errors and direct dispose retires only its runner", async t => {
	const opened: { session: Awaited<ReturnType<typeof createAgentSession>>["session"]; pool: InstancePool }[] = [];
	t.after(async () => {
		for (const { session, pool } of opened) {
			session.dispose();
			await pool.reapInBackground();
		}
	});
	const { root } = sandbox(t);
	const recovered = t.mock.method(InstancePool.prototype, "recoverFromDisk");
	async function open() {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const resources = new DefaultResourceLoader({ cwd: root, agentDir, extensionFactories: [extension],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await resources.reload();
		const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader: resources,
			sessionManager: SessionManager.inMemory(root), noTools: "builtin",
		});
		await session.bindExtensions({ mode: "rpc" });
		const pool = recovered.mock.calls.at(-1)!.this as InstancePool;
		const runner = { session, pool };
		opened.push(runner);
		return runner;
	}
	const one = await open();
	const two = await open();
	const make = (pool: InstancePool, id: string): Instance => ({
		meta: { id, agent: "fixture", sessionId: randomUUID(), dispatchId: randomUUID(), cwd: root,
			task: "fixture", status: "recovered", createdAt: 1000, updatedAt: 2000,
			runStartedAt: 1000, runEndedAt: 2000, unread: true, outputTruncated: true,
			lastError: "Worker was interrupted.\nThis is the full diagnostic.",
		},
		dir: pool.directoryFor(id), displayItems: [], finalOutput: "", usage: emptyUsage(),
	});
	const failed = make(one.pool, "test-interrupted");
	const untouched = make(two.pool, "test-other");
	one.pool.add(failed);
	two.pool.add(untouched);

	const check = one.session.getToolDefinition("subagent_check")!;
	const preview = await check.execute("preview", { instance: failed.meta.id }, undefined, undefined,
		one.session.extensionRunner.createToolContext("preview", undefined));
	assert.equal(failed.meta.unread, true);
	const args = { instance: failed.meta.id, runRef: (preview.details as { runRef: string }).runRef };
	const result = await check.execute("check", args, undefined, undefined, one.session.extensionRunner.createToolContext("check", undefined));
	assert.equal(result.isError, true);
	assert.ok(result.details, "native errors retain the render details");
	assert.equal(failed.meta.unread, false);
	const expanded = renderSubagentResult(result, { expanded: true }, theme).render(300).join("\n");
	assert.match(expanded, /\[interrupted\]/);
	assert.ok(expanded.includes(TOKEN_LIMIT_NOTICE));
	assert.match(expanded, /startedAt=.*elapsed=1\.0s/);
	assert.match(expanded, /This is the full diagnostic/);
	assert.match(expanded, /resume it first/);

	one.session.dispose();
	assert.equal(one.pool.list().length, 0);
	assert.equal(await one.pool.reapInBackground(), true);
	assert.equal(two.pool.ownershipState(untouched), "owned");
	const listed = await two.session.getToolDefinition("subagent_list")!.execute(
		"list", {}, undefined, undefined, two.session.extensionRunner.createToolContext("list", undefined),
	);
	assert.match(JSON.stringify(listed.content), /test-other/);
});

test("expanded check renders timing, body and direct continuation guidance exactly once", () => {
	const body = '{"findings": ["test"]}';
	const view = renderSubagentResult({
		content: toolContent("subagent_check", {
			instance: "test", agent: "fixture", status: "awaiting_decision", preview: false,
			timing: "Started: fixture", report: { origin: "subagent", text: body },
			guidance: "Continue directly with the current runRef.",
		}),
		details: { instanceId: "test", agent: "fixture", finalOutput: body, displayItems: [], usage: emptyUsage() },
	}, { expanded: true }, theme).render(200).join("\n");
	assert.match(view, /Started: fixture/);
	assert.match(view, /Continue directly with the current runRef/);
	assert.equal(view.split(body).length, 2);
});
