import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { installAsk } from "./runtime.ts";
import { installAskWidget } from "./widget.ts";

const SLOT = Symbol.for("mpep.ask.dispose.v1");
const installations = globalThis as unknown as Record<symbol, (() => void) | undefined>;

export default function askExtension(pi: ExtensionAPI): void {
	// Reload can disable Ask. Retire the previous generation even in that case.
	const previous = installations[SLOT];
	if (previous) {
		installations[SLOT] = undefined;
		previous();
	}
	if (!isPluginEnabled("ask")) return;
	installations[SLOT] = installAsk(pi, installAskWidget, process.env);
}
