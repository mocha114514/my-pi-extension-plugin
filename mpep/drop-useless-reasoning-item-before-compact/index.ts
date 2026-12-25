import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { buildCleanupBoundaryResult, isThinkingOnlyAssistantMessage } from "./filter.ts";

/**
 * Omit unproductive thinking-only responses before subsequent compaction and
 * replay. The original messages stay in the transcript for inspection.
 */
export default function dropUselessReasoningBeforeCompact(pi: ExtensionAPI): void {
	if (!isPluginEnabled("drop-useless-reasoning-item-before-compact")) return;

	// A resumed session may compact before its first turn_end. Pi 1.11 has
	// already chosen the retained boundary but passes this same preparation
	// to its summarizer. Replace only the temporary input arrays: never edit
	// the branch, message objects, cut point, usage, or recovery attempts.
	pi.on("session_before_compact", ({ preparation }) => {
		preparation.messagesToSummarize = preparation.messagesToSummarize.filter(
			message => !isThinkingOnlyAssistantMessage(message),
		);
		preparation.turnPrefixMessages = preparation.turnPrefixMessages.filter(
			message => !isThinkingOnlyAssistantMessage(message),
		);
	});

	// A restored branch can send a request before either boundary runs. This
	// also covers the retained tail, which is not part of the summary input.
	pi.on("context", ({ messages }) => {
		if (!messages.some(isThinkingOnlyAssistantMessage)) return;
		return { messages: messages.filter(message => !isThinkingOnlyAssistantMessage(message)) };
	});

	pi.on("turn_end", buildCleanupBoundaryResult);
	// Pre-settlement covers the final boundary without requesting another run.
	// turn_end is the primary hook before native compaction preparation.
	pi.on("agent_before_settle", buildCleanupBoundaryResult);
}
