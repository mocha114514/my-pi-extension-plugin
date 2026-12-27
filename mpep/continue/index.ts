import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { probeAgentSession } from "../shared/agent-session.ts";
import { t } from "../shared/i18n/index.ts";
import { wrapMethod } from "../shared/method-wrappers.ts";

interface Recovery {
	failed?: AssistantMessage;
	omit: boolean;
}

/** Use the raw attempt to decide why we stopped, but only the effective
 * context to decide what the model can answer. Esc during retry backoff
 * leaves the failed attempt in history with an existing omission. */
function recoveryFor(session: AgentSession): Recovery | undefined {
	const { entries, messages } = session.sessionManager.buildSessionProjection();
	const attempt = entries.findLast(({ sourceEntry }) => sourceEntry.type === "message" &&
		(sourceEntry.message.role === "user" || sourceEntry.message.role === "assistant"));
	if (attempt?.sourceEntry.type !== "message") return;
	const response = attempt.sourceEntry.message;
	if (response.role !== "assistant") return;

	const failed = response.stopReason === "error" || response.stopReason === "aborted";
	const omit = failed && attempt.messages.length > 0;
	const tail = messages.findLast(message =>
		message.role !== "system" && !(message.role === "bashExecution" && message.excludeFromContext) &&
		!(omit && attempt.messages.includes(message)),
	);
	if (!tail || tail.role === "assistant") return;
	if (failed) return { failed: response, omit };

	// A tool can end its batch on Esc without a subsequent aborted assistant
	// message. Keep the call and its results together; never replay the tool.
	if (session["_agentRunAbortRequested"] && response.stopReason === "toolUse" && tail.role === "toolResult") {
		return { omit: false };
	}
}

/**
 * Agent.continue() alone would bypass Pi's busy flag, Esc handling, retries
 * and agent_settled. Enter the native session run, replacing only its initial
 * message preparation and dispatch. Neither the ticket nor the empty batch
 * is a message. No input hooks, before_agent_start or nextTurn messages are
 * consumed: this is another attempt at the existing request, not a new turn.
 */
async function runContinuation(session: AgentSession, recovery: Recovery): Promise<void> {
	const ticket = Symbol("m-continue");
	const batch: AgentSession["messages"] = [];
	const { agent } = session;

	const restorePrepare = wrapMethod<AgentSession, [unknown], Promise<typeof batch>>(
		session, "_prepareRun", async (prepare, trigger) => {
			if (trigger !== ticket) return prepare(trigger);
			restorePrepare();
			await session["_validateModelAndAuth"]();
			if (recovery.omit) session["_omitRecoveryAttempt"](recovery.failed);
			else session.refreshContext();
			return batch;
		},
	);
	let restorePrompt: (() => void) | undefined;
	try {
		restorePrompt = wrapMethod<typeof agent, [unknown, ...unknown[]], Promise<void>>(
			agent, "prompt", (prompt, input, ...rest) => {
				if (input !== batch) return prompt(input, ...rest);
				restorePrompt?.();
				// _startRun clears the previous failure just before dispatch.
				// Restore it here so virtual models see Pi's native retry route.
				session["_failedResponse"] = recovery.failed;
				return agent.continue();
			},
		);
		await session["_startRun"](ticket);
	} finally {
		restorePrepare();
		restorePrompt?.();
	}
}

async function resume(_args: string, ctx: ExtensionCommandContext): Promise<void> {
	const session = probeAgentSession(ctx);
	if (!session || typeof session["_startRun"] !== "function" || typeof session["_prepareRun"] !== "function" ||
		typeof session["_validateModelAndAuth"] !== "function" || typeof session["_omitRecoveryAttempt"] !== "function" ||
		typeof session.agent.continue !== "function") {
		ctx.ui.notify(t("continue.unsupported"), "error");
		return;
	}
	if (!ctx.isIdle() || ctx.hasPendingMessages() || session.agent.hasQueuedMessages() ||
		session["_promptPreflightCount"] || session["_isEmittingAgentSettled"]) {
		ctx.ui.notify(t("continue.busy"), "warning");
		return;
	}
	const recovery = recoveryFor(session);
	if (!recovery) {
		ctx.ui.notify(t("continue.nothing"), "info");
		return;
	}
	await runContinuation(session, recovery);
}

export default function installContinue(pi: ExtensionAPI): void {
	if (!isPluginEnabled("continue")) return;
	pi.registerCommand("m-continue", {
		description: t("plugin.continue.desc"),
		handler: resume,
	});
}
