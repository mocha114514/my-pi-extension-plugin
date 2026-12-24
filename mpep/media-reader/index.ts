import { join } from "node:path";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { createMediaReader } from "../shared/media/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { createToolAudioStore } from "../shared/tool-audio.ts";
import { emptyMediaRules, loadMediaRules } from "./config.ts";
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

	let disposeSession: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		disposeSession?.();
		const owner = ctx.sessionManager.getSessionId();
		let detach: (() => void) | undefined;
		const dispose = () => {
			if (disposeSession !== dispose) return;
			disposeSession = undefined;
			unregister();
			detach?.();
			audio.clear();
		};
		const unregister = registerSessionResourceCleanup(id => {
			if (id === undefined || id === owner) dispose();
		});
		disposeSession = dispose;

		// A failed or superseded config load must never carry over an opt-in.
		const rules = await loadMediaRules(join(getAgentDir(), "models.json")).catch(emptyMediaRules);
		if (disposeSession !== dispose) return;
		detach = installMediaRouting(ctx, rules, permissions, audio);
	});
	pi.on("session_shutdown", () => disposeSession?.());
}
