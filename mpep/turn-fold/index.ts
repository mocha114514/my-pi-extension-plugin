import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installReadingProvider } from "./reading/provider.ts";
import { isPluginEnabled } from "../manager/preferences.ts";
import { registerBuiltInToolRenderers } from "./builtin-tools-override.ts";
import { installEntryCapture, releaseUnboundEntryViews } from "./capture/entry.ts";
import { installErrorCapture } from "./capture/error.ts";
import { installNotifyCapture, releasePendingNotifications } from "./capture/notify.ts";
import { executingKey, finishExecution, resultMessageKey, startExecution } from "./state/tool-instances.ts";
import { completeProcessFolds } from "./state/process-fold.ts";
import { applyPatches } from "./core-components-patcher.ts";
// Note: editor/keyboard enhancements were extracted into the standalone
// "terminal-interaction" plugin (see ../terminal-interaction/).
import {
	endLiveCollection,
	finishAssistant,
	markRunStart,
	observeAssistant,
	observeCustomMessage,
	updateToolInstance,
	releaseTrailingCustomMessages,
	resetTurnState,
	sealActiveGroup,
} from "./state/turn-manager.ts";

export default function (pi: ExtensionAPI): void {
	if (!isPluginEnabled("turn-fold")) return;
	const disposePatches = applyPatches();
	const disposeReading = installReadingProvider(pi);
	const disposeNotifyCapture = installNotifyCapture();
	const disposeErrorCapture = installErrorCapture();
	const disposeEntryCapture = installEntryCapture();
	// Note: Markdown rendering enhancements were extracted into the standalone
	// "markdown-enhancer" plugin (see ../markdown-enhancer/).
	registerBuiltInToolRenderers(pi);
	pi.on("before_agent_start", markRunStart);
	pi.on("agent_start", markRunStart);
	pi.on("turn_start", markRunStart);
	pi.on("message_start", (event) => {
		if (event.message.role === "assistant") observeAssistant(event.message, true);
		else if (event.message.role === "custom") {
			// Mid-run extension notes fold into the current group. Invisible context
			// injections (display:false) render nothing, so they are not a boundary either.
			const claimed = observeCustomMessage(event.message);
			if (!claimed && event.message.display !== false) {
				sealActiveGroup();
				completeProcessFolds();
			}
		} else if (event.message.role !== "toolResult" && (event.message.role as string) !== "system") {
			releaseTrailingCustomMessages();
			sealActiveGroup();
			// Steering / follow-ups close the previous disclosure immediately, not at agent_end.
			// System messages carry internal prompt/tool state changes and must not split turns.
			completeProcessFolds(event.message.role === "user");
		}
	});
	pi.on("message_update", (event) => {
		if (event.message.role === "assistant") observeAssistant(event.message);
	});
	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") finishAssistant(event.message);
		else if (event.message.role === "toolResult") {
			const key = resultMessageKey(event.message.toolCallId, event.message.content);
			updateToolInstance(key, event.message, false, event.message.isError);
		}
	});
	pi.on("tool_execution_start", (event) => {
		if (!event.parentToolCallId) startExecution(event.toolCallId, event.args);
	});
	pi.on("tool_execution_update", (event) => {
		if (event.parentToolCallId) return;
		updateToolInstance(executingKey(event.toolCallId, event.args), event.partialResult, true, false);
	});
	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) return;
		updateToolInstance(finishExecution(event.toolCallId, event.result), event.result, false, event.isError);
	});
	// agent_end also fires between automatic retry attempts. Only the settled
	// event closes the entire run, after retry/compaction diagnostics are shown.
	pi.on("agent_settled", () => {
		endLiveCollection();
		releaseUnboundEntryViews();
		releasePendingNotifications();
		// Pi dispatches the UI settlement event (and requests a fresh paint) next.
	});
	pi.on("session_shutdown", () => {
		disposeReading();
		// The entry hook wraps the error hook on the same native handleEvent method.
		disposeEntryCapture();
		disposeErrorCapture();
		disposeNotifyCapture();
		if (disposePatches()) resetTurnState();
	});
}
