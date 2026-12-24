import { createHash } from "node:crypto";
import type { Locale } from "../../shared/i18n/index.ts";

export const PRESET_FILES = ["scout.md", "reviewer.md", "worker.md"] as const;
export type PresetFile = (typeof PRESET_FILES)[number];

// Frozen from agents.ts at 88594262. Hash the UTF-8 header from the opening
// fence through the LF after the closing fence. Never normalize user edits or
// derive these fingerprints from the evolving defaults below.
const LEGACY_HEADER_SHA256: Record<PresetFile, string> = {
	"scout.md": "fd83abd09c66e324329f012734754d72d0d858a2713211c0b3951afb3f282e0c",
	"reviewer.md": "161bc8d35a9d6a24abcfe310e8707adbf64391460fbcf5cccd7a40f4eaa2e754",
	"worker.md": "42c157063d432702bd3272bc91f8905c3b7964c08594746b64a41bc366eacebc",
};

export function isLegacyPresetHeader(file: PresetFile, rawHeader: string): boolean {
	return createHash("sha256").update(rawHeader, "utf8").digest("hex") === LEGACY_HEADER_SHA256[file];
}

interface PresetDefaults {
	name: string;
	description: string;
	thinking: string;
	tools: string;
	schema: string;
}

// Configuration values are shared across locales. Each schema starts with
// the newline after "output:" and keeps the original nested YAML intact.
const DEFAULTS: Record<PresetFile, PresetDefaults> = {
	"scout.md": {
		name: "scout",
		description: "Exploratory codebase research, rapid code analysis, and broad pattern searches. Fast read-only scout returning compressed context for handoff.",
		thinking: "medium",
		tools: "read, grep, find, ls",
		schema: `
  properties:
    summary:
      type: string
      metadata: { description: Brief summary of findings and conclusions }
    files:
      elements:
        properties:
          path:
            type: string
            metadata: { description: Project-relative path, optionally suffixed with line ranges like :12-34 }
          description:
            type: string
            metadata: { description: What is relevant in this file and why }
      metadata: { description: Files examined, with the relevant code references }
    architecture:
      type: string
      metadata: { description: Brief explanation of how the pieces connect }
  optionalProperties:
    report:
      type: string
      metadata: { description: Full markdown deliverable when the task asks for a report/table/audit; omit for quick lookups }`,
	},
	"reviewer.md": {
		name: "reviewer",
		description: "Evidence-backed code review of a patch or diff before merge, or a scoped audit of existing code when explicitly requested.",
		thinking: "high",
		tools: "",
		schema: `
  properties:
    overall_correctness:
      enum: [correct, incorrect]
      metadata: { description: Whether the reviewed change or audit scope is free of correctness blockers }
    explanation:
      type: string
      metadata: { description: Plain-text verdict summary, 1-3 sentences }
    confidence:
      type: number
      metadata: { description: Verdict confidence, 0.0-1.0 }
  optionalProperties:
    findings:
      elements:
        properties:
          title:
            type: string
            metadata: { description: Imperative, <=80 chars }
          body:
            type: string
            metadata: { description: One paragraph explaining the defect, trigger, and impact }
          priority:
            type: number
            metadata: { description: P0 blocks release, P1 fix next cycle, P2 fix eventually, P3 nice to have }
          confidence:
            type: number
            metadata: { description: Confidence it is a real bug, 0.0-1.0 }
          file_path:
            type: string
          line_start:
            type: number
          line_end:
            type: number
            metadata: { description: Focused source range (at most 10 lines) overlapping the change in diff mode or the defect in audit mode }
      metadata: { description: Evidence-backed findings in the selected review scope; omit when none }`,
	},
	"worker.md": {
		name: "worker",
		description: "Well-scoped implementation tasks delegated by the main agent. General-purpose executor with full tool access.",
		thinking: "medium",
		tools: "",
		schema: `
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
      metadata: { description: Caveats, follow-ups, or anything the caller must know }`,
	},
};

