import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getLocale } from "../../../i18n/index.ts";
import { getCacheDir } from "../../../paths.ts";
import { notifyIfMissing } from "./runtime.mjs";

export default function ffmpegNotice(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		// RPC also reports hasUI, but it cannot consume the user's TUI notice.
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		try {
			await notifyIfMissing(getCacheDir(), message => ctx.ui.notify(message, "warning"), getLocale());
		} catch {
			// Optional media diagnostics must never interrupt unrelated extensions.
		}
	});
}
