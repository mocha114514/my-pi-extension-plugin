import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { buildInheritedMcpPlan } = await jiti.import("../../mpep/subagent/mcp/inherit.ts");

const native = ["builtin:codemode", "builtin:tool-search", "builtin:mcp"];
const disabled = { args: ["--no-mcp"], extensions: [] };

function builtin(name, path) {
	return { name, sourceInfo: { source: "builtin", path } };
}

function parent({
	commands = [{ ...builtin("mcp", "builtin:mcp"), source: "extension" }],
	tools = [builtin("codemode", "builtin:codemode"), builtin("tool_search", "builtin:tool-search")],
} = {}) {
	return { getCommands: () => commands, getAllTools: () => tools };
}

test("the plan selects only attested Pi factories, never server names or arbitrary extensions", () => {
	const pi = parent();
	assert.deepEqual(buildInheritedMcpPlan(pi, ["-e", "./role.ts", "-e", "builtin:llama.cpp"]), {
		args: [], extensions: native,
	});
	assert.deepEqual(buildInheritedMcpPlan(pi, ["--no-extensions"]), disabled);
	assert.deepEqual(buildInheritedMcpPlan(pi, ["-ne", "-e", "builtin:codemode"]), disabled);
	assert.deepEqual(buildInheritedMcpPlan(pi, [
		"-ne", "-e", "builtin:mcp", "--extension", "builtin:tool-search", "-e", "builtin:mcp", "-e", "npm:fixture",
	]), { args: [], extensions: ["builtin:tool-search", "builtin:mcp"] });
	assert.deepEqual(buildInheritedMcpPlan(pi, ["--no-mcp", "-e", "builtin:mcp"]), disabled);
});

test("the parent's disabled, replaced or missing native registrations cannot be re-enabled", () => {
	const impostor = { name: "mcp", source: "extension", sourceInfo: { source: "local", path: "builtin:mcp" } };
	for (const commands of [
		[],
		[impostor],
		[{ ...builtin("mcp", "builtin:mcp"), source: "prompt" }],
		[{ ...builtin("mcp", "builtin:other"), source: "extension" }],
	]) {
		const pi = parent({ commands, tools: [builtin("mcp__fixture__tool", "builtin:mcp")] });
		assert.deepEqual(buildInheritedMcpPlan(pi, ["-e", "builtin:mcp"]), disabled);
	}
	const pi = parent({ tools: [
		builtin("codemode", "builtin:other"),
		builtin("tool_search", "builtin:tool-search"),
		builtin("not_codemode", "builtin:codemode"),
	] });
	assert.deepEqual(buildInheritedMcpPlan(pi, []), { args: [], extensions: ["builtin:tool-search", "builtin:mcp"] });
	assert.deepEqual(buildInheritedMcpPlan(undefined, []), disabled);
	assert.deepEqual(buildInheritedMcpPlan({ ...pi, getAllTools() { throw new Error("stale"); } }, []), disabled);
});

test("Pi parses the parent's effective tool restrictions even when MCP is off", () => {
	const plan = buildInheritedMcpPlan(parent(), [
		"-nt", "-nbt", "--tools", "write", "-t", "read, mcp__docs__*",
		"--exclude-tools", "edit", "-xt", "bash, mcp__docs__remove", "--no-mcp",
	]);
	assert.deepEqual(plan, {
		args: [
			"--no-mcp", "--no-tools", "--no-builtin-tools",
			"--tools", "read,mcp__docs__*", "--exclude-tools", "bash,mcp__docs__remove",
		],
		extensions: [],
	});
	// Disabling tools is not disabling the MCP extension: Pi applies the tool policy itself.
	assert.deepEqual(buildInheritedMcpPlan(parent({ tools: [] }), ["--no-tools"]), {
		args: ["--no-tools"], extensions: ["builtin:mcp"],
	});
	assert.deepEqual(
		buildInheritedMcpPlan(parent(), ["--tools", "", "--exclude-tools", "*"]).args,
		["--tools", "", "--exclude-tools", "*"],
	);
	assert.deepEqual(buildInheritedMcpPlan(parent(), ["-t", "+read,-codemode"]).args, ["--tools", "+read,-codemode"]);
	assert.throws(() => buildInheritedMcpPlan(parent(), ["-t", "read,-bash"]), /invalid Pi startup options/);
});

test("only Pi options count; prompt text, other option values and credentials are never forwarded", () => {
	const argv = Object.freeze([
		"--system-prompt", "--no-mcp", "--name", "-ne", "--api-key", "fake-key",
		"--agent-dir", "-nt", "--session", "fake-session", "--approve", "--custom", "fake-value",
		"--exclude-tools", "mcp__private__*", "--", "--no-mcp", "--tools", "write",
	]);
	assert.deepEqual(buildInheritedMcpPlan(parent(), argv), {
		args: ["--exclude-tools", "mcp__private__*"], extensions: native,
	});
	assert.deepEqual(buildInheritedMcpPlan(parent(), ["-xt", " --agent-dir "]).args,
		["--exclude-tools", "--agent-dir,"]);
});

test("default argv belongs only to a verified Pi host, including the RPC entry", t => {
	const previous = process.argv;
	t.after(() => { process.argv = previous; });
	process.argv = [process.execPath, fileURLToPath(import.meta.url), "-t", "write"];
	assert.deepEqual(buildInheritedMcpPlan(parent()), disabled);
	process.argv = [process.execPath, fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry")), "-xt", "edit"];
	assert.deepEqual(buildInheritedMcpPlan(parent()), { args: ["--exclude-tools", "edit"], extensions: native });
});
