import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	getBuiltInPrompts,
	getDefaultTemplate,
	parseChristinaConfigText,
	synchronizeChristinaConfig,
} from "../../mpep/christina-mode/config.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import { resolveLaunchSettings } from "../../mpep/christina-mode/worker/launch/settings.ts";

const en = getDefaultTemplate("en");
const zh = getDefaultTemplate("zh-CN");

for (const [locale, template, other] of [["en", en, zh], ["zh-CN", zh, en]] as const) {
	test(`${locale}: creates YAML-only config, strips legacy prompt body while preserving user YAML, and loads built-in prompts`, (t) => {
		const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "christina-mode.md");
		synchronizeChristinaConfig(file, other);
		assert.equal(readFileSync(file, "utf8"), other);
		assert.equal(other.slice(other.lastIndexOf("---") + 3).trim(), "");

		const header = "\uFEFF---\r\n# My settings — do not regenerate\r\nmodel: custom/model\r\nthinking: high\r\nremind_interval_percent: 7\r\nstall_timeout_seconds: 73\r\n---\r\n";
		const setting = template.match(/^# .+\nmax_live_workers: 6\n/m)?.[0];
		assert.ok(setting);
		assert.match(setting, locale === "zh-CN" ? /正整数/ : /positive integer/);
		const migrated = header.replace(/---\r\n$/, setting.replaceAll("\n", "\r\n") + "---\r\n");
		const builtIn = getBuiltInPrompts(locale);
		writeFileSync(file, header + "\r\n<christina-mode>old single worker</christina-mode>");
		const config = synchronizeChristinaConfig(file, template, locale);
		assert.equal(config.warning, undefined);
		assert.equal(config.model, "custom/model");
		assert.equal(config.thinking, "high");
		assert.equal(config.remindIntervalPercent, 7);
		assert.equal(config.stallTimeoutSeconds, 73);
		assert.equal(config.maxLiveWorkers, 6);
		assert.match(config.christinaPrompt, /christina_worker/);
		const navigate = config.christinaPrompt.split("\n").find((line) => line.includes('"navigate"')) ?? "";
		assert.match(navigate, /entryId.*targetId.*sessionId.*expectedSessionId.*instanceId.*expectedInstanceId/);
		assert.match(config.christinaPrompt, /"tree".*entryId.*sessionId.*instanceId/);
		assert.match(config.christinaPrompt, /"unread".*consumeIds.*workerId.*nextCursor.*cursor.*nextOffset.*offset.*consumeIds/);
		assert.match(config.christinaPrompt, /不带分页参数|without pagination arguments/);
		assert.match(config.christinaPrompt, /未选中的事件仍保留|Unselected events remain unread/);
		assert.match(config.christinaPrompt, /"node".*entryId.*(?:脱敏后的工具声明|redacted tool declarations).*(?:只显示名称|names only).*nextOffset.*offset/);
		assert.match(config.christinaPrompt, /通知不保证启动新回合|notification does not guarantee a new turn/);
		assert.match(config.christinaPrompt, /"navigation_receipt".*receiptId.*"draft".*"branch_summary".*nextOffset/);
		assert.match(config.christinaPrompt, /"output".*outputId.*65,536.*nextOffset/);
		assert.doesNotMatch(config.christinaPrompt, /receiptAt|"latest"|^\s*- `"(?:draft|branch_summary)"`[:：]/m);
		assert.match(config.remindPrompt, /workerId/);
		assert.equal(config.christinaPrompt, builtIn.christinaPrompt);
		assert.equal(config.remindPrompt, builtIn.remindPrompt);
		// Only the missing field and comment are inserted; the legacy prompt body is stripped.
		assert.equal(readFileSync(file, "utf8"), migrated);

		// Re-reading an already YAML-only file does not rewrite disk bytes.
		const mtime = statSync(file).mtimeMs;
		synchronizeChristinaConfig(file, template, locale);
		assert.equal(readFileSync(file, "utf8"), migrated);
		assert.equal(statSync(file).mtimeMs, mtime);
	});
}

