import { extractFinalText, terminalStopError, terminalStopReason } from "../ui/render.ts";

/** The only segment data needed after the synchronous agent_end callback.
 * Keep values, not the last message: even that message can contain thinking,
 * images and tool arguments. A snapshot is not evidence of settlement. */
export function snapshotTerminal(messages: unknown) {
	const reason = terminalStopReason(messages);
	const error = terminalStopError(messages);
	// Some providers label a message containing a tool call as a normal stop.
	// Its prose is still an intermediate plan, not the answer to this dispatch.
	const assistant = Array.isArray(messages) ? messages.findLast(message => message?.role === "assistant") : undefined;
	const toolRound = Array.isArray(assistant?.content) && assistant.content.some((part: { type?: string }) => part?.type === "toolCall");
	const final = !toolRound && (reason === "stop" || reason === "length");
	return { reason, error, output: final ? extractFinalText(messages) : "" } as const;
}
