import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installManagedDeleteGuard } from "../../delete-guard/index.ts";
import { installManagedRuntime } from "../../delete-guard/managed-runtime.ts";
import { DELETE_GUARD_CHILD_ENV } from "../../shared/delete-approval.ts";
import { radiusPublisher } from "../../subagent/radius.ts";
import { GUARD_NOTICE, GUARD_TOKEN_ENV } from "./guard-channel.ts";
import { inspectPiRuntime, reviewedReportRuntime } from "./launch/pi-runtime.ts";
import { beginSupplementChannel } from "./report-channel.ts";
import { managedReportLaunch } from "./reports/managed.ts";
import { REPORT_ENV } from "./reports/protocol.ts";
import { installWorkerTaskQueue } from "./task-queue/runtime.ts";
import { CHRISTINA_WORKER_ENV } from "./types.ts";

/** A pure bootstrap entry, separate from the worker's other hooks. */
export default function workerGuard(pi: ExtensionAPI): void {
	const entry = fileURLToPath(import.meta.url);
	const last = process.argv.lastIndexOf("--extension");
	if (process.env[CHRISTINA_WORKER_ENV] !== "1" || process.env[DELETE_GUARD_CHILD_ENV] !== "1" ||
		last < 0 || process.argv[last + 1] !== entry) return;
	const token = process.env[GUARD_TOKEN_ENV];
	delete process.env[GUARD_TOKEN_ENV];
	const requested = process.env[REPORT_ENV] === "1";
	delete process.env[REPORT_ENV];
	const radius = radiusPublisher(token);
	const reports = requested && token && reviewedReportRuntime && inspectPiRuntime().kind === "node-dist"
		? managedReportLaunch(token) : undefined;
	// The host subscribes before calling bindExtensions. Waiting for attach
	// to discover that subscription would miss the actual encoder.
	if (reports) installWorkerTaskQueue(true);
	installManagedRuntime(pi, api => installManagedDeleteGuard(api, import.meta.url), {
		entry,
		worker: true,
		begin(session, generation) {
			if (token) beginSupplementChannel(session, token, generation);
		},
		attach(session, notify) {
			radius(session, notify);
			reports?.(session);
		},
		// A version offer is not a ready proof. Both the guard and the
		// separate authenticated RPC handshake must still succeed.
		verify: reports ? () => ({ reports: 2 }) : undefined,
		prefix: token && GUARD_NOTICE + token + ":",
	});
}
