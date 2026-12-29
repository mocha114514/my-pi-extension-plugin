import { readFileSync } from "node:fs";
import { getLocale } from "../../shared/i18n/index.ts";
import { readRoleSettings } from "./preset-files.ts";
import { ROLE_DEFAULTS, ROLE_NAMES, type RoleName } from "./presets.ts";

export { seedPresets } from "./preset-files.ts";
export { THINKING_LEVELS } from "./presets.ts";

export interface AgentConfig {
	name: RoleName;
	description: string;
	model?: string;
	thinking?: string;
	stallTimeoutSeconds: number;
	systemPrompt: string;
}

/** Settings are refreshed per dispatch. Only package-owned names and locale select instructions. */
export function discoverAgents(): AgentConfig[] {
	const locale = getLocale();
	return ROLE_NAMES.map(name => {
		const prompt = new URL(`../prompts/${locale}/${name}.md`, import.meta.url);
		return {
			name,
			description: ROLE_DEFAULTS[name].description,
			...readRoleSettings(name),
			systemPrompt: readFileSync(prompt, "utf8"),
		};
	});
}
