import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const ABORT_QUEUE_COMMAND = "mpep-christina-withdraw-queue";
/** RPC event envelope only. Never add this to a transcript message. */
export const RESUME_WITHDRAWAL = "mpepChristinaResumeWithdrawal";
const PREFIX = "MPEP_CHRISTINA_WITHDRAW:";
const UUID = /^[0-9a-f-]{36}$/;

export interface WithdrawnInstruction {
	mode: "steer" | "followUp";
	text: string;
}

export interface QueueBinding {
	sessionId: string;
	token: string;
}

interface Withdrawal {
	command: string;
	nonce: string;
	items?: WithdrawnInstruction[];
}

/** One RPC client, one live extension binding, at most one outstanding withdrawal.
 * The prompt ACK means only that Pi handled a command, not that it removed anything. */
export class AbortQueueChannel {
	binding?: QueueBinding;
	private pending?: Withdrawal;

	prepare(binding: QueueBinding): Withdrawal {
		const nonce = randomUUID();
		return this.pending = { nonce, command: `/${ABORT_QUEUE_COMMAND} ${binding.token} ${nonce}` };
	}

	/** Consume private traffic before it can become activity text or slash-command output. */
	receive(message: string): boolean {
		if (!message.startsWith(PREFIX)) return false;
		try {
			const data = JSON.parse(message.slice(PREFIX.length));
			if (data?.kind === "bind") {
				this.binding = typeof data.token === "string" && UUID.test(data.token) &&
					typeof data.sessionId === "string" && data.sessionId.length > 0
					? { token: data.token, sessionId: data.sessionId } : undefined;
				this.pending = undefined;
			} else if (data?.kind === "removed" && this.binding && data.token === this.binding.token &&
				this.pending && data.nonce === this.pending.nonce && Array.isArray(data.items) &&
				data.items.every((item: Partial<WithdrawnInstruction>) =>
					(item?.mode === "steer" || item?.mode === "followUp") && typeof item.text === "string")) {
				// Never pass through other fields supplied by the worker.
				this.pending.items = data.items.map(({ mode, text }: WithdrawnInstruction) => ({ mode, text }));
				this.pending = undefined;
			}
		} catch { /* Malformed receipts cannot prove an empty queue. */ }
		return true;
	}
}

/** Bind at session_start rather than looking up the current session after an await.
 * Even a rebind of the same archive invalidates commands still in the pipe. */
export function registerQueueWithdrawal(
	pi: ExtensionAPI,
	withdraw: (ctx: ExtensionContext, nonce: string) => WithdrawnInstruction[] | undefined,
): void {
	let active: (QueueBinding & { manager: ExtensionContext["sessionManager"] }) | undefined;
	pi.on("session_start", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const token = randomUUID();
		active = { sessionId, token, manager: ctx.sessionManager };
		ctx.ui.notify(PREFIX + JSON.stringify({ kind: "bind", token, sessionId }), "info");
	});
	pi.on("session_shutdown", () => { active = undefined; });
	pi.registerCommand(ABORT_QUEUE_COMMAND, {
		description: "Internal christina-mode command: withdraw queued worker instructions.",
		handler: async (args, ctx) => {
			const [token, nonce, extra] = args.split(" ");
			if (!active || token !== active.token || !nonce || !UUID.test(nonce) || extra !== undefined ||
				ctx.sessionManager !== active.manager || ctx.sessionManager.getSessionId() !== active.sessionId) return;
			// No asynchronous gap between the binding check and the mutation.
			const items = withdraw(ctx, nonce);
			if (items) ctx.ui.notify(PREFIX + JSON.stringify({ kind: "removed", token, nonce, items }), "info");
		},
	});
}
