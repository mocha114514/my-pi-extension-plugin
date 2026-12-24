/**
 * Configuration loader, default YAML template generator, and built-in prompts for christina-mode.
 *
 * Reads ~/.pi/agent/mpep-cache/christina-mode/christina-mode.md once per session start
 * or /reload. The on-disk file is a pure YAML configuration file owned by the user;
 * system and reminder prompts are built into the extension so they stay in sync
 * across upgrades without competing with local edits.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { getLocale, type Locale } from "../shared/i18n/index.ts";
import { configFilePath, ensureChristinaDirs } from "./paths.ts";
import { fsyncDirectoryBestEffort } from "./storage-fs.ts";

export const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const DEFAULT_MAX_LIVE_WORKERS = 6;
export const DEFAULT_REMIND_INTERVAL_PERCENT = 25;
export const DEFAULT_STALL_TIMEOUT_SECONDS = 600;

export interface ChristinaConfig {
	/** Default worker launch model (first entry of `models`, if configured). */
	model?: string;
	/** Ordered, deduplicated candidate models configured in christina-mode.md. */
	models?: string[];
	/** Default worker launch thinking level (first entry of `thinkings`, if configured). */
	thinking?: string;
	/** Ordered, deduplicated candidate thinking levels configured in christina-mode.md. */
	thinkings?: string[];
	/** Per-session process cap. Released archives do not count toward it. */
	maxLiveWorkers?: number;
	remindIntervalPercent: number;
	stallTimeoutSeconds: number;
	christinaPrompt: string;
	remindPrompt: string;
	filePath: string;
	warning?: string;
}

interface RawFrontmatter extends Record<string, unknown> {
	model?: unknown;
	thinking?: unknown;
	max_live_workers?: unknown;
	remind_interval_percent?: unknown;
	stall_timeout_seconds?: unknown;
}

function liveWorkerSetting(locale: Locale): string {
	const comment = locale === "zh-CN"
		? `# 同一会话允许同时存活的最大员工进程数量（正整数，默认 ${DEFAULT_MAX_LIVE_WORKERS}）`
		: `# Maximum live worker processes per session (positive integer, default ${DEFAULT_MAX_LIVE_WORKERS}).`;
	return `${comment}\nmax_live_workers: ${DEFAULT_MAX_LIVE_WORKERS}`;
}

const DEFAULT_ZH_CONFIG_TEMPLATE = `---
# 可选：指定后台执行员工使用的模型与思考强度；支持单个值或 YAML 列表（排在第一项的为默认启动值；留空则自动继承当前前台会话设置）
# 示例：
# model:
#   - provider/model-a
#   - provider/model-b
# thinking:
#   - high
#   - medium
#   - low
model:
thinking:
${liveWorkerSetting("zh-CN")}
# 每隔多少百分比的有效压缩窗口注入一次 <christina-mode-remind>（1~100；填 0 关闭周期提醒）
remind_interval_percent: 25
# 后台执行员工连续多少秒没有任何输出、工具执行或状态心跳时，触发一次异常检查提醒（填 0 关闭）
stall_timeout_seconds: 600
---
`;

const DEFAULT_EN_CONFIG_TEMPLATE = `---
# Optional: override the background worker's model and thinking level.
# Accepts a single value or a YAML list (the first entry is the default launch setting; leave empty to inherit from the foreground session).
# Example:
# model:
#   - provider/model-a
#   - provider/model-b
# thinking:
#   - high
#   - medium
#   - low
model:
thinking:
${liveWorkerSetting("en")}
# Inject <christina-mode-remind> every N% of the effective compaction window (1-100; 0 disables).
remind_interval_percent: 25
# Warn the foreground agent after N seconds of zero worker output/tool/heartbeat activity (0 disables).
stall_timeout_seconds: 600
---
`;

/** Select the default YAML-only config template matching MPEP's active locale. */
export function getDefaultTemplate(locale: Locale = getLocale()): string {
	return locale === "zh-CN" ? DEFAULT_ZH_CONFIG_TEMPLATE : DEFAULT_EN_CONFIG_TEMPLATE;
}

