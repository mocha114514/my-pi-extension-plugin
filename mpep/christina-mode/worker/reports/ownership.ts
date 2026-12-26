import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapMethod } from "../../../shared/method-wrappers.ts";
import type { ChristinaRosterStore } from "../../roster/store.ts";
import type { ReportInbox } from "../../storage/report-handoff.ts";
import type { ChristinaLifecycleLock } from "../locking/lease-lifecycle.ts";
import { releaseIdentityUnresolved } from "../release/guard.ts";
import type { WorkerMeta } from "../types.ts";
import { reportArchive } from "./archive.ts";
import type { ReportDispatchOwner } from "./dispatch.ts";

type Manager = ExtensionContext["sessionManager"];

/** Pi 1.11 moves the leaf through these three methods. A normal append
 * (including compaction) extends the same branch. A move away and back
 * must not resurrect an origin, even if nobody queried it in between.
 * Hold only an epoch, not the message at the original leaf or its body. */
export function watchReportBranch(manager: Manager) {
	let epoch = Symbol();
	let closed = false;
	const restore: (() => void)[] = [];
	function dispose() {
		closed = true;
		for (const detach of restore.splice(0)) detach();
	}
	try {
		const header = manager.getHeader();
		const file = manager.getSessionFile();
		if (!header || header.id !== manager.getSessionId()) return;
		const id = header.id;
		for (const method of ["branch", "resetLeaf", "branchWithSummary"]) {
			restore.push(wrapMethod<Manager, unknown[], unknown>(manager, method, function (next, ...args) {
				if (this !== manager) return next(...args);
				const previous = manager.getLeafId();
				try { return next(...args); }
				finally { if (previous !== manager.getLeafId()) epoch = Symbol(); }
			}));
		}
		const current = () => !closed && manager.getHeader() === header && manager.getSessionId() === id &&
			manager.getSessionFile() === file;
		return {
			current, dispose,
			pin() {
				const original = epoch;
				return () => original === epoch && current();
			},
		};
	} catch { dispose(); }
}

/** The fleet supplies its own roster and original foreground claim. A detached
 * UI is not a lease transfer; it blocks new work but not a receipt in flight. */
export interface ReportScope {
	store: ChristinaRosterStore;
	inbox: ReportInbox;
	receiveReport?: ReportDispatchOwner["receiveReport"];
	captureOriginBranch?: ReportDispatchOwner["captureOriginBranch"];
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
		receiveReport: scope.receiveReport, captureOriginBranch: scope.captureOriginBranch,
	};
}
