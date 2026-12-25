import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { installAsk } from "./runtime.ts";
import { installAskWidget } from "./widget.ts";

export default function askExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("ask")) return;
	const dispose = installAsk(pi, installAskWidget, process.env);
	// The runtime already retires the session binding on every shutdown.
	// Only a terminal shutdown retires the installation and its subscriptions.
	const unsubscribe = pi.on("session_shutdown", ({ reason }) => {
		if (reason !== "reload" && reason !== "quit") return;
		unsubscribe();
		dispose();
	});
}
