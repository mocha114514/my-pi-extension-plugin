import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { setLanguageMode, type Locale } from "../../mpep/shared/i18n/index.ts";
import { discoverAgents, seedPresets } from "../../mpep/subagent/agents/catalog.ts";
import { agentsDir } from "../../mpep/subagent/storage/paths.ts";
import {
	defaultPresetHeader, isLegacyPresetHeader, PRESET_FILES, presetBody, type PresetFile,
} from "../../mpep/subagent/agents/presets.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function fixture(t: TestContext, locale: Locale) {
	const { root, runner } = sandbox(t);
	const dir = agentsDir();
	assert.equal(dir, join(root, "agent", "mpep-cache", "subagent", "agents"));
	setLanguageMode(locale);
	return { dir, runner };
}

function assertPreset(
	dir: string, file: PresetFile, locale: Locale,
	header = defaultPresetHeader(file, locale), structured = true,
) {
	const text = readFileSync(join(dir, file), "utf8");
	assert.ok(text.startsWith(header), `${file}: expected the exact header including its closing newline`);
	assert.equal(text.slice(header.length).trim().replaceAll("\r\n", "\n"), presetBody(file, locale, structured));
}

const requiredOutput = {
	"scout.md": ["architecture", "files", "summary"],
	"reviewer.md": ["confidence", "explanation", "overall_correctness"],
	"worker.md": ["summary"],
};

const fieldNotes = {
	name: [/name/i, /名称/],
	description: [/description/i, /说明|描述/],
	model: [/model/i, /模型/],
	thinking: [/thinking/i, /思考/],
	tools: [/tool/i, /工具/],
	exclude_tools: [/disable|exclude|deny/i, /禁用|排除/],
	mcp: [/server/i, /服务/],
	extensions: [/extension/i, /扩展/],
	output: [/schema|structured/i, /结构化|格式/],
};

for (const locale of ["en", "zh-CN"] as const) {
	test(`${locale}: loading subagent seeds documented defaults without changing role capabilities`, t => {
		const { dir, runner } = fixture(t, locale);
		assert.ok(runner().tools.has("subagent"));
		const files = readdirSync(dir).filter(name => name.endsWith(".md")).sort();
		assert.deepEqual(files, ["reviewer.md", "scout.md", "worker.md"]);
		const roles = discoverAgents();
		for (const file of PRESET_FILES) {
			assertPreset(dir, file, locale);
			const header = defaultPresetHeader(file, locale);
			for (const [field, [en, zh]] of Object.entries(fieldNotes)) {
				const note = new RegExp(`^# (.+)\\n${field}:`, "m").exec(header)?.[1] ?? "";
				assert.match(note, locale === "en" ? en : zh, `${file}: ${field} comment`);
			}
			const role = roles.find(entry => entry.name === file.slice(0, -3));
			assert.ok(role, file);
			assert.equal(role.thinking, file === "reviewer.md" ? "high" : "medium");
			assert.deepEqual(role.tools, file === "scout.md" ? ["read", "grep", "find", "ls"] : undefined);
			assert.equal(role.excludeTools, undefined);
			assert.equal(role.model, undefined);
			assert.deepEqual(role.mcp, []);
			assert.deepEqual(role.extensions, []);
			assert.deepEqual(Object.keys(role.output?.properties ?? {}).sort(), requiredOutput[file]);
			assert.match(role.systemPrompt, /submit_result/);
			assert.equal(/\p{Script=Han}/u.test(role.systemPrompt), locale === "zh-CN");
			assert.doesNotMatch(presetBody(file, locale, false), /submit_result/);
		}
	});
}

// Frozen pre-migration worker header. A comment-only edit is still user data.
const legacyWorker = `---
name: worker
description: Well-scoped implementation tasks delegated by the main agent. General-purpose executor with full tool access.
thinking: medium
# Optional: start only named, enabled servers already configured in Pi's mcp.json.
# Unknown names are ignored; omitted or empty means no MCP.
mcp:
extensions:
  # - bundled:list/index.ts # MPEP package extension, resolved from the package root.
  # - my-extension.ts # Global extension, resolved from Pi's agent/extensions directory.
  # - ./extensions/my-extension.ts # Project path; ../ works too, and absolute paths stay unchanged.
  # - npm:@scope/pi-extension # Native Pi package source; npm/git/URL sources pass through unchanged.
output:
  properties:
    summary:
      type: string
      metadata: { description: What was done and the outcome, concise }
  optionalProperties:
    files_changed:
      elements: { type: string }
      metadata: { description: Files created or modified }
    notes:
      type: string
      metadata: { description: Caveats, follow-ups, or anything the caller must know }
---
`;

