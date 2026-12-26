import { join } from "node:path";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { t } from "../shared/i18n/index.ts";
import { createMediaReader } from "../shared/media/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { captureAudioSession, createToolAudioStore } from "../shared/tool-audio.ts";
import { bindMediaRules, emptyMediaRules, loadMediaRules } from "./config.ts";
import { installMediaPermissions } from "./access/permissions.ts";
import { installMediaRouting } from "./access/routing.ts";
import { createMediaTool } from "./tool/definition.ts";

export default function mediaReaderExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("media-reader")) return;

	const permissions = installMediaPermissions(pi);
	const audio = createToolAudioStore(pi);
	let reader: ReturnType<typeof createMediaReader> | undefined;
	pi.registerTool(createMediaTool({
		getReader: () => reader ??= createMediaReader(getCacheDir()),
		requireAccess: permissions.requireAccess,
		stageAudio: audio.register,
	}));

	let active: {
		owner: ReturnType<typeof captureAudioSession>;
		registry: ExtensionContext["modelRegistry"];
		dispose: () => void;
	} | undefined;
	pi.registerCommand("m-audio", {
		description: t("audio.command"),
		async handler(args, ctx) {
			if (!active || active.registry !== ctx.modelRegistry || !active.owner.matches(ctx.sessionManager)) return;
			const action = args.trim();
			if (action !== "pause" && action !== "resume") {
				ctx.ui.notify(t("audio.usage"), "info");
				return;
			}
			audio.setReplayPaused(action === "pause");
			ctx.ui.notify(t(action === "pause" ? "audio.paused" : "audio.resumed"), "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// bindExtensions can fire session_start again for the same live UI.
		// Keep both the store and the routing snapshot of an in-flight request.
		if (active && active.registry === ctx.modelRegistry && active.owner.matches(ctx.sessionManager)) return;
		active?.dispose();
		const manager = ctx.sessionManager;
		const owner = captureAudioSession(manager);
		let detach: (() => void) | undefined;
		let unbindRules: (() => void) | undefined;
		const dispose = () => {
			if (active?.dispose !== dispose) return;
			active = undefined;
			unregister();
			unbindRules?.();
			detach?.();
		};
		// The store owns normal session changes. SDK disposal can skip shutdown.
		const unregister = registerSessionResourceCleanup(id => {
			if (active?.dispose !== dispose) return;
			if (id !== undefined) {
				// Pi 1.11 broadcasts the manager's current ID, even if newSession()
				// changed it without rebinding. Only runner invalidation proves disposal.
				if (id !== manager.getSessionId()) return;
				try {
					void ctx.modelRegistry;
					return;
				} catch {
					// This runner is stale. Release only its local state below.
				}
			}
			audio.clear();
			dispose();
		});
		active = { owner, registry: ctx.modelRegistry, dispose };

		// A failed or superseded config load must never carry over an opt-in.
		const path = join(getAgentDir(), "models.json");
		const ceiling = await loadMediaRules(path).catch(emptyMediaRules);
		if (active?.dispose !== dispose || !owner.matches(ctx.sessionManager)) return;
		const binding = bindMediaRules(ctx, path, ceiling);
		unbindRules = binding.dispose;
		detach = installMediaRouting(ctx, binding.rules, permissions, audio);
	});
	pi.on("session_shutdown", () => active?.dispose());
}
