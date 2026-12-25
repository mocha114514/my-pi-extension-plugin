import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  prepareLanguageReload,
  readLanguageSettingsSnapshot,
  reloadLanguageSettings,
  saveLanguageModeForReload,
  setLanguageMode,
  t,
  type LanguageMode,
} from "../shared/i18n/index.ts";
import { subagentActivityFor } from "../shared/subagent-activity.ts";

export default function languageExtension(pi: ExtensionAPI) {
  reloadLanguageSettings("registration");
  pi.on?.("session_shutdown", event => {
    if (event.reason === "reload") prepareLanguageReload();
  });
  pi.registerCommand("m-lgg", {
    description: t("language.description"),
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) { ctx.ui.notify(t("language.requiresUI"), "warning"); return; }
      if (!ctx.isIdle()) { ctx.ui.notify(t("language.busy"), "warning"); return; }
      const { mode: current, path, error } = readLanguageSettingsSnapshot();
      if (error) { ctx.ui.notify(t("language.readFailed"), "error"); return; }
      // Autonyms remain recognizable even when the current UI language is unfamiliar.
      const options: { mode: LanguageMode; label: string }[] = [
        { mode: "auto", label: t("language.auto") },
        { mode: "zh-CN", label: "简体中文" },
        { mode: "en", label: "English" },
      ];
      const choices = options.map(option => ({ ...option, label: `${option.mode === current ? "[x]" : "[ ]"} ${option.label}` }));
      const checkActivity = subagentActivityFor(ctx);
      const selected = await ctx.ui.select(t("language.title"), choices.map(option => option.label));
      const choice = choices.find(option => option.label === selected);
      if (!choice || choice.mode === current) return;

      // Nothing after the selector may act on a replacement session or overwrite a
      // newer selection. In particular, do not publish another selector's deferred save.
      const activity = checkActivity();
      if (activity === "stale") return;
      if (!ctx.isIdle()) { ctx.ui.notify(t("language.busy"), "warning"); return; }
      const latest = readLanguageSettingsSnapshot();
      if (latest.error) { ctx.ui.notify(t("language.readFailed"), "error"); return; }
      if (latest.path !== path || latest.mode !== current) return;
      try {
        if (activity === "active") saveLanguageModeForReload(choice.mode);
        else setLanguageMode(choice.mode);
      } catch { ctx.ui.notify(t("language.saveFailed"), "error"); return; }
      if (activity === "active") {
        ctx.ui.notify(t("language.deferred"), "info");
        return;
      }
      // Reload invalidates this command context. Let Pi report any failure.
      await ctx.reload();
    },
  });
}
