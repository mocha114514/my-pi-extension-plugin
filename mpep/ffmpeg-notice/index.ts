import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { requestRepair } from "../shared/media/ffmpeg/distribution/interactive.mjs";

const statusKey = "mpep-ffmpeg";

function isForeground(ctx: ExtensionContext): boolean {
	// RPC has dialogs too. Worker and managed child processes must never take
	// the foreground user's offer, even when a host attaches a TUI to them.
	return ctx.mode === "tui" && ctx.hasUI && process.env.MPEP_CHRISTINA_WORKER !== "1"
		&& !process.env[DELETE_GUARD_CHILD_ENV];
}

export default function ffmpegNotice(pi: ExtensionAPI, repair = requestRepair): void {
	let active: { controller: AbortController; done: Promise<void> } | undefined;

	async function run(ctx: ExtensionContext, automatic: boolean, signal: AbortSignal) {
		const ui = ctx.ui;
		let progress = false;
		try {
			const result = await repair({
				cacheDir: getCacheDir(), locale: getLocale(), automatic, signal,
				warn(instructions, supported) {
					ui.notify(supported ? `${instructions}\n${t("ffmpeg.retry")}` : instructions, "warning");
				},
				confirm({ target, version, tools, bytes }) {
					const message = bytes ? t("ffmpeg.download", { tools, size: (bytes / 1048576).toFixed(1) })
						: t("ffmpeg.permissions");
					return ui.confirm(`FFmpeg ${version} · ${target}`, message, { signal });
				},
				onProgress(tool, percent) {
					if (signal.aborted) return;
					progress = true;
					ui.setStatus(statusKey, t("ffmpeg.progress", { tool, percent }));
				},
			});
			if (signal.aborted || result.state === "quiet") return;
			if ("manual" in result) {
				const reason = result.state === "http" ? `HTTP ${result.status}` : t(`ffmpeg.${result.state}`);
				ui.notify(`${t("ffmpeg.failed", { reason })}\n${result.manual}\n${t("ffmpeg.retry")}`, "warning");
			} else {
				ui.notify(t(`ffmpeg.${result.state}`), "info");
			}
		} finally {
			if (progress) ui.setStatus(statusKey, undefined);
		}
	}

	function start(ctx: ExtensionContext, automatic: boolean) {
		if (!isForeground(ctx)) return;
		if (active) {
			if (!automatic) ctx.ui.notify(t("ffmpeg.busy"), "info");
			return;
		}
		const controller = new AbortController();
		const done = run(ctx, automatic, controller.signal)
			.catch(() => { /* The TUI may have been disposed during shutdown. */ })
			.finally(() => { active = undefined; });
		active = { controller, done };
	}

	// Never hold up extension startup while a person decides or a file transfers.
	pi.on("session_start", (event, ctx) => {
		// Pi restores the editor after reload handlers finish. A background
		// confirm opened during that window could be covered indefinitely.
		// Leave the offer unclaimed; manual repair is always available.
		if (event.reason !== "reload") start(ctx, true);
	});
	pi.on("session_shutdown", async () => {
		active?.controller.abort();
		await active?.done;
	});
	pi.registerCommand("m-ffmpeg", {
		description: t("ffmpeg.command"),
		async handler(args, ctx) {
			if (!isForeground(ctx)) return;
			if (args.trim() === "cancel") {
				if (!active) return;
				active.controller.abort();
				await active.done;
				ctx.ui.notify(t("ffmpeg.cancelled"), "info");
				return;
			}
			// Pi awaits command handlers in its input loop. Return control so
			// /m-ffmpeg cancel remains usable while a transfer is in progress.
			start(ctx, false);
		},
	});
}
