import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DELETE_GUARD_CHILD_ENV,
	DELETE_RELAY_END_PREFIX,
	decodeRelayDecision,
	encodeDeleteRelay,
	type DeleteApprovalDecision,
	type DeleteRelayRequest,
} from "../../shared/delete-approval.ts";

export const DELETE_APPROVAL_RELAY_PROMPT =
	"[Subagent deletion supervision] Child deletion requests are automatically forwarded to the foreground Christina. " +
	"Only the foreground can submit a decision after inspecting the full request and asking the user. " +
	"You cannot approve or deny these requests. Do not retry, rewrite, or delegate a blocked operation to bypass approval.";

/** A managed subagent can inherit the worker flag, but its guard marker is a
 * final extension path, not the literal sentinel set by planWorkerLaunch. */
export function isChristinaApprovalWorker(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.MPEP_CHRISTINA_WORKER === "1" && env[DELETE_GUARD_CHILD_ENV] === "1";
}

export type ApprovalContext = Pick<ExtensionContext, "mode" | "hasUI"> & {
	ui: Pick<ExtensionContext["ui"], "select" | "notify">;
};
export type CurrentApprovalContext = () => ApprovalContext | undefined;

/** The call belongs to a child run, not the worker model turn that started it.
 * In particular, never borrow ctx.signal, schedule a prompt, or retry a select. */
export class DeleteApprovalRelay {
	constructor(private readonly current: CurrentApprovalContext) {}

	get available(): boolean {
		try {
			const context = this.current();
			return context?.mode === "rpc" && context.hasUI;
		} catch { return false; }
	}

	async request(data: DeleteRelayRequest, lifetime: AbortSignal): Promise<DeleteApprovalDecision | undefined> {
		const context = this.current();
		if (lifetime.aborted || !context?.hasUI || context.mode !== "rpc") return;
		const { ui } = context;
		const title = encodeDeleteRelay(data);
		// RPC select() only removes Pi's local waiter on abort. Retire the
		// corresponding foreground record explicitly, including after a reply:
		// a successful read can race a failed/uncertain foreground write callback.
		lifetime.addEventListener("abort", () => {
			try { ui.notify(DELETE_RELAY_END_PREFIX + data.relayId, "info"); }
			catch { /* A disconnected host also retires the entire RPC binding. */ }
		}, { once: true });
		const reply = await ui.select(title, ["deny", "approve"], { signal: lifetime });
		if (!lifetime.aborted) return decodeRelayDecision(reply, data.relayId);
	}
}
