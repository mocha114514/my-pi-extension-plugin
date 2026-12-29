import type { DeleteApprovalBroker } from "../delete-approval/broker.ts";
import type { Instance, InstancePool } from "../pool.ts";
import { RpcCommandError, type RpcSubprocess } from "../rpc/client.ts";
import { toolContent, ToolFailure } from "./protocol.ts";

interface SendTarget {
	instance: Instance;
	runRef: string;
	verifyRun(): void;
	pool: InstancePool;
	pendingPrompts: WeakSet<RpcSubprocess>;
	needsReap: WeakSet<RpcSubprocess>;
	approvals: DeleteApprovalBroker;
}

export function approvalGuidance(relaying: boolean): string {
	return relaying
		? "Deletion requests are forwarded to the foreground Christina. Wait for its decision."
		: 'Inspect subagent_delete_approval({ action: "list" }) and use that tool for the decision.';
}

const closed = "This task is no longer open for input. Check it with subagent_check; " +
	"after a direct read, use subagent with the current instance and runRef for a new task.";

/** Admission is synchronous with the write. Only the RPC client can arbitrate
 * a concurrent seal; never fall back to prompt(), retry, or look up a successor. */
export async function sendToRun(target: SendTarget, message: string, signal?: AbortSignal) {
	const { pool, instance, runRef, verifyRun, approvals, needsReap, pendingPrompts } = target;
	pool.assertOwned(instance);
	pool.assertAbortSettled(instance);
	const { client, delivery, meta } = instance;
	if (!message.trim()) throw new ToolFailure("invalid_message", "Provide a non-blank message for the current task.");
	if (instance.starting) {
		throw new ToolFailure("starting", "The task has not been dispatched yet. Wait for startup, then check subagent_list for the committed runRef.");
	}
	if (meta.status !== "running" || !client?.alive || needsReap.has(client) || instance.abortInitiated ||
		!meta.dispatchId || delivery?.dispatchId !== meta.dispatchId || delivery.cancel.signal.aborted ||
		delivery.promptEndedAt !== undefined) {
		throw new ToolFailure("task_closed", closed);
	}
	if (delivery.waitingAnswer || client.hasPendingAskReply) {
		throw new ToolFailure("waiting_answer", "Use ask_reply with the pending questionId. A task supplement cannot answer a question.");
	}
	if (approvals.list().some(request => request.instanceId === meta.id)) {
		throw new ToolFailure("waiting_approval", approvalGuidance(approvals.isRelaying));
	}
	if (delivery.startUnconfirmed || pendingPrompts.has(client)) {
		throw new ToolFailure("start_unconfirmed", "The initial prompt is not confirmed. Wait for progress or use subagent_abort; do not dispatch it again.");
	}
	if (client.hasPendingSteer) {
		throw new ToolFailure("receipt_pending", "A previous supplement is awaiting confirmation. Check subagent_check; do not resend it.");
	}

	const lifetime = signal ? AbortSignal.any([signal, delivery.cancel.signal]) : delivery.cancel.signal;
	lifetime.throwIfAborted();
	verifyRun();
	let receipt: "queued" | "started";
	try {
		receipt = await client.steerTask(message, lifetime);
	} catch (error) {
		if (error instanceof RpcCommandError) {
			throw new ToolFailure("steer_rejected", `Supplement rejected: ${error.message} Use subagent_check before continuing; do not resend.`);
		}
		// A timeout, cancellation or lost connection cannot prove non-delivery.
		throw new ToolFailure("receipt_unknown", "Supplement receipt unknown. Do not resend. Inspect subagent_check first.");
	}

	// A delayed receipt is about the selected dispatch only, even if a warm
	// client has since started another task with the same name.
	try {
		verifyRun();
		if (instance.delivery !== delivery || instance.client !== client) throw new Error("Run changed.");
	} catch {
		throw new ToolFailure("target_changed", `Original task receipt: ${receipt}. The runRef is no longer verified. Do not resend; query subagent_list.`);
	}
	return {
		content: toolContent("subagent_send", { instance: meta.id, runRef, receipt }),
		details: { instanceId: meta.id, runRef, receipt },
	};
}
