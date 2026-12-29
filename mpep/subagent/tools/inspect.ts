import { startUnconfirmedNotice } from "../delivery/dispatcher.ts";
import { formatRunTiming } from "../mailbox/timing.ts";
import { runningStatus, type Instance, type InstancePool } from "../pool.ts";
import { snapshotProgress, truncate } from "../ui/render.ts";
import { toolContent, type CheckData, type ListedInstance } from "./protocol.ts";
import { approvalGuidance } from "./send.ts";

export const continueGuidance = "Continue directly with subagent({ instance, runRef, task }), or use subagent_decide to keep or drop it.";
const cleanup = "If neither continued nor kept, this read result is dropped automatically when your whole run settles.";

/** An awaiting mailbox needs affirmative read state before replacement, just
 * as it does before settlement can sweep it. A confirmed abort has no output. */
export function needsRead({ meta }: Instance): boolean {
	return meta.unread === true || (meta.status === "awaiting_decision" && meta.unread !== false);
}

function resultGuidance(pool: InstancePool, item: Instance, preview: boolean, runRef?: string): string {
	const { meta } = item;
	if (!runRef) return "No confirmed runRef. Query subagent_list again.";
	if (needsRead(item) || (preview && meta.status !== "recovered")) {
		return "Preview only: read status and automatic cleanup eligibility are unchanged. " +
			"To mark read, call subagent_check directly with this runRef.";
	}
	if (meta.status === "recovered") {
		// A pending abort can already look recovered. Keep the result readable,
		// but don't offer continuation before the abort journal is settled.
		try { pool.assertAbortSettled(item); }
		catch (error) {
			if (!(error instanceof Error)) throw error;
			return error.message;
		}
		return "If history is available, resume it first with a short wrap-up inquiry via subagent({ instance, runRef, task }).";
	}
	return meta.status === "kept" ? continueGuidance : `${continueGuidance} ${cleanup}`;
}

/** The caller has already validated the selector and applied the read/preview
 * transition. Never merge metadata, notices or guidance into the child text. */
export function checkResult(
	pool: InstancePool, item: Instance, runRef: string | undefined, preview: boolean, relaying: boolean,
) {
	const { meta, foreignOwner } = item;
	const { id, agent, lastError, outputTruncated } = meta;
	const status = item.starting ? "starting" : meta.status === "running" ? runningStatus(item) : meta.status;
	const data: CheckData = {
		instance: id, runRef, agent, status, preview,
		timing: item.starting ? "Starting: this task has not been dispatched or timed yet."
			: formatRunTiming(pool.metaWithRunTiming(item)),
	};
	const details = { instanceId: id, runRef, agent, ...snapshotProgress(item) };

	if (foreignOwner) {
		if (item.foreignResultUnavailable) {
			throw new Error(`The result for "${id}" is temporarily unreadable. Retry subagent_check.`);
		}
		data.foreignOwner = pool.foreignMessage(id, foreignOwner);
	} else if (item.starting || meta.status === "running") {
		// During a startup reservation the mailbox still belongs to the prior
		// task, including its diagnostics, local disposition and final text.
		data.guidance = status === "starting" ? "Preparing the process; no result is available yet."
			: status === "start_unconfirmed" ? startUnconfirmedNotice(id)
			: status === "waiting_answer" ? "The task is still open. Answer the pending question with ask_reply."
			: `No result yet. Completion will be announced. If waiting for deletion approval: ${approvalGuidance(relaying)}`;
		return {
			content: toolContent("subagent_check", data),
			details: { ...details, finalOutput: "", status },
		};
	} else {
		data.unread = needsRead(item);
		data.guidance = resultGuidance(pool, item, preview, runRef);
	}

	const recovered = meta.status === "recovered";
	const isError = Boolean(lastError) || recovered;
	const output = item.finalOutput;
	data.lastError = lastError;
	data.outputTruncated = outputTruncated;
	data.handledLocally = meta.handledLocally;
	if (meta.handledLocally) data.localNotice = output;
	else if (output) data.report = { origin: "subagent", text: output };
	else if (foreignOwner) data.localNotice = meta.status === "running" ? "The run is still in progress." : "No local result recorded.";
	else data.localNotice = recovered ? "The run was interrupted and has no result." : "The subagent produced no text output.";

	return {
		isError,
		content: toolContent("subagent_check", data),
		details: {
			...details,
			finalOutput: recovered && !foreignOwner ? "" : output,
			outputTruncated,
			isError,
			errorMessage: lastError ?? (recovered && !foreignOwner ? "The run was interrupted without a result." : undefined),
			...(foreignOwner ? {
				foreignOwnerPid: foreignOwner.pid,
				writerPid: foreignOwner.writerPid,
				writerKind: foreignOwner.writerKind,
				unconfirmedReap: foreignOwner.unconfirmedReap,
			} : recovered ? { status: "recovered" as const } : {}),
		},
	};
}

export function listResult(pool: InstancePool) {
	const items = pool.rescanFromDisk();
	const now = Date.now();
	const instances = items.map((item): ListedInstance => {
		const { meta, foreignOwner } = item;
		const runRef = pool.runs.query(item);
		const transition = pool.listTransition(item);
		const row: ListedInstance = {
			instance: meta.id, runRef, agent: meta.agent,
			status: transition ?? (meta.status === "running" ? runningStatus(item) : meta.status),
			alive: foreignOwner ? undefined : item.client?.alive === true,
			foreignOwner: foreignOwner ? pool.foreignMessage(meta.id, foreignOwner) : undefined,
		};
		if (!transition) {
			row.task = truncate(meta.task, 80);
			row.timing = formatRunTiming(pool.metaWithRunTiming(item), now);
			if (!foreignOwner) row.unread = needsRead(item);
		}
		return row;
	});
	const { blocked, unverified } = pool.legacyListStatus();
	// Project the same public fields as the old list, not storage keys or paths.
	const legacy = { blocked: blocked.map(({ id, state }) => ({ id, state })), unverified };
	return {
		content: toolContent("subagent_list", { instances, legacy }),
		details: { instances: instances.map(({ instance, runRef }) => ({ instanceId: instance, runRef })) },
	};
}
