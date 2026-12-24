/**
 * Agent definition discovery.
 *
 * Agents are Markdown files with YAML frontmatter in mpep-cache/subagent/agents/.
 * Frontmatter configures the spawned Pi process. The appended prompt comes from
 * the localized template for preset filenames and from the file for custom roles.
 * Neither replaces Pi's default system prompt.
 *
 * Supported frontmatter fields:
 *   name          (required) agent handle used by the main agent
 *   description   (required) one-liner shown to the main agent for selection
 *   model         model pattern, e.g. "anthropic/claude-haiku-4-5"; inherits the
 *                 dispatching session's model when omitted
 *   thinking      off|minimal|low|medium|high|xhigh|max; inherits when omitted
 *   tools         tool allowlist, or initial +name/-name modifiers on supported Pi hosts
 *   exclude_tools hard denylist, applied independently of `tools`
 *   mcp           MCP server names from Pi's mcp.json (array or comma string).
 *                 Only configured, enabled servers connect; unknown names are ignored.
 *                 Omitted or empty means no MCP. Existing config is never changed.
 *   extensions    extra extension sources (YAML array), added after internal role
 *                 defaults. bundled: paths resolve from the MPEP package; bare
 *                 paths from Pi's global agent/extensions; ./ and ../ from the
 *                 dispatch cwd; absolute paths stay unchanged; native npm/git/URL
 *                 sources are expanded through Pi's package resolver. builtin:<name> selects
 *                 a Pi factory; MCP connections still require the role's mcp list. Discovery
 *                 stays disabled (--no-extensions); each plugin keeps its own guards.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { getLocale } from "../../shared/i18n/index.ts";
import { normalizeMcpNames } from "../mcp/policy.ts";
import { agentsDir } from "../storage/paths.ts";
import { PRESET_FILES, presetBody } from "./presets.ts";
import { isOutputSchema, type OutputSchemaNode } from "./output-schema.ts";

export { hasPresetFiles, resetPresets, seedPresets } from "./preset-files.ts";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	excludeTools?: string[];
	model?: string;
	thinking?: string;
	extensions: string[];
	mcp: string[];
	/** Structured-output contract; when set the child must submit via submit_result. */
	output?: OutputSchemaNode;
	systemPrompt: string;
	filePath: string;
}

/** `parseFrontmatter` yields real YAML values, so validate every field. */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	exclude_tools?: unknown;
	model?: unknown;
	thinking?: unknown;
	extensions?: unknown;
	mcp?: unknown;
	output?: unknown;
};

export const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Accept both `tools: read, bash` and `tools: [read, bash]`. Absent or
 * wrong-typed values yield undefined (no restriction); an explicitly empty
 * list stays an empty list (restrict to nothing but mandatory channels).
 */
function parseStringList(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) && typeof value !== "string") return undefined;
	const raw = Array.isArray(value) ? value : value.split(",");
	return raw
		.filter((v): v is string => typeof v === "string")
		.map((v) => v.trim())
		.filter(Boolean);
}

/** Match Pi's comma splitting for both a frontmatter string and each array item. */
export function normalizeCliToolList(entries: readonly string[]): string[] {
	return entries.flatMap((entry) => entry.split(","))
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function loadAgentFile(filePath: string): AgentConfig | undefined {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}

	// Malformed YAML in one user-editable file must not abort the whole scan.
	let parsed: ReturnType<typeof parseFrontmatter<AgentFrontmatter>>;
	try {
		parsed = parseFrontmatter<AgentFrontmatter>(content);
	} catch {
		return undefined;
	}
	const { frontmatter, body } = parsed;
	if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
		return undefined;
	}

	// Only an absent output field opts out of structured delivery. An invalid declared
	// contract makes this agent unavailable rather than silently dispatching without it.
	const output = frontmatter.output;
	if (output !== undefined && !isOutputSchema(output)) return undefined;

	const thinking =
		typeof frontmatter.thinking === "string" && THINKING_LEVELS.has(frontmatter.thinking)
			? frontmatter.thinking
			: undefined;

	// Only the filename identifies a preset. Its editable name may change or collide
	// with a custom role. Never dispatch a disk edit to an official prompt, even
	// when the file was changed after the last sync or could not be rewritten.
	const fileName = path.basename(filePath);
	const preset = PRESET_FILES.find(file => file === fileName);
	const tools = parseStringList(frontmatter.tools);
	const excludeTools = parseStringList(frontmatter.exclude_tools);
	return {
		name: frontmatter.name,
		description: frontmatter.description,
		tools: tools && normalizeCliToolList(tools),
		excludeTools: excludeTools && normalizeCliToolList(excludeTools),
		model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
		thinking,
		extensions: parseStringList(frontmatter.extensions) ?? [],
		mcp: normalizeMcpNames(parseStringList(frontmatter.mcp)),
		output,
		systemPrompt: preset ? presetBody(preset, getLocale(), output !== undefined) : body,
		filePath,
	};
}

/** Fresh scan on every call: agents can be edited mid-session. */
export function discoverAgents(): AgentConfig[] {
	const dir = agentsDir();
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const agents: AgentConfig[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const agent = loadAgentFile(path.join(dir, entry.name));
		if (agent) agents.push(agent);
	}
	return agents;
}
