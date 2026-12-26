import { workerText } from "../../protocol.ts";
import type { WorkerOutputSummary } from "../../storage/output-store.ts";
import type { FormatReport } from "../../storage/report-handoff.ts";
import type { TerminalReport } from "../../storage/report-mailbox.ts";
import { sanitizeControlText } from "../types.ts";
import type { CompletedWorkerTask } from "./tasks.ts";

type CompletionNotice = ReturnType<FormatReport>;

export function reportedTask(terminal: TerminalReport): CompletedWorkerTask {
	return {
		text: "text" in terminal ? terminal.text : "",
		error: terminal.kind === "failed" ? terminal.error : undefined,
		aborted: terminal.kind === "aborted",
		modelTruncated: terminal.kind === "length",
	};
}

/** Both paths use the same notification and navigation contract. Neither
 * the worker nor a transport hint may select a tool or supply a reference. */
export function completionNotice(
	workerId: string,
	elapsedSec: number,
	task: CompletedWorkerTask,
	hasTextOutput: boolean,
): CompletionNotice {
	const { error, aborted } = task;
	if (error) {
		return {
			eventType: "worker_stopped_with_error",
			elapsedSeconds: elapsedSec,
			summary: `Worker stopped with error after ${elapsedSec}s. Inspect status or the session tree and nodes and inform the user.`,
			workerError: workerText(sanitizeControlText(error, 240)),
			nextActions: [
				{ tool: "christina_status", args: { workerId } },
				{ tool: "christina_status", args: { workerId, view: "tree" } },
			],
		};
	}
	if (aborted) {
		return {
			eventType: "worker_aborted",
			elapsedSeconds: elapsedSec,
			summary: `Worker aborted after ${elapsedSec}s and preserved its session context.`,
			nextActions: [{ tool: "christina_status", args: { workerId } }],
		};
	}

	let summary: string;
	if (task.modelTruncated) {
		summary = `Worker reached the model output limit after ${elapsedSec}s. ` + (hasTextOutput
			? "The report is incomplete. Review the partial text before deciding how to continue."
			: "No report text was produced. Inspect the session tree and nodes.");
	} else {
		summary = hasTextOutput
			? `Worker finished in ${elapsedSec}s. Read the full report and explain it clearly to the user.`
			: `Worker finished in ${elapsedSec}s without assistant text output. Inspect the session tree and nodes to review tool or turn results.`;
	}
	return {
		eventType: "worker_finished",
		elapsedSeconds: elapsedSec,
		hasTextOutput,
		...(task.modelTruncated ? { modelTruncated: true as const } : {}),
		summary,
		nextActions: [
			{ tool: "christina_status", args: { workerId, view: "tree" } },
			{ tool: "christina_status", args: { workerId } },
		],
	};
}

export function linkOutput(
	workerId: string,
	notice: Extract<CompletionNotice, { eventType: "worker_finished" }>,
	{ outputId, totalLength }: WorkerOutputSummary,
): typeof notice {
	return {
		...notice, outputId, totalLength,
		nextActions: [
			{ tool: "christina_status", args: { workerId, view: "output", outputId } },
			...notice.nextActions,
		],
	};
}

export function reportNotice(workerId: string, terminal: TerminalReport, output?: WorkerOutputSummary): CompletionNotice {
	const notice = completionNotice(workerId, terminal.elapsedSeconds, reportedTask(terminal), !!output);
	return output && notice.eventType === "worker_finished" ? linkOutput(workerId, notice, output) : notice;
}
