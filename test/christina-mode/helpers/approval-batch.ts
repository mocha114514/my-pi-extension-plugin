import type { ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { ApprovalDeliveries } from "../../../mpep/christina-mode/foreground/approval-delivery.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Result = Awaited<ReturnType<Tool["execute"]>>;
type Message = TurnEndEvent["toolResults"][number];

/** Pi builds the message after all result hooks, retaining the original details
 * object for an unchanged result. Tests can replace the final content separately. */
export function approvalMessage(result: Result, toolCallId = "call"): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "christina_approval",
		content: result.content,
		details: result.details as Message["details"],
		isError: false,
		timestamp: 1,
	};
}

/** Each ordinary fixture read stands for one successful, independent batch. */
export async function readApprovalBatch<T extends Result>(
	deliveries: ApprovalDeliveries,
	read: () => Promise<T>,
	beforeFinish?: () => Promise<void>,
): Promise<T> {
	deliveries.start(0);
	try {
		const result = await read();
		await beforeFinish?.();
		deliveries.finish({ turnIndex: 0, outcome: "completed", toolResults: [approvalMessage(result)] });
		return result;
	} finally {
		deliveries.discard();
	}
}
