import { createHmac, randomBytes } from "node:crypto";
import { RpcDeliveryUnknownError, type ChristinaRpcClient, type RpcEvent } from "../rpc-client.ts";
import { sanitizeControlText } from "./types.ts";

// A responsive get_state is not proof that Pi will acknowledge a particular prompt.
const PROMPT_ACK_TIMEOUT_MS = 30_000;

type PromptDisposition = "started" | "queued" | "handled";

function readDisposition(data: unknown): PromptDisposition | undefined {
	if (!data || typeof data !== "object" || !("disposition" in data)) return undefined;
	const { disposition } = data;
	return disposition === "started" || disposition === "queued" || disposition === "handled" ? disposition : undefined;
}

interface PromptDispatchInput {
	client: ChristinaRpcClient;
	trimmed: string;
	mode: "prompt" | "steer" | "followUp";
	signal: AbortSignal;
	statusCall(): string;
	isCurrent(): boolean;
	lateRejection(error: unknown): void;
	refreshSession(): Promise<void>;
}

/** Match a queued send to a later observation without retaining a copy of the
 * text in memory or publishing it in crash notices. Hints are local to this
 * connection, not message IDs: equal texts intentionally have equal hints. */
class QueueObservation {
	private readonly key = randomBytes(16);
	warning = "";

	hint(text: string): string {
		return createHmac("sha256", this.key).update(text).digest("hex").slice(0, 10);
	}

	observe({ steering, followUp }: RpcEvent): void {
		if (!Array.isArray(steering) || !Array.isArray(followUp) ||
			!steering.every(value => typeof value === "string") || !followUp.every(value => typeof value === "string")) return;
		// Each queue_update is a replacement, including the one Pi emits at
		// message_start. Never infer removal from text, agent_end or a prompt ACK.
		const describe = (items: string[]) => {
			const first = items.slice(0, 3).map(text => this.hint(text));
			return items.length ? `${items.length} [${first.join(", ")}${items.length > first.length ? ", …" : ""}]` : "0";
		};
		this.warning = steering.length || followUp.length
			? ` Last observed Pi queue: steer=${describe(steering)}, followUp=${describe(followUp)}.` +
				" Delivery and execution are uncertain. Compare text hints with queued sends (Pi may transform text)," +
				" inspect history and confirm with the user before resending."
			: "";
	}
}

/** Tracks the foreground wait, separate from the RPC transport's remote mutation fence. */
export class WorkerPrompt {
	onError?: (event: RpcEvent, formatted: string) => boolean;
	onNotify?: (level: string, message: string) => void;
	inflight?: { startedAt: number; abort: (reason: Error) => void };

	private readonly queues = new WeakMap<object, QueueObservation>();

	private queue(client: ChristinaRpcClient): QueueObservation {
		// The session-start binding also changes on a rebind of the same RPC pipe.
		const connection = client.abortQueue?.binding ?? client;
		let observation = this.queues.get(connection);
		if (!observation) this.queues.set(connection, observation = new QueueObservation());
		return observation;
	}

	observeQueue(client: ChristinaRpcClient, event: RpcEvent): void {
		this.queue(client).observe(event);
	}

	/** Consume once: restarting an already disconnected worker is not a second loss. */
	takeQueueWarning(client?: ChristinaRpcClient): string {
		if (!client) return "";
		const observation = this.queues.get(client.abortQueue?.binding ?? client);
		if (!observation) return "";
		const warning = observation.warning;
		observation.warning = "";
		return warning;
	}

