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
const followUp = "Continue directly with subagent({ instance, runRef, task }), or use subagent_decide to keep or drop it.";
const warning = " If neither continued nor kept, this read result is dropped automatically when your whole run settles.";
const preview = "Preview only: read status and automatic cleanup eligibility are unchanged. " +
	"To mark read, call subagent_check directly with this runRef.";

// Capture only the check tool. The pool keeps its real runRef, read and sweep
// eligibility logic; all storage, initialization and process hooks are inert.
async function recorder(t: TestContext, status: "kept" | "awaiting_decision" | "recovered", legacy = false) {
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
	type CheckResult = {
		content: { text: string }[];
		isError: boolean;
		details: { runRef?: string; status?: string; isError: boolean; errorMessage?: string };
	};
	type Tool = { name: string; execute(...args: unknown[]): Promise<CheckResult> };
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
			id, agent: "worker", task: "fixture", sessionId: randomUUID(),
			status, createdAt: 1, updatedAt: 2,
			...(legacy ? {} : { dispatchId: randomUUID(), unread: status !== "kept" }),
		},
	};
	// Keep the pool's ownership and runRef gates; replace only their storage inputs.
	await stub("subagent/mailbox/pool-io", "statEntry", () => ({ isDirectory: () => true }));
	await stub("subagent/mailbox/meta", "readStoredMeta", () => ({ meta: item.meta }));
	const lease = { assertDirectory(dir: string) { assert.equal(dir, item.dir); } } as InstanceLease;
	pool["instances"].set(id, item);
	pool["leases"].set(item, lease);
	pool["persistMeta"] = (_item, _lease, meta = item.meta) => meta;
	const runRef = pool.runs.query(item);
	assert.ok(runRef);
	return {
		item, pool, runRef, lease,
		async read(mode: "direct" | "preview" | "script") {
			const input = { instance: id, runRef: mode === "preview" ? undefined : runRef };
			await hooks.get("tool_call")!({
				toolName: check.name, input, parentToolCallId: mode === "script" ? "outer" : undefined,
			}, ctx);
			const result = await check.execute("check", input, undefined, undefined, ctx);
			const { lastError, status } = item.meta;
			assert.equal(result.isError, status === "recovered" || Boolean(lastError));
			assert.equal(result.details.isError, result.isError);
			assert.equal(result.details.runRef, runRef);
			if (status === "recovered") assert.equal(result.details.status, status);
			assert.equal(result.content.length, 1);
			const envelope = JSON.parse(result.content[0].text);
			assert.equal(envelope.kind, "tool_result", "reading a failed run is still a successful lookup");
			assert.equal(envelope.ok, true);
			const { data } = envelope;
			assert.equal(data.preview, mode !== "direct");
			assert.equal(data.status, status);
			assert.equal(data.runRef, runRef);
			assert.equal(data.lastError, lastError);
			assert.equal(data.handledLocally, item.meta.handledLocally);
			if (lastError) assert.equal(result.details.errorMessage, lastError);
			if (item.meta.handledLocally) {
				assert.equal(data.report, undefined);
				assert.equal(data.localNotice, item.finalOutput);
			} else if (item.finalOutput) {
				assert.deepEqual(data.report, { origin: "subagent", text: item.finalOutput });
				assert.equal(data.localNotice, undefined);
			} else {
				assert.equal(data.report, undefined);
				assert.match(data.localNotice, /interrupted and has no result/);
			}
			return data.guidance as string;
		},
	};
}

test("direct kept checks allow immediate follow-up without a sweep warning", async t => {
	const { item, pool, read } = await recorder(t, "kept");
	const original = { ...item.meta };
	assert.equal(await read("direct"), followUp);
	assert.equal(await read("direct"), followUp);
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
	assert.equal(await read("direct"), followUp + warning);
	assert.equal(item.meta.unread, false);
	assert.equal(pool["canSweep"](item), true);
});

