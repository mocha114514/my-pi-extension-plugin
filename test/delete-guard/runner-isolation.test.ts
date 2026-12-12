import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	createExtensionRuntime,
	type Extension,
	type ExtensionAPI,
	ExtensionRunner,
	type ModelRegistry,
	type SessionManager,
} from "@earendil-works/pi-coding-agent";
import deleteGuard from "../../mpep/delete-guard/index.ts";

const cwd = fileURLToPath(new URL(".", import.meta.url));
// Deliberately share even the manager object, not just the session ID and path.
const manager = { getSessionId: () => "same-session" } as SessionManager;

let previousEnv: NodeJS.ProcessEnv;

beforeEach(() => {
	previousEnv = process.env;
	process.env = { ...previousEnv, PI_CODING_AGENT_DIR: cwd, MPEP_DELETE_GUARD_CHILD: "" };
});

afterEach(() => {
	process.env = previousEnv;
});

// Each factory gets a distinct API and handler map, as in Pi's loader.
function loadGuard(): Extension {
	const handlers: Extension["handlers"] = new Map();
	deleteGuard({
		on(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		getAllTools: () => [],
	} as unknown as ExtensionAPI);
	return { path: "<guard>", handlers } as Extension;
}

function host(extensions: Extension[], approve: () => boolean | Promise<boolean> = () => false) {
	// Use Pi's actual context creation, dispatch order and short-circuiting.
	// No tools are installed: even an approved event cannot execute anything.
	const runner = new ExtensionRunner(extensions, createExtensionRuntime(), cwd, manager, {} as ModelRegistry);
	const prompts: AbortSignal[] = [];
	runner.setUIContext({
		...runner.getUIContext(),
		async select(_title, [deny, allow], options) {
			prompts.push(options!.signal!);
			return await approve() ? allow : deny;
		},
	}, "rpc");
	return {
		prompts,
		start: (reason: "startup" | "reload" = "startup") => runner.emit({ type: "session_start", reason }),
		shutdown: (reason: "quit" | "reload") => runner.emit({ type: "session_shutdown", reason }),
		call: (toolName = "delete_file") => runner.emitToolCall({
			type: "tool_call",
			toolCallId: "same-call",
			toolName,
			input: { path: "simulated-only" },
		}),
	};
}

test("another runner starting, reloading or loading disabled leaves a pending approval and future denials intact", async t => {
	const answer = Promise.withResolvers<boolean>();
	t.after(() => answer.resolve(false));
	const a = host([loadGuard()], () => answer.promise);
	await a.start();
	const pending = a.call();
	await setImmediate();
	assert.equal(a.prompts.length, 1);

	const b = host([loadGuard()]);
	await b.start();
	assert.equal((await b.call())?.block, true);
	await b.shutdown("reload");
	const replacement = host([loadGuard()]);
	await replacement.start("reload");
	assert.equal((await replacement.call())?.block, true);
	await replacement.shutdown("quit");

	// Simulate a disabled load without writing any preferences.
	const read = fs.readFileSync;
	const disabled = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] === join(cwd, "mpep-cache", "plugins.json")) {
			return JSON.stringify({ version: 1, enabled: { "delete-guard": false } });
		}
		return read(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(loadGuard().handlers.size, 0);
	} finally {
		disabled.mock.restore();
		syncBuiltinESMExports();
	}

	assert.equal(a.prompts[0].aborted, false);
	answer.resolve(false);
	assert.match((await pending)?.reason ?? "", /rejected by the user/);
	assert.equal((await a.call())?.block, true);
	assert.equal(a.prompts.length, 2);
});

test("duplicate factories prompt once per dispatch before and after session_start", async () => {
	const first = loadGuard();
	const last = loadGuard();
	const runner = host([first, first, last, last], () => true);
	assert.equal(await runner.call(), undefined);
	assert.equal(runner.prompts.length, 1);
	await runner.start();
	await runner.start();
	assert.equal(await runner.call(), undefined);
	assert.equal(runner.prompts.length, 2);
});

test("shutdown retires only its runner, including queued calls and late callbacks", async t => {
	const answer = Promise.withResolvers<boolean>();
	t.after(() => answer.resolve(false));
	const extension = loadGuard();
	const old = host([extension], () => answer.promise);
	const other = host([extension]);
	await old.start();
	await other.start();
	const pending = old.call();
	const queued = old.call();
	await setImmediate();
	assert.equal(old.prompts.length, 1);
	await old.shutdown("reload");
	assert.equal(old.prompts[0].aborted, true);
	answer.resolve(true);
	assert.equal((await pending)?.block, true);
	assert.equal((await queued)?.block, true);

	await old.start();
	const late = await old.call();
	assert.equal(late?.block, true);
	assert.match(late?.reason ?? "", /shut down/);
	assert.equal(await old.call("read"), undefined);
	assert.equal(old.prompts.length, 1);
	assert.equal((await other.call())?.block, true);
	assert.equal(other.prompts.length, 1);
});
