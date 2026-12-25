import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";
import { bindBtwCapture } from "./binding/main.ts";
import { BtwHost } from "./host/host.ts";
import { services } from "./host/services.ts";

function localTerminal(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.setWidget === "function";
}

/** Install after the main context projectors. Like other manager switches,
 * /m-mng changes take effect on reload; the retiring binding owns teardown. */
export default function btwExtension(pi: ExtensionAPI): void {
	if (process.env.MPEP_CHRISTINA_WORKER === "1" || process.env[DELETE_GUARD_CHILD_ENV]) return;
	if (!isPluginEnabled("btw")) return;

	const host = new BtwHost();
	// Mode is not available at factory time. Register admission first so a
	// headless session retires before the binding acquires a request overlay.
	// Pi snapshots the handler list; the binding ignores callbacks after disposal.
	const off = pi.on("session_start", (_event, ctx) => {
		if (!localTerminal(ctx)) disable();
	});
	const disable = bindBtwCapture(pi, {
		bind(ctx, capture) {
			// An SDK can issue a request without first binding a frontend.
			if (!localTerminal(ctx)) return disable();
			// Preserve the live selection and Markdown getters across mode changes.
			host.bind(ctx, Object.assign(services(ctx), { capture }));
		},
		reset: () => host.reset(),
		dispose() {
			off();
			host.dispose();
		},
	});
}