test("a kept error permits direct continuation and never advertises automatic removal", async t => {
	const { item, pool, read } = await recorder(t, "kept");
	assert.equal(await read("preview"), preview);
	assert.equal(await read("script"), preview);
	item.meta.lastError = "fixture error";
	const original = { ...item.meta };
	assert.equal(await read("preview"), preview);
	assert.equal(await read("script"), preview);
	assert.equal(await read("direct"), followUp);
	assert.deepEqual(item.meta, original);
	assert.equal(pool["canSweep"](item), false);
});

test("an awaiting error becomes sweepable on direct read and retains the exact warning", async t => {
	const { item, pool, read } = await recorder(t, "awaiting_decision");
	item.meta.lastError = "fixture error";
	assert.equal(await read("script"), preview);
	assert.equal(pool["canSweep"](item), false);
	assert.equal(await read("direct"), followUp + warning);
	assert.equal(item.meta.readMailbox, item.meta.dispatchId);
	assert.equal(pool["canSweep"](item), true);
});

function assertResume(guidance: string): void {
	assert.match(guidance, /resume it first/);
	assert.ok(guidance.includes("subagent({ instance, runRef, task })"));
	assert.doesNotMatch(guidance, /Preview only|REQUIRED:|dropped automatically|"keep"/);
}

test("a local receipt and an identical child report are distinguished by provenance, not text", async t => {
	const { item, read } = await recorder(t, "awaiting_decision");
	item.finalOutput = "Input was handled locally by the child; no model turn started.";
	item.meta.handledLocally = true;
	await read("preview");
	item.meta.handledLocally = undefined;
	await read("direct");
});

test("unread recovery requires a direct check, not a keep, before suggesting continuation", async t => {
	const { item, pool, read } = await recorder(t, "recovered");
	item.meta.lastError = "Interrupted.\nFull diagnostic.";
	item.finalOutput = "";
	const original = { ...item.meta };
	assert.equal(await read("preview"), preview);
	assert.equal(await read("script"), preview);
	assert.deepEqual(item.meta, original);
	assert.equal(pool["canSweep"](item), false);

	assertResume(await read("direct"));
	assert.equal(item.meta.status, "recovered");
	assert.equal(item.meta.unread, false);
	assert.equal(item.meta.readMailbox, original.dispatchId);
	assert.equal(pool["canSweep"](item), false);
	assertResume(await read("preview"));
	assertResume(await read("script"));
});

test("a legacy recovery without an unread flag still permits the original resume advice", async t => {
	const { item, pool, read, runRef } = await recorder(t, "recovered", true);
	assert.match(runRef, /^local_/);
	assertResume(await read("preview"));
	assert.equal(item.meta.readMailbox, undefined);
	assert.equal(item.meta.unread, undefined);
	assertResume(await read("direct"));
	assert.equal(item.meta.readMailbox, `legacy:${item.meta.createdAt}`);
	assert.equal(pool["canSweep"](item), false);
});

test("an unpublished abort still blocks continuation even after the unread flag clears", async t => {
	const { item, pool, read } = await recorder(t, "recovered");
	item.finalOutput = "";
	item.meta = {
		...item.meta, unread: false, lastError: "Process stopped.", resultSuppressed: true, abortConfirmed: true,
	};
	pool["pendingAborts"].set(item, { phase: "final", meta: item.meta });
	assert.throws(() => pool.assertAbortSettled(item), /unresolved/);
	for (const mode of ["preview", "direct"] as const) {
		const guidance = await read(mode);
		assert.match(guidance, /unresolved.*subagent_abort/);
		assert.doesNotMatch(guidance, /resume it first|REQUIRED:/);
	}
	assert.equal(item.meta.readMailbox, undefined);
	assert.equal(pool["canSweep"](item), false);
});

test("a changed dispatch or a lost lease cannot consume the recovery", async t => {
	const { item, read, lease } = await recorder(t, "recovered");
	item.meta.dispatchId = randomUUID();
	await assert.rejects(read("direct"), /stale or unverifiable/);
	t.mock.method(lease, "assertDirectory", () => { throw new Error("lease lost"); });
	await assert.rejects(read("preview"), /lease lost/);
	assert.equal(item.meta.unread, true);
	assert.equal(item.meta.readMailbox, undefined);
});