test("configured limits affect worker instructions while both prompts match the registered status views", () => {
	// Capture the published schema without invoking a tool or starting a worker.
	const schemas = new Map<string, unknown>();
	registerChristinaTools({
		registerTool({ name, parameters }) { schemas.set(name, parameters); },
	} as ExtensionAPI, {} as ChristinaToolsHost);
	const schema = schemas.get("christina_status") as {
		properties: { view: { anyOf: Array<{ const: string }> } };
	};
	assert.ok(schema);
	const views = schema.properties.view.anyOf.map(option => option.const).sort();
	for (const field of ["workerId", "includeTools", "treeRevision", "entryId", "nodeRevision", "receiptId", "part", "offset"]) {
		assert.ok(Object.hasOwn(schema.properties, field), `Missing christina_status parameter: ${field}`);
	}

	const raw = "---\nmax_live_workers: 12\n---\n";
	for (const locale of ["en", "zh-CN"] as const) {
		const config = parseChristinaConfigText(raw, "christina-mode.md", undefined, locale);
		assert.equal(config.warning, undefined);
		assert.equal(config.maxLiveWorkers, 12);
		const prompt = config.christinaPrompt;
		assert.match(prompt, /最多同时存活 12 个员工进程|12 worker processes/);
		assert.match(prompt, /"create".*(?:最多同时存活 12 个|12-worker limit)/);
		assert.match(prompt, /"wake".*(?:最多同时存活 12 个|12-worker limit)/);

		const section = prompt.split("**`christina_status`")[1]?.split("**`christina_control`")[0];
		assert.ok(section);
		const documented = Array.from(section.matchAll(/^\s*- `"(\w+)"`/gm), match => match[1]);
		assert.deepEqual(documented.sort(), views);
		assert.match(section, new RegExp(`共 ${views.length} 个视图|${views.length} mutually exclusive views`));
		assert.match(section, /"tree".*(?:保持 `includeTools` 不变|keep `includeTools` unchanged)/);
		assert.match(section, /"node".*nextAction.*nextOffset.*offset.*nodeRevision/);
		assert.match(section, /"abort_receipt".*workerId.*receiptId.*(?:不传|omit) `part`.*nextAction.*nextOffset.*offset/);
		assert.match(prompt, /"abort".*notDispatched.*withdrawn.*queueCleared.*promptUnconfirmed/);
	}
});

test("missing limits default silently; invalid explicit limits warn without rounding or coercion", () => {
	const parse = (field: string) => parseChristinaConfigText(`---\n${field}\n---\n`, "christina-mode.md");
	const absent = parse("model:");
	assert.equal(absent.maxLiveWorkers, 6);
	assert.equal(absent.warning, undefined);
	assert.equal(parse("max_live_workers: 1").maxLiveWorkers, 1);
	assert.equal(parse("max_live_workers: 100000").maxLiveWorkers, 100000);
	for (const value of ["0", "-2", "1.5", "true", "[3]", "invalid", "", "9007199254740992"]) {
		const config = parse(`max_live_workers: ${value}`);
		assert.equal(config.maxLiveWorkers, 6, value);
		assert.match(config.warning ?? "", /max_live_workers.*using 6/);
		assert.equal(config.christinaPrompt, absent.christinaPrompt);
	}
});

test("config migration preserves explicit keys and skips malformed YAML", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	for (const field of ['"max_live_workers": 9 # custom', "max_live_workers: 0", "model: [unfinished"]) {
		const source = `---\n${field}\n---`;
		writeFileSync(file, source);
		const config = synchronizeChristinaConfig(file, en);
		assert.equal(readFileSync(file, "utf8"), source);
		assert.equal(config.maxLiveWorkers, field.includes("# custom") ? 9 : 6);
		assert.equal(Boolean(config.warning), !field.includes("# custom"));
	}
});

test("first publication stages a complete config and cannot replace a racing editor", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	const user = "---\nmodel: racing/editor\n---\n";
	const link = fs.linkSync;
	const race = t.mock.method(fs, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
		assert.equal(target, file);
		assert.equal(existsSync(file), false);
		assert.equal(readFileSync(source, "utf8"), en);
		writeFileSync(file, user, { flag: "wx" });
		return link(source, target);
	});
	syncBuiltinESMExports();
	try {
		const config = synchronizeChristinaConfig(file, en);
		assert.equal(config.model, "racing/editor");
		assert.equal(config.warning, undefined);
		assert.equal(readFileSync(file, "utf8"), user);
		assert.deepEqual(readdirSync(dir), ["christina-mode.md"]);
	} finally {
		race.mock.restore();
		syncBuiltinESMExports();
	}
});

test("failed first publication leaves no partial config", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	const deny = t.mock.method(fs, "linkSync", () => {
		throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" });
	});
	syncBuiltinESMExports();
	try {
		assert.match(synchronizeChristinaConfig(file, en).warning ?? "", /hard links unavailable/);
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(synchronizeChristinaConfig(file, en).warning, undefined);
	assert.equal(readFileSync(file, "utf8"), en);
});

test("the YAML parser leaves colon-bearing model references intact for catalog-aware launch resolution", () => {
	const model = "provider/team/vendor/model:high";
	const config = parseChristinaConfigText(`---\nmodel: '${model}'\nthinking: 'off'\n---\n`, "christina-mode.md");
	assert.equal(config.model, model);
	assert.equal(config.thinking, "off");
	assert.deepEqual(resolveLaunchSettings(config, { thinking: "low" }, [{ provider: "provider/team", id: "vendor/model:high" }]), {
		model, provider: "provider/team", modelId: "vendor/model:high", thinking: "off",
	});
});

test("an unclosed YAML fence cannot silently erase user settings", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-config-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "christina-mode.md");
	const malformed = "---\n# user is still editing this\nmodel: my/provider\n";
	writeFileSync(file, malformed);
	assert.match(synchronizeChristinaConfig(file, en).warning ?? "", /Unclosed YAML/);
	assert.equal(readFileSync(file, "utf8"), malformed);
});

