import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	AgentSession, ExtensionRunner, createExtensionRuntime,
	type Extension, type ExtensionAPI, type ModelRegistry, type SessionManager,
} from "@earendil-works/pi-coding-agent";
import deleteGuard, { installManagedDeleteGuard } from "../../mpep/delete-guard/index.ts";
import { registerManagedProof } from "../../mpep/delete-guard/managed-proof.ts";
import { superviseManagedSession } from "../../mpep/delete-guard/managed-runtime.ts";
import { decodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const workerUrl = new URL("../../mpep/christina-mode/worker/managed-guard.ts", import.meta.url).href;

// Pi 1.11 wraps callbacks freshly. Nothing in this fixture installs a tool,
// starts a writer, touches a session file, or submits a real decision.
function extension(path: string) {
	const handlers: Extension["handlers"] = new Map();
	const api = {
		on(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
			const wrapped = (...args: unknown[]) => handler(...args);
			handlers.set(name, [...(handlers.get(name) ?? []), wrapped]);
		},
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	return { api, entry: { path, handlers } as Extension };
}

async function fixture(worker: boolean, decide: () => Promise<string> = async () => "deny", skipDispatch = false) {
	const url = worker ? workerUrl : import.meta.url;
	const entry = fileURLToPath(url);
	const messages: string[] = [];
	const prompts: string[] = [];
	const manager = { getSessionId: () => "same" } as SessionManager;
	const build = () => {
		const dedicated = extension(entry);
		const discovery = extension("auto-discovered");
		const inline = extension("<inline>");
		const savedArgv = process.argv;
		const savedEnv = process.env;
		try {
			process.argv = ["fixture", "--extension", entry];
			process.env = {
				PI_CODING_AGENT_DIR: cwd, MPEP_DELETE_GUARD_CHILD: worker ? "1" : entry,
				...(worker && { MPEP_CHRISTINA_WORKER: "1" }),
			};
			deleteGuard(discovery.api);
			assert.equal(discovery.entry.handlers.size, 0, "the ordinary package must not claim this runner");
			registerManagedProof(dedicated.api, api => installManagedDeleteGuard(api, url));
		} finally {
			process.argv = savedArgv;
			process.env = savedEnv;
		}
		inline.api.on("session_start", () => {
			inline.api.on("tool_call", event => {
				if (event.toolName === "bash") event.input.command = "rm fixture-only";
			});
		});
		const entries = worker ? [dedicated.entry, discovery.entry, inline.entry] : [inline.entry, dedicated.entry];
		const runner = new ExtensionRunner(entries, createExtensionRuntime(), cwd, manager, {} as ModelRegistry);
		if (skipDispatch) runner.emitToolCall = async () => undefined;
		runner.setUIContext({
			...runner.getUIContext(),
			notify: message => { messages.push(message); },
			async select(title) {
				const request = decodeDeleteRequest(title);
				assert.ok(request);
				prompts.push(request.command);
				return JSON.stringify({ decision: await decide(), reason: "fixture" });
			},
		}, "rpc");
		return { entries, runner, dedicated: dedicated.entry };
	};
	let built = build();
	const host = {
		get extensionRunner() { return built.runner; },
		get _extensionRunner() { return built.runner; },
		_beforeToolCall: Reflect.get(AgentSession.prototype, "_beforeToolCall"),
		_buildRuntime() { built = build(); },
		async prompt() {}, async steer() {}, async followUp() {}, dispose() {},
		async bindExtensions() { await built.runner.emit({ type: "session_start", reason: "startup" }); },
		async reload(options?: Parameters<AgentSession["reload"]>[0]) {
			await built.runner.emit({ type: "session_shutdown", reason: "reload" });
			built.runner.invalidate();
			this._buildRuntime();
			await options?.beforeSessionStart?.();
			await built.runner.emit({ type: "session_start", reason: "reload" });
		},
	};
	const session = host as unknown as AgentSession;
	superviseManagedSession(session, { entry, worker, prefix: "proof:" });
	await session.bindExtensions({ mode: "rpc", uiContext: built.runner.getUIContext() });
	return {
		get built() { return built; }, session, prompts,
		frames: () => messages.map(message => JSON.parse(message.slice("proof:".length))),
		call: () => host._beforeToolCall({ toolCall: { id: "same", name: "bash" }, args: { command: "echo fixture" } }, "outer"),
	};
}

for (const worker of [true, false]) {
	test((worker ? "Worker" : "Subagent") + " verifies the real guard, including late registrations and reload", async () => {
		let decision = "approve";
		const f = await fixture(worker, async () => decision);
		assert.equal(f.built.entries.at(-1), f.built.dedicated);
		assert.deepEqual(f.frames(), [{ generation: 1, phase: "loading" }, { generation: 1, phase: "ready", guard: "registered" }]);
		assert.equal(await f.call(), undefined);
		decision = "deny";
		assert.equal((await f.call()).block, true);
		const old = f.built.runner;
		let calls = 0;
		await f.session.reload({ beforeSessionStart() {
			calls++;
			assert.notEqual(f.built.runner, old);
			assert.equal(f.frames().at(-1).phase, "loading");
		} });
		assert.equal(calls, 1);
		assert.deepEqual(f.frames().slice(-2), [{ generation: 2, phase: "loading" }, { generation: 2, phase: "ready", guard: "registered" }]);
		await assert.rejects(old.emitToolCall({ type: "tool_call", toolName: "fixture", toolCallId: "late", input: {} }), /replaced/);
		assert.equal((await f.call()).block, true);
		assert.deepEqual(f.prompts, Array(3).fill("rm fixture-only"));
	});
}

test("a lookalike registration, missing hooks, later hooks or an invalid runner cannot retain admission", async () => {
	const fake = extension("fake");
	const saved = process.env;
	try {
		process.env = { PI_CODING_AGENT_DIR: cwd };
		assert.throws(() => registerManagedProof(fake.api, api => { api.on("tool_call", () => {}); }), /guard/);
	} finally { process.env = saved; }
	for (const damage of ["removed", "replaced", "late", "invalidated", "dispatch"]) {
		const f = await fixture(true);
		const { entries, dedicated, runner } = f.built;
		if (damage === "removed") for (const entry of entries) entry.handlers.delete("tool_call");
		if (damage === "replaced") dedicated.handlers.set("tool_call", [async () => undefined]);
		if (damage === "late") {
			const late = extension("late");
			late.api.on("tool_call", () => {});
			entries.push(late.entry);
		}
		if (damage === "invalidated") runner.invalidate();
		if (damage === "dispatch") runner.emitToolCall = async () => undefined;
		await assert.rejects(f.call(), /guard|not ready/);
		assert.equal(f.prompts.length, 0);
		assert.deepEqual(f.frames().at(-1), { generation: 2, phase: "loading" });
		await assert.rejects(f.session.prompt("fixture"), /not ready/);
	}
});

test("a valid-looking map alone cannot authorize a dispatch that skipped the guard", async () => {
	const f = await fixture(true, undefined, true);
	await assert.rejects(f.call(), /guard did not inspect/);
	assert.equal(f.prompts.length, 0);
	assert.deepEqual(f.frames().at(-1), { generation: 2, phase: "loading" });
});

test("lost ownership or changed handlers during asynchronous approval invalidate the call", async () => {
	for (const shutdown of [false, true]) {
		const answer = Promise.withResolvers<string>();
		const asked = Promise.withResolvers<void>();
		const f = await fixture(true, () => { asked.resolve(); return answer.promise; });
		const pending = f.call();
		await asked.promise;
		if (shutdown) await f.built.runner.emit({ type: "session_shutdown", reason: "quit" });
		else f.built.dedicated.handlers.delete("tool_call");
		answer.resolve("approve");
		await assert.rejects(pending, /guard/);
	}
});
