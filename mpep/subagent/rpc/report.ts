import { defineTool, type AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const REPORT_EVENT = "mpep_subagent_report";
export const REPORT_NOTICE = "mpep:subagent-report:";
const NAME = "subagent_report";

export function frameReport(token: string, promptId: string, message: string): string {
	return `${REPORT_NOTICE}${token}:${JSON.stringify({ promptId, message })}`;
}

/** Only the managed notify channel can synthesize this event. Never forward
 * the launch token, extra payload fields, or notification text as an event. */
export function readReport(token: string, activePromptId: string, notice: unknown) {
	const prefix = `${REPORT_NOTICE}${token}:`;
	if (typeof notice !== "string" || !notice.startsWith(prefix)) return;
	try {
		const { promptId, message } = JSON.parse(notice.slice(prefix.length));
		if (promptId === activePromptId && typeof message === "string" && message.trim()) {
			return { type: REPORT_EVENT, promptId: activePromptId, message } as const;
		}
	} catch { /* Malformed private notices carry no evidence. */ }
}

type Binding = {
	manager: ExtensionContext["sessionManager"];
	registry: ExtensionContext["modelRegistry"];
	send(message: string): void;
};

// Reload can evaluate a new copy of this module. Bind the actual registered
// definition, not a name shared by unrelated extensions or SDK sessions.
const KEY = Symbol.for("mpep.subagent.report-tools.v1");
const host = globalThis as typeof globalThis & { [KEY]?: WeakMap<object, { current?: Binding }> };
const tools = host[KEY] ??= new WeakMap<object, { current?: Binding }>();

export function registerReportTool(pi: ExtensionAPI): void {
	const slot: { current?: Binding } = {};
	const tool = defineTool({
		name: NAME,
		label: "Report to parent",
		exposure: "model-only",
		description: "Send a necessary one-way supplement to your direct parent. Not a final result or approval. For questions use ask.",
		parameters: Type.Object({
			message: Type.String({ minLength: 1 }),
		}, { additionalProperties: false }),
		async execute(_id, { message }, signal, _update, ctx) {
			signal?.throwIfAborted();
			if (typeof message !== "string" || !message.trim()) throw new Error("Provide a non-blank report.");
			const owner = slot.current;
			if (!owner || ctx.mode !== "rpc" || owner.manager !== ctx.sessionManager || owner.registry !== ctx.modelRegistry) {
				throw new Error("No active managed subagent report channel.");
			}
			owner.send(message);
			return { content: [{ type: "text", text: "Supplement sent. No read receipt." }], details: {} };
		},
	});
	tools.set(tool, slot);
	pi.registerTool(tool);
}

export function bindReportTool(session: AgentSession, send: Binding["send"]): () => void {
	const runner = session.extensionRunner;
	const definition = runner.getToolDefinition(NAME);
	const slot = definition && tools.get(definition);
	const selected = session.getToolDefinition(NAME);
	// A custom allowlist may legitimately exclude the tool. Never override it
	// or accept another extension's implementation under the managed name.
	if (!slot || (selected && selected !== definition)) throw new Error("Cannot verify the managed report tool.");
	if (!selected) return () => {};
	const binding = { manager: session.sessionManager, registry: runner.getModelRegistry(), send };
	slot.current = binding;
	return () => { if (slot.current === binding) slot.current = undefined; };
}
