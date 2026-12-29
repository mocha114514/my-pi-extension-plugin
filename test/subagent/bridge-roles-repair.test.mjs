import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { setLanguageMode } = await jiti.import("../../mpep/shared/i18n/index.ts");
const { discoverAgents, seedPresets } = await jiti.import("../../mpep/subagent/agents/catalog.ts");
const { resetPresets } = await jiti.import("../../mpep/subagent/agents/preset-files.ts");
const { rolesDir } = await jiti.import("../../mpep/subagent/storage/paths.ts");
const { RpcSubprocess } = await jiti.import("../../mpep/subagent/rpc/client.ts");
const { CHILD_CAPABILITY_NOTICE } = await jiti.import("../../mpep/subagent/extension-guard.ts");

function sandbox(t) {
	const temp = fs.mkdtempSync(join(tmpdir(), "mpep-roles-repair-"));
	const prior = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = temp;
	t.after(() => {
		if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prior;
		fs.rmSync(temp, { recursive: true, force: true });
	});
	setLanguageMode("en");
	return { dir: rolesDir(), temp };
}

test("seeding repairs missing settings without rewriting an existing role or unrelated file", t => {
	const { dir } = sandbox(t);
	seedPresets();
	const scout = join(dir, "scout.md");
	const original = fs.readFileSync(scout, "utf8");
	const reviewer = join(dir, "reviewer.md");
	const custom = join(dir, "custom.md");
	const edited = "---\nmodel: custom/reviewer\nthinking: low\nstall_timeout_seconds: 20\n---\nCustom instructions.";
	fs.writeFileSync(reviewer, edited);
	fs.writeFileSync(custom, "Unrelated file.");
	fs.unlinkSync(scout);
	const retained = [reviewer, join(dir, "worker.md"), custom];
	const oldTime = new Date("2000-01-01T00:00:00Z");
	for (const file of retained) fs.utimesSync(file, oldTime, oldTime);
	const snapshot = () => retained.map(file => {
		const { ino, mtimeNs } = fs.statSync(file, { bigint: true });
		return [ino, mtimeNs, fs.readFileSync(file, "utf8")];
	});
	const before = snapshot();
	seedPresets();
	assert.equal(fs.readFileSync(scout, "utf8"), original);
	const roles = discoverAgents();
	assert.deepEqual(roles.map(role => role.name), ["scout", "reviewer", "worker"]);
	assert.equal(roles[1].model, "custom/reviewer");
	assert.doesNotMatch(roles[1].systemPrompt, /Custom instructions/);
	assert.deepEqual(snapshot(), before);
});

test("a redirected roles directory cannot supply settings or receive writes, even on reset", t => {
	const { dir, temp } = sandbox(t);
	const other = join(temp, "other");
	fs.mkdirSync(other);
	fs.mkdirSync(join(dir, ".."), { recursive: true });
	fs.symlinkSync(other, dir, process.platform === "win32" ? "junction" : "dir");
	const settings = "---\nmodel: redirected/model\n---\n";
	fs.writeFileSync(join(other, "worker.md"), settings);
	seedPresets();
	assert.equal(discoverAgents()[2].model, undefined);
	assert.throws(() => resetPresets(true), /role settings directory/);
	assert.deepEqual(fs.readdirSync(other), ["worker.md"]);
	assert.equal(fs.readFileSync(join(other, "worker.md"), "utf8"), settings);
});

test("a guard reload invalidates readiness until the current generation confirms it", t => {
	const client = new RpcSubprocess(process.cwd(), []);
	client.alive = true;
	const token = client.capabilityToken = "guard:reload-test";
	t.mock.method(client, "kill", () => {});
	function capability(payload) {
		client.handleLine(JSON.stringify({
			type: "extension_ui_request", id: "fixture", method: "notify",
			message: `${CHILD_CAPABILITY_NOTICE}${token}:${JSON.stringify(payload)}`,
		}));
	}
	const ready = { phase: "ready", guard: "registered", bash: null };
	capability({ generation: 1, phase: "loading" });
	capability({ generation: 1, ...ready });
	assert.doesNotThrow(() => client.assertReadyCapabilities());
	capability({ generation: 2, phase: "loading" });
	assert.throws(() => client.assertReadyCapabilities(), /did not confirm/);
	capability({ generation: 2, ...ready });
	assert.doesNotThrow(() => client.assertReadyCapabilities());
});
