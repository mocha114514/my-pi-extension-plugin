import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installManagedDeleteGuard } from "../../delete-guard/index.ts";
import { installManagedRuntime } from "../../delete-guard/managed-runtime.ts";
import { DELETE_GUARD_CHILD_ENV } from "../../shared/delete-approval.ts";
import { radiusPublisher } from "../../subagent/radius.ts";
import { GUARD_NOTICE, GUARD_TOKEN_ENV } from "./guard-channel.ts";
import { CHRISTINA_WORKER_ENV } from "./types.ts";

/** A pure bootstrap entry, separate from the worker's other hooks. */
export default function workerGuard(pi: ExtensionAPI): void {
	const entry = fileURLToPath(import.meta.url);
	const last = process.argv.lastIndexOf("--extension");
	if (process.env[CHRISTINA_WORKER_ENV] !== "1" || process.env[DELETE_GUARD_CHILD_ENV] !== "1" ||
		last < 0 || process.argv[last + 1] !== entry) return;
	const token = process.env[GUARD_TOKEN_ENV];
	delete process.env[GUARD_TOKEN_ENV];
	installManagedRuntime(pi, api => installManagedDeleteGuard(api, import.meta.url), {
		entry,
		worker: true,
		attach: radiusPublisher(token),
		prefix: token && GUARD_NOTICE + token + ":",
	});
}