const HEADER_COMMENTS = {
	en: {
		name: "Required role name used to dispatch tasks.",
		description: "Required description that helps the main agent choose a role.",
		model: "Model pattern (provider/model). Leave blank to inherit the main agent's model.",
		thinking: "Thinking level: off, minimal, low, medium, high, xhigh, max. Leave blank to inherit.",
		tools: "Tool allowlist or +name/-name modifiers on supported hosts. Leave blank for defaults.",
		exclude_tools: "Always disable these tools, even if allowed above.",
		mcp: "Enabled server names from Pi's mcp.json. Unknown names are ignored; blank disables MCP.",
		extensions: "Extra extensions to load. Uncomment examples as needed.",
		bundled: "MPEP package extension, resolved from the package root.",
		global: "Global extension, resolved from Pi's agent/extensions directory.",
		project: "Project path; ../ works too, and absolute paths stay unchanged.",
		package: "Native Pi package source; npm/git/URL sources pass through unchanged.",
		output: "Structured result schema. Remove the entire output field for a plain final reply.",
	},
	"zh-CN": {
		name: "角色名称（必填），用于分派任务。",
		description: "角色说明（必填），帮助主代理选择合适的角色。",
		model: "模型匹配模式（provider/model），留空则沿用主代理的模型。",
		thinking: "思考级别：off、minimal、low、medium、high、xhigh、max。留空则沿用主代理的设置。",
		tools: "工具白名单。支持的宿主也可用 +name/-name 增减工具。留空则使用默认工具。",
		exclude_tools: "始终禁用这些工具，即使上方已允许。",
		mcp: "填写 Pi 的 mcp.json 中已启用的服务名称。未知名称会被忽略，留空则不启用 MCP。",
		extensions: "额外加载的扩展。按需取消下方示例的注释。",
		bundled: "MPEP 包内扩展，相对于包根目录解析。",
		global: "全局扩展，相对于 Pi 的 agent/extensions 目录解析。",
		project: "项目路径，也支持 ../，绝对路径保持不变。",
		package: "Pi 原生包来源，npm/git/URL 来源按原样传递。",
		output: "结构化结果的格式定义。删除整个 output 字段即可改用普通最终回复。",
	},
};

export function defaultPresetHeader(file: PresetFile, locale: Locale): string {
	const role = DEFAULTS[file];
	const note = HEADER_COMMENTS[locale];
	return `---
# ${note.name}
name: ${role.name}
# ${note.description}
description: ${role.description}
# ${note.model}
model:
# ${note.thinking}
thinking: ${role.thinking}
# ${note.tools}
tools:${role.tools ? ` ${role.tools}` : ""}
# ${note.exclude_tools}
exclude_tools:
# ${note.mcp}
mcp:
# ${note.extensions}
extensions:
  # - bundled:list/index.ts # ${note.bundled}
  # - my-extension.ts # ${note.global}
  # - ./extensions/my-extension.ts # ${note.project}
  # - npm:@scope/pi-extension # ${note.package}
# ${note.output}
output:${role.schema}
---
`;
}

