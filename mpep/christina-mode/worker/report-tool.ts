import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bindSupplementChannel } from "./report-channel.ts";

function result(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

export function registerWorkerReport(pi: ExtensionAPI, canReport: (ctx: ExtensionContext) => boolean): void {
	let active: ReturnType<typeof bindSupplementChannel>;
	pi.on("session_shutdown", () => { active = undefined; });
	pi.on("session_start", (_event, ctx) => {
		const channel = active = bindSupplementChannel(ctx);
		if (!channel) return;

		pi.registerTool({
			name: "christina_report",
			label: "Christina Report",
			exposure: "model-only",
			description:
				"Normally use your final reply. If unsure, check whether finishing normally now with a nonempty final reply " +
				"would qualify for automatic delivery to your direct supervisor (true or false, not a delivery guarantee). " +
				"Use send with a message only for a necessary one-way supplement, with or without that eligibility. " +
				"It does not finish the task or change eligibility. Do not duplicate reports or stream progress. " +
				"If you need an answer, use Ask instead.",
			parameters: Type.Object({
				action: Type.Union([Type.Literal("check"), Type.Literal("send")]),
				message: Type.Optional(Type.String({ description: "Supplement text, required only for send." })),
			}, { additionalProperties: false }),
			async execute(_id, args, signal, _update, live) {
				const current = active === channel && channel.current(live);
				if (args.action === "check") return result(current && canReport(live) ? "true" : "false");
				if (args.action !== "send" || typeof args.message !== "string" || !args.message.trim()) {
					throw new Error("send requires a nonblank message.");
				}
				if (!current || signal?.aborted) throw new Error("No supplement sent: the worker call is no longer active.");
				try {
					if (await channel.send(args.message, signal)) {
						return result("Accepted by the foreground plugin for notification. This is not a read receipt.");
					}
				} catch { /* The foreground may have accepted the message before the reply was lost. */ }
				throw new Error("Supplement delivery unconfirmed. Do not automatically resend.");
			},
		});
	});
}
