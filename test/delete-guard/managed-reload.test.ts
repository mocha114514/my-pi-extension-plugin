import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	AgentSession, createExtensionRuntime, ExtensionRunner,
	type Extension, type ExtensionAPI, type ModelRegistry, type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { installManagedDeleteGuard } from "../../mpep/delete-guard/index.ts";
import { registerManagedProof } from "../../mpep/delete-guard/managed-proof.ts";
import { superviseManagedSession } from "../../mpep/delete-guard/managed-runtime.ts";
import { decodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

// Use Pi's binding, busy getters, rejection branch and pre-tool hook, but never
// construct a live session, register an executable tool or reload any resources.
const entry = fileURLToPath(import.meta.url);
const prefix = "memory-proof:";
const manager = { getSessionId: () => "memory" } as SessionManager;
const busy = {
	stream: { _isAgentRunActive: true },
	compact: { _compactionAbortController: new AbortController() },
};

type Reload = AgentSession["reload"];
type Host = {
	_extensionRunner: ExtensionRunner;
	_beforeToolCall(context: object): Promise<{ block?: boolean } | undefined>;
	_applyExtensionBindings(runner: ExtensionRunner): void;
	_isAgentRunActive?: boolean;
	_compactionAbortController?: AbortController;
};

function build() {
	const handlers: Extension["handlers"] = new Map();
	const api = {
		on(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		getAllTools: () => [],
	} as unknown as ExtensionAPI;
	const env = process.env;
	const argv = process.argv;
	try {
		process.argv = ["fixture", "--extension", entry];
		process.env = {
			PI_CODING_AGENT_DIR: join(import.meta.dirname, randomUUID()),
			MPEP_DELETE_GUARD_CHILD: entry,
		};
		registerManagedProof(api, bound => installManagedDeleteGuard(bound, import.meta.url));
	} finally {
		process.env = env;
		process.argv = argv;
	}
	return new ExtensionRunner([{ path: entry, handlers } as Extension], createExtensionRuntime(), "/synthetic", manager, {} as ModelRegistry);
}

async function fixture(t: TestContext, scenario: keyof typeof busy | "replace" | "failure") {
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<string>();
	const frames: string[] = [];
	const runner = build();
	let requests = 0;
	const ui = {
		...runner.getUIContext(),
		notify(message: string) {
			if (!message.startsWith(prefix)) return;
			const { phase, generation } = JSON.parse(message.slice(prefix.length));
			frames.push(`${phase}:${generation}`);
		},
		async select(title: string) {
			assert.ok(decodeDeleteRequest(title));
			requests++;
			asked.resolve();
			return answer.promise;
		},
	};
	const host: Host = Object.assign(Object.create(AgentSession.prototype), {
		_extensionRunner: runner,
		_sessionStartEvent: { type: "session_start", reason: "startup" },
		...(scenario === "stream" || scenario === "compact" ? busy[scenario] : {}),
		// The actual Pi reload method is reachable only with an active busy flag.
		// All other scenarios are synthetic lifecycle transitions, not real reloads.
		...(scenario === "replace" && { reload: (async options => {
			await runner.emit({ type: "session_shutdown", reason: "reload" });
			runner.invalidate();
			host._extensionRunner = build();
			host._applyExtensionBindings(host._extensionRunner);
			await options?.beforeSessionStart?.();
			await host._extensionRunner.emit({ type: "session_start", reason: "reload" });
		}) satisfies Reload }),
		...(scenario === "failure" && { reload: async () => {
			// Identical text is not proof that Pi refused before touching the runner.
			throw new Error("Wait for the current response to finish before reloading.");
		} }),
	});
	const session = host as unknown as AgentSession;
	let begins = 0;
	let restores = 0;
	superviseManagedSession(session, {
		entry, worker: false, prefix,
		begin() { begins++; },
		restore() { restores++; },
	});
	await session.bindExtensions({ mode: "rpc", uiContext: ui });
	const pending = host._beforeToolCall({
		toolCall: { id: "fixture", name: "delete_file" }, args: { path: "synthetic" },
	});
	// Capture rejections immediately: shutdown can settle a prompt before the
	// simulated replacement finishes binding. There is no execution step.
	void pending.catch(() => {});
	const reply = (decision: "approve" | "deny") => answer.resolve(JSON.stringify({ decision, reason: "fixture" }));
	t.after(() => { reply("deny"); });
	await asked.promise;
	return { session, host, runner, ui, pending, reply, frames, counts: () => ({ requests, begins, restores }) };
}

for (const mode of ["stream", "compact"] as const) {
	test(`managed busy ${mode}: Pi refusal preserves the original proof and one in-flight answer`, async t => {
		const f = await fixture(t, mode);
		// Reference Pi's own immediate refusal on an inert object with no runner.
		const reference = Object.assign(Object.create(AgentSession.prototype), busy[mode]);
		const expected = await AgentSession.prototype.reload.call(reference).catch((error: Error) => error);
		assert.ok(expected instanceof Error);
		await assert.rejects(f.session.reload(), { message: expected.message });
		assert.equal(f.session.extensionRunner, f.runner);
		f.reply(mode === "stream" ? "approve" : "deny");
		const result = await f.pending;
		if (mode === "stream") assert.equal(result, undefined);
		else assert.equal(result?.block, true);
		assert.deepEqual(f.counts(), { requests: 1, begins: 1, restores: 0 });
		assert.deepEqual(f.frames, ["loading:1", "ready:1"]);
	});
}

test("managed busy refusal cannot protect a changed channel, runner or invalid proof", async t => {
	for (const change of ["channel", "select", "runner", "proof"]) {
		const f = await fixture(t, "stream");
		await assert.rejects(f.session.reload(), /current response/);
		if (change === "channel") f.runner.setUIContext({ ...f.ui }, "rpc");
		if (change === "select") f.ui.select = async () => "unrelated";
		if (change === "runner") f.host._extensionRunner = build();
		if (change === "proof") f.runner.invalidate();
		f.reply("approve");
		await assert.rejects(f.pending, /guard|channel|not ready|stale/i, change);
		assert.equal(f.frames.at(-1), "loading:2");
	}
});

test("managed busy preflight checks the live channel first and cannot revive a revoked generation", async t => {
	const f = await fixture(t, "compact");
	const notify = f.ui.notify;
	f.ui.notify = () => {};
	await assert.rejects(f.session.reload(), /channel changed/);
	f.ui.notify = notify;
	f.reply("approve");
	await assert.rejects(f.pending, /not ready/);
	assert.deepEqual(f.frames, ["loading:1", "ready:1", "loading:2"]);
});

test("managed synthetic replacement requires fresh proof and rejects the old reply", async t => {
	const f = await fixture(t, "replace");
	await f.session.reload();
	assert.notEqual(f.session.extensionRunner, f.runner);
	f.reply("approve");
	await assert.rejects(f.pending);
	assert.deepEqual(f.frames, ["loading:1", "ready:1", "loading:2", "ready:2"]);
	assert.equal(f.counts().restores, 0);
});

test("managed non-busy failure cannot replay prior ready evidence even with the same error text", async t => {
	// Keep the fatal production path entirely inside this mock test worker.
	t.mock.method(process, "exit", () => { throw new Error("fixture retired"); });
	const f = await fixture(t, "failure");
	await assert.rejects(f.session.reload());
	f.reply("approve");
	await assert.rejects(f.pending);
	assert.equal(f.counts().restores, 0);
	assert.deepEqual(f.frames, ["loading:1", "ready:1", "loading:2"]);
});
