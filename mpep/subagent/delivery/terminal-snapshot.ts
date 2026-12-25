import { extractFinalText, terminalStopError, terminalStopReason } from "../ui/render.ts";

/** The only segment data needed after the synchronous agent_end callback.
 * Keep values, not the last message: even that message can contain thinking,
 * images and tool arguments. A snapshot is not evidence of settlement. */
export function snapshotTerminal(messages: unknown) {
	const error = terminalStopError(messages);
	return {
		reason: terminalStopReason(messages),
		error,
		output: error ? "" : extractFinalText(messages),
	} as const;
}