/** Return the built-in system and reminder prompts for the requested locale. */
export function getBuiltInPrompts(
	locale: Locale = getLocale(),
	maxLiveWorkers = DEFAULT_MAX_LIVE_WORKERS,
): { christinaPrompt: string; remindPrompt: string } {
	const filename = locale === "zh-CN" ? "zh-CN.md" : "en.md";
	const file = new URL(`./prompts/${filename}`, import.meta.url);

	// Match standalone section markers, keeping their names to check order and duplicates.
	// Normalize Windows checkouts to the same newlines as the original template literals.
	const sections = fs.readFileSync(file, "utf8")
		.trimStart()
		.replace(/\r\n?/g, "\n")
		.split(/^<!-- prompt:(\w+) -->[ \t]*$/m)
		.map((part) => part.trim());
	const [prefix, mainTag, main, remindTag, remind] = sections;
	if (
		prefix || sections.length !== 5 ||
		mainTag !== "main" || !main ||
		remindTag !== "remind" || !remind
	) {
		throw new Error(`Expected non-empty <!-- prompt:main --> and <!-- prompt:remind --> sections in prompts/${filename}.`);
	}

	// The two forms in {{process|processes}} refer to the configured worker limit.
	const render = (text: string) => text
		.replaceAll("{{maxLiveWorkers}}", String(maxLiveWorkers))
		.replace(/\{\{([^{}|\n]+)\|([^{}|\n]+)\}\}/g, maxLiveWorkers === 1 ? "$1" : "$2");

	return { christinaPrompt: render(main), remindPrompt: render(remind) };
}

function inferPromptLocale(template: string, explicitLocale?: Locale): Locale {
	if (explicitLocale) return explicitLocale;
	if (template === DEFAULT_ZH_CONFIG_TEMPLATE) return "zh-CN";
	if (template === DEFAULT_EN_CONFIG_TEMPLATE) return "en";
	return getLocale();
}

function parseBoundedNumber(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	if (value === undefined || value === null || value === "") return fallback;
	const num = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(num)) return fallback;
	const clamped = Math.round(num);
	if (clamped < min) return min;
	if (clamped > max) return max;
	return clamped;
}

/** Keep the exact header bytes (including BOM, comments, fence and CRLF). */
function splitHeader(text: string): { header: string; body: string } | undefined {
	const opening = /^(?:\uFEFF)?---[ \t]*(?:\r\n|[\r\n])/.exec(text);
	if (!opening) return undefined;
	const closing = /(?:^|[\r\n])---[ \t]*(?:\r\n|[\r\n]|$)/.exec(text.slice(opening[0].length));
	if (!closing) return undefined;
	const end = opening[0].length + closing.index + closing[0].length;
	return { header: text.slice(0, end), body: text.slice(end) };
}

export function loadChristinaConfig(): ChristinaConfig {
	ensureChristinaDirs();
	const locale = getLocale();
	return synchronizeChristinaConfig(configFilePath(), getDefaultTemplate(locale), locale);
}

