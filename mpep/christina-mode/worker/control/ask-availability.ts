import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readAskChannel } from "../../../shared/ask.ts";
import type { ChristinaRpcClient } from "../../rpc-client.ts";

export const ASK_AVAILABILITY_COMMAND = "mpep-christina-ask-availability";
const CAPABILITY = "Internal christina-mode command: update the direct parent Ask route (v1).";

/** A retained worker keeps its original channel and loaded extensions across a
 * foreground reload. Gate only upward asks, never replies to its own children.
 * Restore only what we removed, not a tool excluded by the original loadout. */
export function registerWorkerAskAvailability(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
	if (!readAskChannel(env)) return;
	let available = true;
	let restore = false;
	const reconcile = () => {
		const active = pi.getActiveTools();
		if (!available && active.includes("ask")) {
			restore = true;
			pi.setActiveTools(active.filter(name => name !== "ask"));
		} else if (available && restore) {
			if (!active.includes("ask")) pi.setActiveTools([...active, "ask"]);
			restore = false;
		}
	};
	pi.registerCommand(ASK_AVAILABILITY_COMMAND, {
		description: CAPABILITY,
		handler: async (args, ctx) => {
			if (ctx.mode !== "rpc" || (args !== "on" && args !== "off")) return;
			available = args === "on";
			reconcile();
		},
	});
	// A tree restore can replace the active loadout. A model request already
	// in progress may also still contain the old declaration.
	pi.on("session_tree", () => { if (!available) reconcile(); });
	pi.on("tool_call", event => {
		if (!available && event.toolName === "ask") {
			return { block: true, reason: "The direct parent Ask route is unavailable. No question was sent." };
		}
	});
}

/** Called inside the existing worker mutation queue, only on a change. A
 * missing command would become a model prompt, so probe before using it. */
export async function syncWorkerAskAvailability(
	client: ChristinaRpcClient, desired: () => boolean | undefined, signal: AbortSignal,
): Promise<void> {
	const { commands } = await client.getCommands(signal);
	if (!commands?.some(cmd => cmd.source === "extension" &&
		cmd.name === ASK_AVAILABILITY_COMMAND && cmd.description === CAPABILITY)) return;

	// Re-read the live route after discovery and each ACK. A second reload
	// can restore the old value while the first change is still on the wire.
	while (true) {
		const enabled = desired();
		if (enabled === undefined || enabled === client.askAvailable) return;
		const command = `/${ASK_AVAILABILITY_COMMAND} ${enabled ? "on" : "off"}`;
		const applied = (data: unknown) => {
			if ((data as { disposition?: unknown })?.disposition !== "handled") return false;
			client.askAvailable = enabled;
			return true;
		};
		const data = await client.prompt(command, undefined, signal, 5_000, undefined, applied);
		if (!applied(data)) throw new Error("Worker did not confirm the Ask availability command.");
	}
}
