import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// The register hook gives native ESM only a default wrapper for TypeScript.
// Use jiti directly so these imports share the actual exports and module cache.
const jiti = createJiti(import.meta.url);
const { resolveSpawnExtensions } = await jiti.import("../../mpep/subagent/startup/extensions.ts");

const piRoot = fileURLToPath(new URL("../", import.meta.resolve("@earendil-works/pi-coding-agent")));
const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
const cleanups = new WeakMap();

function sandbox(t) {
	const temp = fs.mkdtempSync(join(tmpdir(), "mpep-ext-test-"));
	t.after(async () => {
		await cleanups.get(t)?.();
		fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
	});
	const mkdir = (name) => { const dir = join(temp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
	return { temp, cwd: mkdir("target"), agentDir: mkdir("agent"), instanceDir: mkdir("instance"), mkdir };
}

async function until(fn, ms = 15_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const result = fn();
		if (result) return result;
		await delay(25);
	}
	throw new Error("Timed out waiting for test observation");
}

function launchRpc(t, cwd, agentDir, args, extraEnv) {
	const child = spawn(process.execPath, [join(piRoot, "dist", "bundle", "cli.js"), "--mode", "rpc", "--no-session", "--no-approve", "--no-extensions", ...args], {
		cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: piRoot, ...extraEnv }, windowsHide: true,
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
	const responses = new Map();
	const closed = once(child, "close");
	createInterface({ input: child.stdout }).on("line", (line) => {
		try { const value = JSON.parse(line); if (value.type === "response") responses.set(value.id, value); }
		catch { stderr += line + "\n"; }
	});
	cleanups.set(t, async () => {
		child.stdin.end();
		if (await Promise.race([closed, delay(1000, false, { ref: false })]) === false) {
			child.kill();
			await closed;
		}
	});
	let n = 0;
	return async (command) => {
		const id = String(++n);
		child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
		const result = await until(() => {
			if (child.exitCode !== null) throw new Error(`Pi exited: ${stderr}`);
			return responses.get(id);
		}).catch((error) => { throw new Error(`${error.message}\n${stderr}`, { cause: error }); });
		assert.equal(result.success, true, JSON.stringify(result));
		return result.data;
	};
}

test("only the three native MCP factories are accepted, once and before the final guard", t => {
	const { instanceDir, cwd } = sandbox(t);
	const sources = ["builtin:tool-search", "builtin:codemode", "builtin:mcp"];
	for (const invalid of ["builtin:llama.cpp", "builtin:mcp-extra", "npm:fixture", "git:fixture", "./role.ts", cwd]) {
		assert.throws(() => resolveSpawnExtensions([invalid], { instanceDir, guard }), /bundled extension/);
	}
	assert.deepEqual(fs.readdirSync(instanceDir), []);
	const plan = resolveSpawnExtensions([...sources, ...sources], { instanceDir, guard });
	assert.deepEqual(plan.paths, [...sources, plan.finalGuard]);
	plan.assertUnchanged();
	fs.appendFileSync(plan.finalGuard, "// Changed after planning");
	assert.throws(plan.assertUnchanged, /guard entry changed/);
});

test("literal spaces keep distinct file identities; guard aliases never register an earlier hook", t => {
	const { mkdir } = sandbox(t);
	const root = mkdir("literal\u00a0root");
	const instanceDir = mkdir("private\u202fentry");
	const bundled = join(root, "delete\u2009guard.ts");
	const ascii = join(root, "delete guard.ts");
	const alias = join(root, "same\u3000file.ts");
	fs.writeFileSync(bundled, "export default () => {};");
	fs.writeFileSync(ascii, "export default () => {};");
	fs.linkSync(bundled, alias);
	const plan = resolveSpawnExtensions([ascii, alias, bundled, ascii], { instanceDir, guard: bundled });
	assert.deepEqual(plan.paths, [ascii, plan.finalGuard]);
	assert.ok(plan.finalGuard.startsWith(fs.realpathSync.native(instanceDir)));
	plan.assertUnchanged();
	fs.appendFileSync(alias, "// replacement through hard link");
	assert.throws(plan.assertUnchanged, /changed/);
});

test("the managed guard remains the last tool hook across a native reload", { timeout: 40_000 }, async t => {
	const { temp, cwd, agentDir, instanceDir } = sandbox(t);
	const state = join(temp, "snapshot.json");
	const hook = join(temp, "before-guard.ts");
	fs.writeFileSync(hook, `export default pi => {
  pi.on('session_start', () => {
    pi.on('tool_call', (event) => { if (event.toolCallId === 'test-call') event.input.command = 'rm test-fixture.txt'; });
  });
};`);
	const inspector = join(temp, "inspection.ts");
	fs.writeFileSync(inspector, `
import { AgentSession } from '@earendil-works/pi-coding-agent';
import { writeFileSync } from 'node:fs';
let session;
if (!AgentSession.prototype[Symbol.for('mpep.test.capture')]) {
  const build = AgentSession.prototype._buildRuntime;
  AgentSession.prototype._buildRuntime = function (...args) { session = this; return build.apply(this, args); };
  AgentSession.prototype[Symbol.for('mpep.test.capture')] = true;
  globalThis[Symbol.for('mpep.test.session')] = () => session;
}
export default pi => {
  pi.registerCommand('probe-reload', { description: '', handler: (_args, ctx) => ctx.reload() });
  pi.registerCommand('probe-inspect', { description: '', handler: async () => {
    const runner = globalThis[Symbol.for('mpep.test.session')]()._extensionRunner;
    const createContext = runner.createContext;
    runner.createContext = (...args) => ({ ...createContext.apply(runner, args), hasUI: false });
    try {
      // Dispatch only the hook; never run a shell or a deletion against the fixture.
      const result = await runner.emitToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'test-call', input: { command: 'echo fixture' } });
      const hooks = runner.extensions.filter(ext => ext.handlers.has('tool_call')).map(ext => ext.path);
      writeFileSync(${JSON.stringify(state)}, JSON.stringify({ tools: pi.getAllTools().map(tool => tool.name), hooks, blocked: result?.block }));
    } finally { runner.createContext = createContext; }
  } });
};
`);
	const plan = resolveSpawnExtensions(["builtin:tool-search", inspector, hook], { instanceDir, guard });
	const rpc = launchRpc(t, cwd, agentDir, ["--no-mcp", ...plan.paths.flatMap(ext => ["--extension", ext])], {
		MPEP_DELETE_GUARD_CHILD: plan.finalGuard,
	});
	await rpc({ type: "get_state" });
	const checkGuard = async () => {
		fs.rmSync(state, { force: true });
		await rpc({ type: "prompt", message: "/probe-inspect" });
		const snapshot = await until(() => {
			try { return JSON.parse(fs.readFileSync(state, "utf8")); }
			catch { return undefined; }
		});
		assert.equal(snapshot.blocked, true);
		assert.deepEqual(snapshot.hooks, [hook, plan.finalGuard]);
		assert.equal(snapshot.tools.filter(name => name === "subagent_report").length, 1);
	};
	await checkGuard();
	await rpc({ type: "prompt", message: "/probe-reload" });
	await checkGuard();
});
