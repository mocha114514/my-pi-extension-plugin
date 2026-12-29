import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n/index.ts";
import { hasPresetFiles, resetPresets } from "./preset-files.ts";

export function registerSubagentResetCommand(pi: ExtensionAPI): void {
	pi.registerCommand("m-sub_reset", {
		description: t("subagent.reset.description"),
		handler: async (_args, ctx) => {
			try {
				// Check the three settings files at invocation time, not the fixed role catalog.
				const overwrite = hasPresetFiles();
				if (overwrite) {
					if (!ctx.hasUI) {
						ctx.ui.notify(t("subagent.reset.requiresUI"), "warning");
						return;
					}

					const confirmed = await ctx.ui.confirm(
						t("subagent.reset.title"),
						t("subagent.reset.confirm"),
					);
					if (confirmed !== true) return;
				}

				// Without confirmation, never overwrite a file created since the check.
				const failed = resetPresets(overwrite);
				if (failed.length > 0) {
					ctx.ui.notify(t("subagent.reset.failedFiles", { files: failed.join(", ") }), "error");
					return;
				}
				ctx.ui.notify(t("subagent.reset.success"), "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(t("subagent.reset.failed", { error: message }), "error");
			}
		},
	});
}
