import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import type { Instance } from "../../mpep/subagent/pool.ts";
import type { InstanceLease } from "../../mpep/subagent/storage/lease.ts";

const jiti = createJiti(import.meta.url, { fsCache: false, interopDefault: false });
const { InstancePool, emptyUsage } = await jiti.import<typeof import("../../mpep/subagent/pool.ts")>(
	"../../mpep/subagent/pool.ts",
);

const id = "worker-memory";
const required = '\n\n---\nREQUIRED: before finishing your current run, call subagent_decide with ' +
	'instance "worker-memory", its current runRef and decision "keep" (retain it for follow-up exchanges) or "drop" (delete it).';
const warning = " If you have not decided by the time your run ends, it is dropped automatically.";
const preview = "\n\n---\nPreview only: read status and automatic cleanup eligibility are unchanged. " +
	"To mark read, call subagent_check directly with this runRef.";

// Capture only the check tool. The pool keeps its real runRef, read and sweep
// eligibility logic; all storage, initialization and process hooks are inert.
async function recorder(t: TestContext, status: "kept" | "awaiting_decision") {
	async function stub(path: string, name: string, fn: () => unknown) {
		const module = await jiti.import<Record<string, () => unknown>>("../../mpep/" + path + ".ts");
		t.mock.method(module, name, fn);
	}
	await stub("manager/preferences", "isPluginEnabled", () => true);
	await stub("subagent/agents/reset-command", "registerSubagentResetCommand", () => {});
	await stub("subagent/storage/paths", "ensureSubagentDirs", () => {});
	await stub("subagent/agents/preset-files", "seedPresets", () => {});
	await stub("subagent/agents/catalog", "discoverAgents", () => []);
	await stub("subagent/lifecycle/runner", "attachRunner", () => () => {});
	const sessionId = randomUUID();
	await stub("subagent/storage/paths", "mainSessionIdentity", () => ({ kind: "memory", path: "memory", sessionId }));
	const recover = t.mock.method(InstancePool.prototype, "recoverFromDisk", () => []);
	t.mock.method(InstancePool.prototype, "retire", () => {});
	const { default: extension } = await jiti.import<typeof import("../../mpep/subagent/index.ts")>(
		"../../mpep/subagent/index.ts",
	);
	const ctx = {
		cwd: "memory", hasUI: false,
		sessionManager: { getSessionFile: () => undefined, getSessionId: () => sessionId },
	};
	type Hook = (event: object, context: typeof ctx) => void | Promise<void>;
	type Tool = { name: string; execute(...args: unknown[]): Promise<{ content: { text: string }[]; isError: boolean }> };
	const hooks = new Map<string, Hook>();
	let check!: Tool;
	extension({
		on(name: string, hook: Hook) { hooks.set(name, hook); },
		registerTool(tool: Tool) { if (tool.name === "subagent_check") check = tool; },
	} as unknown as ExtensionAPI);
	await hooks.get("session_start")!({}, ctx);
	t.after(() => hooks.get("session_shutdown")!({}, ctx));
	const pool = recover.mock.calls[0].this as InstanceType<typeof InstancePool>;
	const item: Instance = {
		dir: "memory", displayItems: [], usage: emptyUsage(), finalOutput: "fixture result",
		meta: {
			id, agent: "worker", task: "fixture", sessionId: randomUUID(), dispatchId: randomUUID(),
			status, unread: status === "awaiting_decision", createdAt: 1, updatedAt: 2,
		},
	};
	const lease = {} as InstanceLease;
	pool["instances"].set(id, item);
	pool["leases"].set(item, lease);
	pool["requireLease"] = () => lease;
	pool["assertLiveMailbox"] = () => item.meta;
	pool["persistMeta"] = (_item, _lease, meta = item.meta) => meta;
	const runRef = pool.runs.query(item)!;
	return {
		item, pool,
		async read(mode: "direct" | "preview" | "script") {
			const input = { instance: id, runRef: mode === "preview" ? undefined : runRef };
			await hooks.get("tool_call")!({
				toolName: check.name, input, parentToolCallId: mode === "script" ? "outer" : undefined,
			}, ctx);
			const result = await check.execute("check", input, undefined, undefined, ctx);
			assert.equal(result.isError, Boolean(item.meta.lastError));
			const text = result.content[0].text;
			assert.ok(text.includes(item.finalOutput));
			return text.slice(text.indexOf(item.finalOutput) + item.finalOutput.length);
		},
	};
}

test("direct successful kept checks retain the exact decision requirement without a sweep warning", async t => {
	const { item, pool, read } = await recorder(t, "kept");
	const original = { ...item.meta };
	assert.equal(await read("direct"), required);
	assert.equal(await read("direct"), required);
	assert.equal(pool.get(id), item);
	assert.deepEqual(item.meta, original);
	assert.equal(pool["canSweep"](item), false);
});

test("awaiting decision retains the automatic drop warning after a direct read", async t => {
	const { item, pool, read } = await recorder(t, "awaiting_decision");
	assert.equal(await read("preview"), preview);
	assert.equal(await read("script"), preview);
	assert.equal(item.meta.unread, true);
	assert.equal(pool["canSweep"](item), false);
	assert.equal(await read("direct"), required + warning);
	assert.equal(item.meta.unread, false);
	assert.equal(pool["canSweep"](item), true);
});

test("kept previews, nested scripts and error results keep their previous guidance", async t => {
	const { item, read } = await recorder(t, "kept");
	assert.equal(await read("preview"), preview);
	assert.equal(await read("script"), preview);
	item.meta.lastError = "fixture error";
	assert.equal(await read("direct"), required + warning);
});
