import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { askChildEnv, readChildAsk } from "../../../mpep/shared/ask.ts";
import { RpcSubprocess } from "../../../mpep/subagent/rpc/client.ts";
import { extractFinalText } from "../../../mpep/subagent/ui/render.ts";
import { framePromptSeal, observeCommandWork } from "../../../mpep/subagent/rpc/command-work.ts";

interface Command {
	id: string;
	type: string;
	message: string;
	streamingBehavior?: "followUp" | "steer";
}

/** Local transport only: preflight, work accounting, events and abort all come from the Pi session. */
export function memoryRpc(t: TestContext, session: AgentSession, channel: string) {
	const token = `guard:${randomUUID()}`;
	const client = new RpcSubprocess(session.sessionManager.getCwd(), [], askChildEnv(channel), undefined, { id: session.sessionId });
	const wire = client as unknown as {
		handleData(line: string): void;
		listeners: Set<unknown>;
		proc: object;
	};
	const send = (event: object) => wire.handleData(`${JSON.stringify(event)}\n`);
	const respond = ({ id, type: command }: Command, data?: object) => send({
		type: "response", id, command, success: true, data,
	});
	const trace = {
		prompts: 0, replies: 0, aborts: 0, clears: 0, probes: 0,
		questionId: "", receipts: [] as string[], listenersAtStart: [] as number[],
		settled: [] as boolean[], childOutput: "",
	};
	const errors: unknown[] = [];
	t.mock.method(client, "kill", () => undefined);
	const kills = t.mock.method(client, "killSync", () => undefined);
	t.mock.method(client, "stopAndConfirm", async () => undefined);
	Object.assign(client, { alive: true, capabilityToken: token, childCapabilities: { guard: "registered", bash: null } });

	session.subscribe(event => {
		if (event.type === "agent_start") trace.listenersAtStart.push(wire.listeners.size);
		if (event.type === "agent_end") trace.childOutput = extractFinalText(event.messages);
		if (event.type === "agent_settled") trace.settled.push(event.aborted);
		const card = readChildAsk(event, channel);
		if (card) trace.questionId = card.questionId;
		send(event);
	});
	observeCommandWork(session, token, message => send({
		type: "extension_ui_request", method: "notify", id: randomUUID(), message,
	}), channel);

	async function receive(command: Command) {
		switch (command.type) {
			case "prompt": {
				const seal = command.message.startsWith(framePromptSeal(token, ""));
				if (!seal) trace.prompts++;
				if (command.streamingBehavior === "steer") trace.replies++;
				// Match rpc-mode: notify the caller at preflight, not at run completion.
				let accepted = false;
				try {
					await session.prompt(command.message, {
						source: "rpc", streamingBehavior: command.streamingBehavior,
						preflightResult(disposition) {
							accepted = true;
							if (!seal) trace.receipts.push(disposition);
							respond(command, { disposition });
						},
					});
				} catch (error) {
					if (accepted) throw error;
					send({ type: "response", command: "prompt", id: command.id, success: false, error: String(error) });
				}
				return;
			}
			case "get_state":
				trace.probes++;
				return respond(command, {
					sessionId: session.sessionId, isStreaming: session.isStreaming,
					isCompacting: session.isCompacting, pendingMessageCount: session.pendingMessageCount,
				});
			case "abort":
				trace.aborts++;
				await session.abort();
				return respond(command);
			case "clear_queue":
				trace.clears++;
				return respond(command, session.clearQueue());
			default:
				throw new Error(`Unexpected command: ${command.type}`);
		}
	}
	wire.proc = {
		stdin: {
			write(line: string, written: () => void) {
				written();
				void receive(JSON.parse(line)).catch(error => errors.push(error));
			},
		},
	};
	return {
		client, trace, errors, kills,
		retained: () => ({ events: wire.listeners.size, exits: client["exitListeners"].size, requests: client["pending"].size }),
	};
}
