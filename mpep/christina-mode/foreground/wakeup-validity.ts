import { lstatSync } from "node:fs";
import { join } from "node:path";
import { workerOrdinal } from "../paths.ts";
import type { ChristinaNoticeEvent, ChristinaWorkerNoticeEvent } from "../protocol.ts";
import type { FleetSession } from "./fleet-session.ts";

/** A reset removes the output files, not the unread history. Probe just the
 * exact publication in the held archive. A live manager is not required after
 * release, and neither the latest output nor a full report read is needed. */
function hasOutput(fleet: FleetSession, workerId: string, outputId: string): boolean {
	if (workerOrdinal(workerId) === undefined || !/^[a-f0-9-]+$/.test(outputId)) return false;
	let dir = fleet.store.archiveDirectory;
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
	for (const part of ["workers", workerId, "outputs"]) {
		dir = join(dir, part);
		if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
	}
	const file = lstatSync(join(dir, `${outputId}.jsonl`), { throwIfNoEntry: false });
	return !!file?.isFile() && file.nlink === 1;
}

function referencesAvailable(fleet: FleetSession, notice: ChristinaWorkerNoticeEvent): boolean {
	const { workerId } = notice;
	try {
		if (notice.eventType === "worker_finished" && notice.outputId) {
			return hasOutput(fleet, workerId, notice.outputId);
		}
		if (notice.eventType === "worker_awaiting_deletion_approval") {
			// Read-only: never credit inspection or reopen an approval.
			const detail = fleet.roster.getWorker(workerId).readApprovalDetail(notice.requestId);
			return !!detail && detail.isCurrent?.() !== false;
		}
		if (notice.eventType === "worker_late_navigation_receipt") {
			// Only structured references identify receipts. A summary is not a key.
			const ids = new Set<string>();
			for (const { tool, args } of notice.nextActions) {
				if (tool !== "christina_status" || args.view !== "navigation_receipt") continue;
				if (args.workerId !== workerId || typeof args.receiptId !== "string") return false;
				ids.add(args.receiptId);
			}
			for (const id of ids) {
				if (!fleet.roster.getWorker(workerId).readNavigationReceipt(id)) return false;
			}
		}
		return true;
	} catch {
		return false; // An unavailable reference must not invalidate its siblings.
	}
}

/** One lazy unread snapshot per send, finalization or recovery attempt.
 * An unavailable archive is not evidence that the user consumed an event. */
export function wakeupReview(fleet: FleetSession) {
	// undefined: not queried yet; null: queried once but not readable.
	let unread: Map<string, string> | null | undefined;
	const live = (notice: ChristinaNoticeEvent) => {
		if (notice.eventType === "roster_ready") return true;
		const id = fleet.noticeEventId(notice);
		if (id) {
			if (unread === undefined) unread = fleet.unreadIdsForRecovery() ?? null;
			if (unread?.get(id) !== notice.workerId) return false;
		}
		return referencesAvailable(fleet, notice);
	};
	return { live, get unavailable() { return unread === null; } };
}
