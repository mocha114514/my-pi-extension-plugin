import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { discoverAgents } = await jiti.import("../../mpep/subagent/agents/catalog.ts");
const { hostPackageRoot } = await jiti.import("../../mpep/subagent/startup/pi-sdk-host.ts");
const { buildSpawn } = await jiti.import("../../mpep/subagent/startup/spawn-policy.ts");

function fixture(t) {
	const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "mpep-bundled-launch-")));
	const previous = process.env.PI_CODING_AGENT_DIR;
	const argv = process.argv;
	// Identify a Pi CLI parent without actually launching it. An SDK host cannot attest CLI options.
	process.argv = [process.execPath, join(hostPackageRoot(), "dist", "bundle", "cli.js")];
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	t.after(() => {
		process.argv = argv;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	});
	const roles = discoverAgents();
	const context = {
		cwd: root,
		model: { provider: "fixture", id: "parent" },
		isProjectTrusted: () => false,
	};
	const instance = { dir: join(root, "instance"), meta: { sessionId: "fixture-session" } };
	fs.mkdirSync(instance.dir);
	const role = name => roles.find(entry => entry.name === name);
	return { role, instance, context, root };
}

function extensions(args) {
	return args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : []);
}

function checkFixedEntries(plan, expectedAsk) {
	const { args, env } = plan;
	const entries = extensions(args);
	assert.equal(entries.at(-1), env.MPEP_DELETE_GUARD_CHILD);
	assert.equal(entries.length, new Set(entries).size);
	assert.ok(args.includes("--no-extensions"));
	for (const plugin of ["compact-forewarn", "responses-ws", "responses-openai-hosted-tools", "drop-useless-reasoning-item-before-compact"]) {
		assert.ok(entries.some(entry => entry.endsWith(join(plugin, "index.ts"))), plugin);
	}
	assert.equal(entries.some(entry => entry.endsWith(join("ask", "index.ts"))), expectedAsk);
	assert.equal(Boolean(env.MPEP_ASK_CHANNEL), expectedAsk);
	assert.doesNotThrow(plan.assertCwd);
}

for (const parentCanReply of [false, true]) {
	test(`scout is read-only and can report independently of Ask (parentCanReply=${parentCanReply})`, async t => {
		const { role, instance, context, root } = fixture(t);
		const scout = { ...role("scout"), model: "custom/scout" };
		const forbidden = t.mock.fn(() => []);
		const plan = await buildSpawn(scout, instance, root, context, undefined, undefined, undefined, parentCanReply, {
			getCommands: forbidden,
			getAllTools: forbidden,
		});
		assert.equal(forbidden.mock.callCount(), 0, "Scout must not inspect the parent's MCP capabilities");
		checkFixedEntries(plan, parentCanReply);
		const { args } = plan;
		assert.equal(plan.model, "custom/scout");
		assert.equal(args[args.indexOf("--model") + 1], plan.model);
		assert.ok(args.includes("--no-mcp"));
		assert.ok(!extensions(args).some(entry => entry.startsWith("builtin:")));
		for (const plugin of ["list", "tips"]) {
			assert.ok(!extensions(args).some(entry => entry.endsWith(join(plugin, "index.ts"))));
		}
		const tools = ["read", "grep", "find", "ls", "request_compaction", "subagent_report"];
		if (parentCanReply) tools.push("ask");
		assert.deepEqual(args[args.indexOf("--tools") + 1].split(",").sort(), tools.sort());
	});
}

for (const name of ["reviewer", "worker"]) {
	test(`${name} keeps default tools and forwards the parent MCP plan before the guard`, async t => {
		const { role, instance, context, root } = fixture(t);
		const parentPi = {
			getCommands: () => [{
				name: "mcp", source: "extension", sourceInfo: { source: "builtin", path: "builtin:mcp" },
			}],
			getAllTools: () => [
				{ name: "codemode", sourceInfo: { source: "builtin", path: "builtin:codemode" } },
				{ name: "tool_search", sourceInfo: { source: "builtin", path: "builtin:tool-search" } },
			],
		};
		const agent = role(name);
		const plan = await buildSpawn(agent, instance, root, context, undefined, undefined, undefined, true, parentPi);
		checkFixedEntries(plan, true);
		const { args } = plan;
		assert.equal(plan.model, "fixture/parent");
		assert.equal(args[args.indexOf("--thinking") + 1], name === "reviewer" ? "high" : "medium");
		assert.ok(!args.includes("--tools") && !args.includes("--exclude-tools"));
		const entries = extensions(args);
		for (const plugin of ["list", "tips"]) {
			assert.ok(entries.some(entry => entry.endsWith(join(plugin, "index.ts"))));
		}
		assert.deepEqual(entries.filter(entry => entry.startsWith("builtin:")).sort(), [
			"builtin:codemode", "builtin:mcp", "builtin:tool-search",
		]);
		assert.ok(!args.includes("--no-mcp"));
		const prompt = args[args.indexOf("--append-system-prompt") + 1];
		assert.ok(!args.includes("--system-prompt"));
		assert.equal(fs.readFileSync(prompt, "utf8"), agent.systemPrompt);
		assert.deepEqual(fs.readdirSync(instance.dir).sort(), [basename(plan.env.MPEP_DELETE_GUARD_CHILD), "prompt.md"].sort());
	});
}

test("a restricted parent forwards its tool limits and disables MCP exactly once", async t => {
	const { role, instance, context, root } = fixture(t);
	process.argv.push("--no-mcp", "--exclude-tools", "bash");
	const plan = await buildSpawn(role("worker"), instance, root, context);
	const { args } = plan;
	assert.equal(args.filter(arg => arg === "--no-mcp").length, 1);
	assert.equal(args[args.indexOf("--exclude-tools") + 1], "bash");
	assert.ok(!extensions(args).some(entry => entry.startsWith("builtin:")));
});

test("launch revalidates inherited trust and the managed prompt before spawning", async t => {
	const { role, instance, context, root } = fixture(t);
	let trusted = true;
	context.isProjectTrusted = () => trusted;
	const plan = await buildSpawn(role("scout"), instance, root, context);
	if (plan.args.includes("--approve")) {
		trusted = false;
		assert.throws(plan.assertCwd, /trust changed/);
		trusted = true;
	}
	fs.appendFileSync(join(instance.dir, "prompt.md"), "Unexpected change");
	assert.throws(plan.assertCwd, /startup prompt changed/);
});

test("a cancelled dispatch or an unknown role cannot create launch artifacts", async t => {
	const { role, instance, context, root } = fixture(t);
	const cancelled = AbortSignal.abort(new Error("Retired dispatch"));
	await assert.rejects(buildSpawn(role("worker"), instance, root, context, undefined, undefined, cancelled), /Retired dispatch/);
	await assert.rejects(buildSpawn({ ...role("worker"), name: "external" }, instance, root, context), /Unknown subagent role/);
	assert.deepEqual(fs.readdirSync(instance.dir), []);
});
