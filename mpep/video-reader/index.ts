import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { createMediaReader } from "../shared/media/index.ts";
import { getCacheDir } from "../shared/paths.ts";
import { createVideoTool } from "./tool.ts";

export default function videoReaderExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("video-reader")) return;

	let reader: ReturnType<typeof createMediaReader> | undefined;
	pi.registerTool(createVideoTool(() => reader ??= createMediaReader(getCacheDir())));
}