test("parses multi-value YAML lists for model and thinking, using the first entry as default", () => {
	const raw = [
		"---",
		"model:",
		"- provider/primary",
		"- provider/secondary",
		"- provider/primary",
		"thinking:",
		"  - high",
		"  - medium",
		"  - low",
		"---",
		"",
	].join("\n");
	const config = parseChristinaConfigText(raw, "christina-mode.md");
	assert.equal(config.warning, undefined);
	assert.equal(config.model, "provider/primary");
	assert.deepEqual(config.models, ["provider/primary", "provider/secondary"]);
	assert.equal(config.thinking, "high");
	assert.deepEqual(config.thinkings, ["high", "medium", "low"]);
});

test("retains backward compatibility for scalar and empty model/thinking fields and warns on invalid list entries", () => {
	const scalar = parseChristinaConfigText("---\nmodel: single/model\nthinking: low\n---\n", "christina-mode.md");
	assert.equal(scalar.warning, undefined);
	assert.equal(scalar.model, "single/model");
	assert.deepEqual(scalar.models, ["single/model"]);
	assert.equal(scalar.thinking, "low");
	assert.deepEqual(scalar.thinkings, ["low"]);

	const empty = parseChristinaConfigText("---\nmodel:\nthinking:\n---\n", "christina-mode.md");
	assert.equal(empty.warning, undefined);
	assert.equal(empty.model, undefined);
	assert.deepEqual(empty.models, []);
	assert.equal(empty.thinking, undefined);
	assert.deepEqual(empty.thinkings, []);

	const partial = parseChristinaConfigText(
		"---\nmodel:\n  - valid/one\n  - 123\nthinking:\n  - bogus\n  - medium\n  - low\n---\n",
		"christina-mode.md",
	);
	assert.deepEqual(partial.models, ["valid/one"]);
	assert.equal(partial.model, "valid/one");
	assert.deepEqual(partial.thinkings, ["medium", "low"]);
	assert.equal(partial.thinking, "medium");
	assert.match(partial.warning ?? "", /non-string model/i);
	assert.match(partial.warning ?? "", /Unsupported thinking level "bogus"/);
});

test("built-in prompts distinguish explicit worker startup and zero-worker release", () => {
	const zh = getBuiltInPrompts("zh-CN").christinaPrompt;
	assert.match(zh, /默认没有运行中的员工/);
	assert.match(zh, /存活数可以降为 0/);
	assert.doesNotMatch(zh, /自动拉起 1 号员工|至少.*保留 1 个存活员工/);

	const en = getBuiltInPrompts("en").christinaPrompt;
	assert.match(en, /no workers are running by default/);
	assert.match(en, /zero live workers/);
	assert.doesNotMatch(en, /started automatically by default|at least (?:\*\*)?1 alive worker/);
});

test("built-in prompts explain naming, asynchronous handoff, ID addressing, and default launch options", () => {
	// Check the tips in their own section without hard-coding the total number of bullets.
	const zh = getBuiltInPrompts("zh-CN").christinaPrompt;
	const zhTips = zh.match(
		/^- 员工编队与生命周期规则：\n(?:  - [^\n]+\n)+- 核心使用技巧：\n((?:  - [^\n]+\n)+)\n#### 统一 JSON 通信协议/m,
	)?.[1];
	assert.ok(zhTips, "Chinese usage tips must follow the roster rules and precede the protocol");
	assert.match(zhTips, /^  - 灵活地调度员工，[^\n]+\n  - 恰到好处地为每一个员工命名，/);
	assert.match(zhTips, /^  - .*不需要再去频繁地视察.*直接停下来.*异步通知你/m);
	assert.ok(zh.includes("（`workerId`、`name`、运行/休眠状态、当前存活数与上限）"));
	assert.match(zh, /`"create"`：.*必须传入 `name` 参数.*当前会话内不重复.*使用 `workerId` 寻址.*省略 `model` 与 `thinking` 参数.*action: "list"/);
	assert.match(zh, /`"wakeup_batch"`：.*`workerId`、`name`（如有）/);

	const en = getBuiltInPrompts("en").christinaPrompt;
	const enTips = en.match(
		/^- Worker Roster & Lifecycle Rules:\n(?:  - [^\n]+\n)+- Core Usage Tips:\n((?:  - [^\n]+\n)+)\n#### Unified JSON Communication Protocol/m,
	)?.[1];
	assert.ok(enTips, "English usage tips must follow the roster rules and precede the protocol");
	assert.match(enTips, /^  - Dispatch workers flexibly[^\n]+\n  - Name every worker thoughtfully/);
	assert.match(enTips, /^  - .*don['’]t waste context repeatedly polling.*end your turn.*notified asynchronously/m);
	assert.ok(en.includes("(`workerId`, `name`, live/released state, current alive count and limit)"));
	assert.match(en, /`"create"`:.*You must pass `name`.*unique within the current session.*strictly by `workerId`.*omit `model` and `thinking`.*action: "list"/);
	assert.match(en, /`"wakeup_batch"`:.*`workerId`, `name` \(when present\)/);
});