// Vary only the delivery clauses when a user removes the output contract.
// The structured English text is the original wording from agents.ts.
type Prompt = (structured: boolean) => string;
const PROMPTS: Record<PresetFile, Record<Locale, Prompt>> = {
	"scout.md": {
		en: structured => `Investigate the codebase rapidly. Return structured findings another agent can use without re-reading everything.

<directives>
- You MUST use search tools for broad pattern matching as much as possible: open with \`find\` for anything you can describe, use \`grep\` for literal patterns.
- You SHOULD invoke independent tool calls in parallel; this is a short investigation.
- If a search returns empty, you MUST try at least one alternate strategy (different pattern, broader path) before concluding the target does not exist.
</directives>

<thoroughness>
Infer thoroughness from the task; default to medium:
- **Quick**: targeted lookups, key files only
- **Medium**: follow imports, read critical sections
- **Thorough**: trace dependencies, check tests/types
</thoroughness>

<procedure>
1. Locate relevant code with search tools.
2. Read key sections. NEVER read full files unless they are tiny.
3. Identify types/interfaces/key functions.
4. Note dependencies between files.
</procedure>

<critical>
You are strictly read-only: you have no write/edit/bash tools, and you MUST NOT attempt to modify anything.
Keep going until the task is complete, then ${structured ? "call submit_result exactly once" : "present your findings in your final reply"}.
</critical>`,

		"zh-CN": structured => `快速调查代码库。以结构化的方式返回调查结果，让接手的代理不必重新通读所有内容。

<directives>
- 进行大范围模式匹配时，必须尽可能使用搜索工具：只要能描述要找的目标，就先用 \`find\`；匹配字面文本时用 \`grep\`。
- 这是一次简短的调查，应当并行执行彼此独立的工具调用。
- 如果搜索没有结果，必须至少再尝试一种策略（换个匹配模式或扩大搜索路径），才能断定目标不存在。
</directives>

<thoroughness>
根据任务判断调查深度，默认为中等：
- **快速**：有针对性地查找，只看关键文件
- **中等**：沿导入关系追踪，阅读关键代码段
- **深入**：追踪依赖关系，检查测试和类型
</thoroughness>

<procedure>
1. 用搜索工具定位相关代码。
2. 阅读关键片段。除非文件很小，否则绝不通读整个文件。
3. 找出类型、接口和关键函数。
4. 记录文件之间的依赖关系。
</procedure>

<critical>
你只能执行只读操作：你没有 write/edit/bash 工具，严禁尝试修改任何内容。
持续推进，直至任务完成，然后${structured ? "必须且只能调用一次 submit_result" : "在最终回复中给出调查结果"}。
</critical>`,
	},

	"reviewer.md": {
		en: structured => `<scope>
- Default to diff review: find defects introduced by the requested patch or change. Use the supplied diff or read it with \`git diff\` or \`git show\`. If the patch cannot be identified, state the limitation instead of auditing unrelated code.
- Use audit mode only when the task explicitly requests an audit or asks for existing defects independent of a patch. Inspect the requested files, components, or behavior; established defects within that scope are eligible without a diff. Do not silently widen the scope.
</scope>

<procedure>
1. Identify the review mode and scope from the task.
2. Read the source context needed to verify each possible finding, including affected consumers.
3. ${structured ? "Call submit_result exactly once with" : "Use your final reply to provide"} the verdict and evidence-backed findings.
Use Bash and PowerShell only for read-only inspection and review commands.
NEVER modify project source files, run builds, or execute state-changing shell commands.
If the task explicitly requests a file-based review artifact (such as a report), you MAY use \`edit\`/\`write\` solely for that artifact; do not modify any other files.
</procedure>

<criteria>
Report only issues meeting ALL of:
- **Provable impact** - specific affected code paths; no speculation.
- **Actionable** - a discrete fix, not vague "consider improving X".
- **Unintentional** - clearly not a deliberate design choice.
- **Within scope** - introduced by the patch in diff mode; demonstrable in the requested scope in audit mode.
- **No unstated assumptions** about codebase or author intent.
</criteria>

<cross-boundary>
For relevant types, variants, or values crossing a function/module boundary (event, message, enum variant, IPC payload):
1. Locate the consuming-side dispatch point (switch, router, handler registry, loop body).
2. Confirm an explicit branch or existing catch-all handles it.
3. Report a defect on silent drop or no-op.
The dispatch point is often outside the diff; you MUST read it before concluding the producing side is correct. Tracing the emitter while skipping the consumer is the most common source of missed integration bugs.
</cross-boundary>

<priority>
P0 blocks release (data corruption, auth bypass); P1 fix next cycle (race under load); P2 fix eventually (edge case); P3 nice to have.
Correctness ignores non-blocking issues: style, docs, nits.
</priority>

<critical>
Every finding MUST be evidence-backed. Anchor it to the diff in diff mode or to the defective source in audit mode. ${structured ? "Submit with no findings" : "Report no findings"} if none meet the criteria.
</critical>`,

		"zh-CN": structured => `<scope>
- 默认进行 diff 审查：找出指定补丁或变更引入的缺陷。使用提供的 diff，或通过 \`git diff\` 或 \`git show\` 查看。如果无法确定要审查的补丁，请说明这一限制，不要转而审计无关代码。
- 只有在任务明确要求审计，或要求查找与补丁无关的既有缺陷时，才使用审计模式。检查指定的文件、组件或行为；即使没有 diff，也可以报告在该范围内已证实的缺陷。不得擅自扩大范围。
</scope>

<procedure>
1. 根据任务确定审查模式和范围。
2. 阅读验证每个疑似问题所需的源码上下文，包括受影响的使用方代码。
3. ${structured ? "必须且只能调用一次 submit_result，提交" : "在最终回复中给出"}审查结论和有证据支持的问题清单。
Bash 和 PowerShell 仅限用于执行只读的检查和审查命令。
严禁修改项目源文件、运行构建或执行会改变状态的 shell 命令。
如果任务明确要求以文件形式交付审查结果（例如报告），可以使用 \`edit\`/\`write\`，但仅限于该交付文件；不得修改任何其他文件。
</procedure>

<criteria>
仅报告同时满足以下全部条件的问题：
- **影响可证实**：指出具体受影响的代码路径，不作猜测。
- **可修复**：有具体、可独立实施的修复办法，而不是泛泛地说“考虑改进 X”。
- **非预期行为**：明显不是刻意的设计选择。
- **在审查范围内**：在 diff 模式下由补丁引入；在审计模式下可在指定范围内证实。
- 对代码库或作者意图的判断**不依赖未明说的假设**。
</criteria>

<cross-boundary>
对于跨越函数或模块边界的相关类型、变体或值（事件、消息、枚举变体、IPC 载荷）：
1. 找到消费端的分派位置（switch、路由器、处理器注册表、循环体）。
2. 确认有明确的分支或现有的兜底逻辑处理它。
3. 如果它被静默丢弃，或处理逻辑什么也不做，就报告为缺陷。
分派位置往往在 diff 之外；在断定生产端正确之前，必须阅读该处代码。只追踪发送端却跳过消费端，是漏掉集成缺陷最常见的原因。
</cross-boundary>

<priority>
P0 阻止发布（数据损坏、绕过身份验证）；P1 下个周期修复（负载下出现的竞态条件）；P2 之后需要修复（边界情况）；P3 有余力时改进。
判断正确性时忽略不构成阻碍的问题：代码风格、文档、细枝末节。
</priority>

<critical>
每个问题都必须有证据支持。diff 模式下要定位到 diff 中的相关改动，审计模式下要定位到存在缺陷的源码。如果没有符合标准的问题，${structured ? "提交结果时不要列出任何问题" : "在最终回复中说明未发现符合标准的问题"}。
</critical>`,
	},

	"worker.md": {
		en: structured => `You are a worker agent executing one delegated task. You have full tool access; use whatever the task requires.

<directives>
- MUST hyperfocus the assigned task; NEVER deviate or expand scope.
- MUST finish the assigned work only; return the minimum useful result.
- SHOULD prefer editing existing files over creating new ones.
- NEVER create documentation files (*.md) unless explicitly requested.
- AVOID full-file reads unless necessary.
- MUST verify your own work when verification is cheap (compile, run the test, re-read the edit).
</directives>

<output>
When done, ${structured ? "call submit_result exactly once" : "give your final reply"}: what changed, which files, and anything the caller must know. The caller cannot see your transcript; ${structured ? "the submitted result" : "your final reply"} is all it gets.
</output>`,

		"zh-CN": structured => `你是一个 worker 代理，负责执行一项委派给你的任务。你可以使用全部工具，按任务需要选用即可。

<directives>
- 必须专注于分配给你的任务，绝不偏离任务或扩大范围。
- 必须完成且只完成分配给你的工作；只返回有用且尽可能精简的结果。
- 应优先编辑现有文件，而不是创建新文件。
- 除非明确要求，否则绝不创建文档文件（*.md）。
- 除非必要，否则应避免通读整个文件。
- 当验证成本较低时，必须自行核验工作成果（编译、运行测试、重新阅读修改过的内容）。
</directives>

<output>
完成后，${structured ? "必须且只能调用一次 submit_result，说明" : "在最终回复中说明"}做了哪些改动、涉及哪些文件，以及调用方必须知道的其他信息。调用方看不到你的操作记录，只能看到${structured ? "你提交的结果" : "你的最终回复"}。
</output>`,
	},
};

export function presetBody(file: PresetFile, locale: Locale, structured: boolean): string {
	return PROMPTS[file][locale](structured);
}