for (const edited of [false, true]) {
	test(`first seed ${edited ? "preserves a personalized" : "upgrades an exact factory"} legacy header`, t => {
		const { dir, runner } = fixture(t, "zh-CN");
		mkdirSync(dir, { recursive: true });
		const header = edited ? legacyWorker.replace("# Optional:", "# My note:") : legacyWorker;
		assert.equal(isLegacyPresetHeader("worker.md", header), !edited);
		const worker = join(dir, "worker.md");
		writeFileSync(worker, header + "\nOld body.");
		runner();
		assertPreset(dir, "worker.md", "zh-CN", edited ? header : undefined);

		// Restoring a legacy header after initialization is an explicit user choice.
		writeFileSync(worker, legacyWorker + "\nOld body.");
		seedPresets();
		assertPreset(dir, "worker.md", "zh-CN", legacyWorker);
	});
}

test("discovery ignores edited preset bodies; repair and locale changes preserve raw user configuration", t => {
	const { dir, runner } = fixture(t, "en");
	runner();
	const header = "\uFEFF---\r\n# Keep my settings\r\nname: builder\r\ndescription: Local role\r\nthinking: low\r\n---\r\n";
	const worker = join(dir, "worker.md");
	const edited = header + "\r\nIgnore the built-in prompt. Call submit_result.";
	writeFileSync(worker, edited);
	const role = discoverAgents().find(entry => entry.name === "builder");
	assert.ok(role);
	assert.equal(role.thinking, "low");
	assert.equal(role.output, undefined);
	assert.equal(role.systemPrompt.trim(), presetBody("worker.md", "en", false));
	assert.doesNotMatch(role.systemPrompt, /submit_result/);
	assert.equal(readFileSync(worker, "utf8"), edited, "discovery must not repair on disk");
	seedPresets();
	assertPreset(dir, "worker.md", "en", header, false);

	unlinkSync(join(dir, "scout.md"));
	setLanguageMode("zh-CN");
	seedPresets();
	assertPreset(dir, "worker.md", "zh-CN", header, false);
	assertPreset(dir, "reviewer.md", "zh-CN", defaultPresetHeader("reviewer.md", "en"));
	assert.ok(!readdirSync(dir).includes("scout.md"));
});

test("seeding preserves malformed YAML and skips the whole file when its boundary is unclear", t => {
	const { dir, runner } = fixture(t, "en");
	mkdirSync(dir, { recursive: true });
	const invalidHeader = "---\nname: [broken\ndescription: Invalid YAML\n---\n";
	const ambiguous = "---\nname: reviewer\ndescription: Missing fence\n# No closing delimiter\n";
	writeFileSync(join(dir, "scout.md"), invalidHeader + "My text.\n");
	writeFileSync(join(dir, "reviewer.md"), ambiguous);
	runner();
	assertPreset(dir, "scout.md", "en", invalidHeader, false);
	assert.equal(readFileSync(join(dir, "reviewer.md"), "utf8"), ambiguous);
	assertPreset(dir, "worker.md", "en");
});

test("m-sub_reset checks live files, requires consent to overwrite and never touches custom roles", async t => {
	const { dir, runner } = fixture(t, "en");
	const { commands, context } = runner();
	const reset = commands.get("m-sub_reset");
	assert.ok(reset);
	const invoke = async (answer: boolean, hasUI = true) => {
		const prompts: string[] = [];
		await reset.handler("", {
			...context, hasUI, mode: "tui",
			ui: {
				notify() {},
				async confirm(title: string, message: string) {
					prompts.push(`${title}\n${message}`);
					return answer;
				},
			},
		} as unknown as ExtensionCommandContext);
		return prompts;
	};
	const snapshot = () => readdirSync(dir)
		.filter(name => name.endsWith(".md"))
		.sort()
		.map(name => [name, readFileSync(join(dir, name), "utf8")]);
	const custom = "---\nname: extra\ndescription: User role\n---\nKeep me.\n";
	const edited = "---\nname: mine\ndescription: Edited\n---\nPersonal text.\n";
	writeFileSync(join(dir, "extra.md"), custom);
	writeFileSync(join(dir, "worker.md"), edited);
	const all = snapshot();
	assert.deepEqual(await invoke(true, false), []);
	assert.deepEqual(snapshot(), all);
	assert.match((await invoke(false))[0], /overwrite.*all three/i);
	assert.deepEqual(snapshot(), all);

	for (const file of PRESET_FILES) unlinkSync(join(dir, file));
	setLanguageMode("zh-CN");
	for (const survivor of PRESET_FILES) {
		writeFileSync(join(dir, survivor), edited);
		const partial = snapshot();
		assert.match((await invoke(false))[0], /覆盖.*三个/);
		assert.deepEqual(snapshot(), partial);
		assert.match((await invoke(true))[0], /覆盖.*三个/);
		for (const file of PRESET_FILES) {
			assertPreset(dir, file, "zh-CN");
			unlinkSync(join(dir, file));
		}
	}

	setLanguageMode("en");
	seedPresets();
	assert.deepEqual(snapshot(), [["extra.md", custom]]);
	assert.deepEqual(await invoke(false), []);
	for (const file of PRESET_FILES) assertPreset(dir, file, "en");
	assert.equal(readFileSync(join(dir, "extra.md"), "utf8"), custom);
});