function readOrCreateConfig(filePath: string, template: string): { source: string; raced?: boolean } {
	try {
		return { source: fs.readFileSync(filePath, "utf8") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const dir = dirname(filePath);
	const staged = join(dir, `.christina-config-${randomUUID()}.tmp`);
	const fd = fs.openSync(staged, "wx");
	try {
		// Publish complete bytes without replacing a racing initializer or editor.
		// A filesystem without hard links must not fall back to visible partial writes.
		try {
			fs.writeFileSync(fd, template, "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		try {
			fs.linkSync(staged, filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Load a concurrent editor's version without trying to migrate it in this pass.
			return { source: fs.readFileSync(filePath, "utf8"), raced: true };
		}
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync first christina config publication.");
		return { source: fs.readFileSync(filePath, "utf8") };
	} finally {
		try { fs.unlinkSync(staged); } catch { /* An unpublished file cannot change the user config. */ }
	}
}

/** Publish the entire migration together, without clobbering edits made since the read. */
function rewriteConfig(filePath: string, source: string, updated: string): void {
	const dir = dirname(filePath);
	const staged = join(dir, `.christina-config-${randomUUID()}.tmp`);
	const stat = fs.lstatSync(filePath);
	if (!stat.isFile()) throw new Error("Expected a regular configuration file.");
	const fd = fs.openSync(staged, "wx", stat.mode);
	try {
		try {
			fs.writeFileSync(fd, updated, "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		if (fs.readFileSync(filePath, "utf8") !== source) throw new Error("Configuration changed during migration.");
		fs.renameSync(staged, filePath);
		fsyncDirectoryBestEffort(dir);
	} finally {
		try { fs.unlinkSync(staged); } catch { /* Already renamed or never created. */ }
	}
}

/** Insert only the missing setting, leaving comments, quoting, BOM and fences intact. */
function addLiveWorkerSetting(header: string, locale: Locale): string {
	const nl = /\r\n|[\r\n]/.exec(header)?.[0] ?? "\n";
	const closing = header.lastIndexOf("---");
	const setting = liveWorkerSetting(locale).replaceAll("\n", nl);
	const updated = header.slice(0, closing) + setting + nl + header.slice(closing);

	// Appending a block key is not valid for every YAML style (e.g. a flow map).
	// Never publish a migration unless the new top-level key parses as intended.
	if (parseFrontmatter<RawFrontmatter>(updated).frontmatter.max_live_workers !== DEFAULT_MAX_LIVE_WORKERS) {
		throw new Error("Could not safely add max_live_workers to the YAML header.");
	}
	return updated;
}

/** Initialize the user config or migrate its header and legacy prompt body in one write. */
export function synchronizeChristinaConfig(
	filePath: string,
	template: string,
	locale?: Locale,
): ChristinaConfig {
	const resolvedLocale = inferPromptLocale(template, locale);
	try {
		const { source, raced } = readOrCreateConfig(filePath, template);
		const local = splitHeader(source);
		if (!local && /^(?:\uFEFF)?---[ \t]*(?:[\r\n]|$)/.test(source)) {
			// An unterminated header has no safe body boundary. Do not discard user settings.
			return parseChristinaConfigText(
				template,
				filePath,
				`Unclosed YAML header in ${filePath}; file left unchanged.`,
				resolvedLocale,
			);
		}
		if (!local || raced) return parseChristinaConfigText(source, filePath, undefined, resolvedLocale);

		const { fields, warning } = readConfigHeader(local.header, filePath);
		if (warning) return resolveConfig(fields, filePath, warning, resolvedLocale);

		let migrationWarning: string | undefined;
		try {
			// Even an invalid explicit value belongs to the user. Warn at load time instead of replacing it.
			const header = Object.hasOwn(fields, "max_live_workers")
				? local.header
				: addLiveWorkerSetting(local.header, resolvedLocale);
			const updated = local.body.trim() ? header : header + local.body;
			if (updated !== source) rewriteConfig(filePath, source, updated);
		} catch (error) {
			migrationWarning = `Could not migrate ${filePath}: ${(error as Error).message}`;
		}
		return resolveConfig(fields, filePath, migrationWarning, resolvedLocale);
	} catch (error) {
		return parseChristinaConfigText(
			template,
			filePath,
			`Could not synchronize ${filePath}: ${(error as Error).message}`,
			resolvedLocale,
		);
	}
}

function appendWarning(current: string | undefined, next: string | undefined): string | undefined {
	if (!next) return current;
	return current ? `${current}; ${next}` : next;
}

/**
 * Parse a frontmatter field that accepts either a single string or a YAML list of strings.
 * Preserves declaration order, trims whitespace, deduplicates entries, and reports invalid items.
 */
function parseStringOptionList(
	raw: unknown,
	fieldName: "model" | "thinking",
	filePath: string,
	validate?: (value: string) => boolean,
): { values: string[]; warning?: string } {
	if (raw === undefined || raw === null || raw === "") {
		return { values: [] };
	}

	const items = Array.isArray(raw) ? raw : [raw];
	const values: string[] = [];
	const seen = new Set<string>();
	const invalid: string[] = [];
	let hasNonString = false;

	for (const item of items) {
		if (item === undefined || item === null) continue;
		if (typeof item !== "string") {
			hasNonString = true;
			continue;
		}
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (validate && !validate(trimmed)) {
			if (!invalid.includes(trimmed)) invalid.push(trimmed);
			continue;
		}
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			values.push(trimmed);
		}
	}

	let warning: string | undefined;
	if (invalid.length > 0) {
		const quoted = invalid.map((entry) => `"${entry}"`).join(", ");
		const suffix = values.length > 0
			? "ignoring unsupported entries."
			: "inheriting foreground setting.";
		warning = appendWarning(
			warning,
			`Unsupported ${fieldName} ${invalid.length === 1 ? "level" : "levels"} ${quoted} in ${filePath}; ${suffix}`,
		);
	}
	if (hasNonString) {
		warning = appendWarning(
			warning,
			`Ignored non-string ${fieldName} entry in ${filePath}.`,
		);
	}
	return { values, warning };
}

function readConfigHeader(raw: string, filePath: string): { fields: RawFrontmatter; warning?: string } {
	try {
		const { frontmatter } = parseFrontmatter<RawFrontmatter>(raw);
		if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
			throw new Error("Expected a YAML mapping.");
		}
		return { fields: frontmatter };
	} catch (error) {
		return { fields: {}, warning: `Invalid YAML frontmatter in ${filePath}: ${(error as Error).message}` };
	}
}

export function parseChristinaConfigText(
	raw: string,
	filePath: string,
	initialWarning?: string,
	locale: Locale = getLocale(),
): ChristinaConfig {
	const { fields, warning } = readConfigHeader(raw, filePath);
	return resolveConfig(fields, filePath, initialWarning ?? warning, locale);
}

function resolveConfig(
	frontmatter: RawFrontmatter,
	filePath: string,
	warning: string | undefined,
	locale: Locale,
): ChristinaConfig {
	const parsedModels = parseStringOptionList(frontmatter.model, "model", filePath);
	warning = appendWarning(warning, parsedModels.warning);

	const parsedThinkings = parseStringOptionList(
		frontmatter.thinking,
		"thinking",
		filePath,
		(value) => THINKING_LEVELS.has(value),
	);
	warning = appendWarning(warning, parsedThinkings.warning);

	const models = parsedModels.values;
	const thinkings = parsedThinkings.values;
	const model = models[0];
	const thinking = thinkings[0];

	// A process count must be exact: never round, clamp, or coerce booleans or lists.
	let maxLiveWorkers = DEFAULT_MAX_LIVE_WORKERS;
	if (Object.hasOwn(frontmatter, "max_live_workers")) {
		const raw = frontmatter.max_live_workers;
		const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
			maxLiveWorkers = value;
		} else {
			warning = appendWarning(warning,
				`Invalid max_live_workers in ${filePath}: expected a positive integer; using ${DEFAULT_MAX_LIVE_WORKERS}.`);
		}
	}

	const remindIntervalPercent = parseBoundedNumber(
		frontmatter.remind_interval_percent,
		DEFAULT_REMIND_INTERVAL_PERCENT,
		0,
		100,
	);
	const stallTimeoutSeconds = parseBoundedNumber(
		frontmatter.stall_timeout_seconds,
		DEFAULT_STALL_TIMEOUT_SECONDS,
		0,
		86_400,
	);

	const { christinaPrompt, remindPrompt } = getBuiltInPrompts(locale, maxLiveWorkers);

	return {
		model,
		models,
		thinking,
		thinkings,
		maxLiveWorkers,
		remindIntervalPercent,
		stallTimeoutSeconds,
		christinaPrompt,
		remindPrompt,
		filePath,
		warning,
	};
}

/** Generate milestone percentages (1..100) for a configured interval. */
export function buildReminderMilestones(intervalPercent: number): number[] {
	if (!Number.isFinite(intervalPercent) || intervalPercent <= 0) return [];
	const step = Math.min(100, Math.max(1, Math.round(intervalPercent)));
	const milestones: number[] = [];
	for (let p = step; p < 100; p += step) {
		milestones.push(p);
	}
	if (step === 100) milestones.push(100);
	return milestones;
}