	async dispatch(input: PromptDispatchInput): Promise<string> {
		const { client, trimmed, mode, signal } = input;
		// Pi's RPC `prompt` with streamingBehavior atomically starts if idle or
		// steers/queues if busy, avoiding TOCTOU races between state check and send.
		const streamingBehavior: "steer" | "followUp" = mode === "steer" ? "steer" : "followUp";
		const commandMatch = trimmed.match(/^\/([^\s]+)/);
		const commandName = commandMatch?.[1];
		let disposition: PromptDisposition;
		const refreshSession = async () => {
			if (!input.isCurrent() || !client.alive) return;
			try { await input.refreshSession(); }
			catch { /* An observational refresh cannot undo a prompt acknowledgement. */ }
		};
		let capturedExtError: string | undefined;
		const capturedNotices: Array<{ level: string; message: string }> = [];
		const waiter = (event: RpcEvent, errMsg: string): boolean => {
			if (!commandName) return false;
			if (event.event !== "command") return false;
			if (typeof event.extensionPath === "string" && event.extensionPath !== `command:${commandName}`) {
				return false;
			}
			if (!capturedExtError) capturedExtError = errMsg;
			return true;
		};
		const notifyWaiter = (level: string, notifyMsg: string) => {
			capturedNotices.push({ level, message: notifyMsg });
		};
		const dispatchController = new AbortController();
		let dispatchError: Error | undefined;
		const onOuterAbort = () => dispatchController.abort();
		signal.throwIfAborted();
		signal.addEventListener("abort", onOuterAbort, { once: true });
		const dispatchMonitor = {
			startedAt: Date.now(),
			abort: (reason: Error) => {
				if (!dispatchError) dispatchError = reason;
				dispatchController.abort();
			},
		};
		this.inflight = dispatchMonitor;
		this.onError = waiter;
		this.onNotify = notifyWaiter;
		try {
			const data = await client.prompt(
				trimmed, streamingBehavior, dispatchController.signal, PROMPT_ACK_TIMEOUT_MS,
				error => { if (input.isCurrent()) input.lateRejection(error); },
				data => {
					// A detached slash command can still change the active session. Reconcile
					// the observed identity, never resend the prompt or start another turn.
					if (readDisposition(data) === "handled") void refreshSession();
				},
			);
			const acknowledged = readDisposition(data);
			if (acknowledged === undefined) {
				// A correlated reply ends the transport fence, but its payload cannot
				// tell us what Pi did. This is not a timeout or a worker rejection.
				throw new Error(`Worker RPC protocol error: prompt acknowledgement has a missing or invalid disposition. Inspect ${input.statusCall()} before sending again.`);
			}
			disposition = acknowledged;
			if (disposition === "handled" && !capturedExtError) {
				// Give stdout event delivery a brief tick to surface any `extension_error`
				// or `notify` emitted alongside an immediately handled extension slash command.
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		} catch (error) {
			if (error instanceof RpcDeliveryUnknownError) {
				// A concurrent heartbeat stall cannot turn a correlated rejection or
				// a local pre-write failure into an unknown delivery.
				const unknown = dispatchError ?? error;
				throw new Error(
					`${unknown.message} Prompt delivery is unknown. Do not resend it; inspect ${input.statusCall()} or explicitly restart the worker.`,
					{ cause: unknown },
				);
			}
			throw error;
		} finally {
			signal.removeEventListener("abort", onOuterAbort);
			if (this.inflight === dispatchMonitor) {
				this.inflight = undefined;
			}
			if (this.onError === waiter) {
				this.onError = undefined;
			}
			if (this.onNotify === notifyWaiter) {
				this.onNotify = undefined;
			}
		}
		if (capturedExtError) {
			throw new Error(`Worker extension command failed: ${capturedExtError}`);
		}
		const noticesSuffix = capturedNotices.length > 0
			? `\n${capturedNotices.map((n) => `[${n.level}] ${sanitizeControlText(n.message, 500)}`).join("\n")}`
			: "";

		if (disposition === "handled") {
			// A handled extension command can switch the active session without
			// starting an agent turn. Refresh identity only, so an in-flight turn
			// is not counted twice when `turn_end` later fires.
			let timeout: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					refreshSession(),
					new Promise<void>(resolve => { timeout = setTimeout(resolve, 1_500); }),
				]);
			} finally {
				if (timeout) clearTimeout(timeout);
			}
			return `Handled by a worker extension (check ${input.statusCall()} if it started a background turn).${noticesSuffix}`;
		}
		if (disposition === "queued") {
			return `Worker queued a ${streamingBehavior} message (submitted text hint: ${this.queue(client).hint(trimmed)}). Delivery is not yet confirmed.`;
		}
		return "Message dispatched to the worker. Check this worker's unread events with christina_status; a notification does not guarantee a new turn.";
	}
}
