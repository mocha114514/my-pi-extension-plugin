/** Only these names can select a prompt file or receive a launch policy. */
export const ROLE_NAMES = ["scout", "reviewer", "worker"] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export const ROLE_DEFAULTS = {
	scout: {
		description: "Exploratory codebase research, rapid code analysis, and broad pattern searches. Fast read-only scout returning compressed context for handoff.",
		thinking: "medium",
	},
	reviewer: {
		description: "Evidence-backed code review of a patch or diff before merge, or a scoped audit of existing code when explicitly requested.",
		thinking: "high",
	},
	worker: {
		description: "Well-scoped implementation tasks delegated by the main agent. General-purpose executor with full tool access.",
		thinking: "medium",
	},
} as const satisfies Record<RoleName, { description: string; thinking: string }>;

export const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const DEFAULT_STALL_TIMEOUT_SECONDS = 600;

/** The cache is a settings surface, never a source of instructions or capabilities. */
export function defaultPreset(name: RoleName): string {
	return `---
model:
thinking: ${ROLE_DEFAULTS[name].thinking}
stall_timeout_seconds: ${DEFAULT_STALL_TIMEOUT_SECONDS}
---
`;
}
