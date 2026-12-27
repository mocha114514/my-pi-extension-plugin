import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { bindBtwCapture } from "./binding/main.ts";
import { BtwHost } from "./host/host.ts";
import { services } from "./host/services.ts";

function localTerminal(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.setWidget === "function";
}

/** Manager switches take effect on reload. The retiring binding owns teardown. */
export default function btwExtension(pi: ExtensionAPI): void {
	if (process.env.MPEP_CHRISTINA_WORKER === "1" || process.env[DELETE_GUARD_CHILD_ENV]) return;
	if (!isPluginEnabled("btw")) return;

	const host = new BtwHost();
	const disable = bindBtwCapture(pi, {
		bind(ctx, capture) {
			// Pi exposes the frontend mode only once the session is bound.
			if (!localTerminal(ctx)) return disable();
			// Preserve the live selection and Markdown getters across mode changes.
			host.bind(ctx, Object.assign(services(ctx), { capture }));
		},
		reset: () => host.reset(),
		dispose: () => host.dispose(),
	});
}
