import type { ChristinaRosterStore } from "../../roster/store.ts";
import type { ReportInbox } from "../../storage/report-handoff.ts";
import type { ChristinaLifecycleLock } from "../locking/lease-lifecycle.ts";
import { releaseIdentityUnresolved } from "../release/guard.ts";
import type { WorkerMeta } from "../types.ts";
import { reportArchive } from "./archive.ts";
import type { ReportDispatchOwner } from "./dispatch.ts";

/** The fleet supplies its own roster and original foreground claim. A detached
 * UI is not a lease transfer; it blocks new work but not a receipt in flight. */
export interface ReportScope {
	store: ChristinaRosterStore;
	inbox: ReportInbox;
	receiveReport?: ReportDispatchOwner["receiveReport"];
	mainSessionId: string;
	mainSessionFile?: string;
	storageKey: string;
	current(): boolean;
	attached(): boolean;
}

export function captureReportOwner(
	scope: ReportScope,
	workerId: string,
	slot: string,
	lock: ChristinaLifecycleLock,
	meta: () => WorkerMeta,
	ownsLaunch: () => boolean,
): ReportDispatchOwner {
	const { sessionId, sessionFile } = meta();
	const archive = reportArchive(slot, sessionId, sessionFile);
	const lease = lock.generation();
	function current() {
		try {
			if (!ownsLaunch() || !scope.current() || !lock.verifyCurrentOwnership().ok || !archive?.current()) return false;
			const record = meta();
			const now = lock.generation();
			return now.activity === lease.activity && now.activityEpoch === lease.activityEpoch &&
				record.pinFormat === "exact-v1" && record.sessionFile === sessionFile && record.sessionId === sessionId &&
				record.mainSessionFile === scope.mainSessionFile && !releaseIdentityUnresolved(slot);
		} catch { return false; }
	}
	if (!archive || !current() || !scope.attached()) throw new Error("Cannot verify the original worker report owner.");
	return {
		mainSessionId: scope.mainSessionId, storageKey: scope.storageKey, inbox: scope.inbox,
		workerId, sessionId, sessionFile, archive: archive.proof, current, attached: scope.attached,
		receiveReport: scope.receiveReport,
	};
}
