import { randomUUID } from "node:crypto";
import { DELETE_RELAY_END_PREFIX, DELETE_RELAY_PREFIX, decodeDeleteRelay } from "../../../shared/delete-approval.ts";
import type { ChristinaWorkerEventPayload } from "../../protocol.ts";
import type { ChristinaRpcClient, RpcUIResponder } from "../../rpc-client.ts";
import { WorkerApprovalBroker } from "./broker.ts";

interface Binding {
	client: ChristinaRpcClient;
	workerId: string;
	channelId: string;
	/** Retain only IDs for replay protection until this particular writer goes away. */
	seen: Set<string>;
	open: Map<string, string>;
}

/** A child may outlive any number of worker turns. This queue participates in
 * foreground inspection and idle-release safety, never in worker settlement,
 * heartbeat sampling, activeTools, or cancellation by a worker tool ID. */
export class WorkerRelayApprovals {
	readonly broker = new WorkerApprovalBroker();
	private binding?: Binding;

	bind(client: ChristinaRpcClient, workerId: string): void {
		this.disconnect();
		this.binding = { client, workerId, channelId: randomUUID(), seen: new Set(), open: new Map() };
	}

	disconnect(): void {
		const previous = this.binding;
		this.binding = undefined;
		// The old channel also owns submitted requests that are no longer
		// decidable. Retire by foreground request ID, never by a reused relay ID.
		if (previous) {
			for (const id of previous.open.values()) this.broker.cancelRequest(id);
		}
	}

	isCurrent(client: ChristinaRpcClient | undefined): boolean {
		return !!client && this.binding?.client === client && client.alive && !client.hasExited();
	}

	get busy(): boolean {
		// A submitted response may still be waiting for child ownership. Do
		// not release the worker between the write and the exact end receipt.
		return !!this.binding?.open.size;
	}

	/** Undefined leaves the direct worker protocol completely untouched. False
	 * asks the RPC client to cancel an invalid or unclaimed select. */
	handle(
		client: ChristinaRpcClient,
		message: Record<string, unknown>,
		respond: RpcUIResponder,
		wake: (event: ChristinaWorkerEventPayload) => void,
	): boolean | undefined {
		const binding = this.binding;
		if (message.method === "notify" && typeof message.message === "string" &&
			message.message.startsWith(DELETE_RELAY_END_PREFIX)) {
			if (binding?.client === client) {
				const relayId = message.message.slice(DELETE_RELAY_END_PREFIX.length);
				const id = binding.open.get(relayId);
				if (id) {
					binding.open.delete(relayId);
					// Also clears a fenced submission_unknown without responding twice.
					this.broker.cancelRequest(id);
				}
			}
			return true;
		}
		if (message.method !== "select" || typeof message.title !== "string" ||
			!message.title.startsWith(DELETE_RELAY_PREFIX)) return undefined;
		if (!binding || !this.isCurrent(client) ||
			!Array.isArray(message.options) || message.options.length !== 2 ||
			message.options[0] !== "deny" || message.options[1] !== "approve" || message.timeout !== undefined) return false;
		const envelope = decodeDeleteRelay(message.title);
		if (!envelope || binding.seen.has(envelope.relayId)) return false;

		const { relayId, instanceId, agent, request } = envelope;
		const { workerId, channelId } = binding;
		binding.seen.add(relayId);
		const { requestId } = this.broker.captureRelay(request, {
			kind: "subagent", workerId, channelId, relayId, instanceId, agent,
		}, async response => {
			// Cancellation must still reach the original responder on detach.
			if ("value" in response && (this.binding !== binding || !this.isCurrent(client))) return false;
			const written = await respond(response);
			if (!written) binding.open.delete(relayId);
			return written;
		});
		binding.open.set(relayId, requestId);
		try {
			wake({
				eventType: "worker_awaiting_deletion_approval",
				requestId,
				summary: "A worker's subagent awaits deletion approval. Read the full source and tool arguments, " +
					"explain them to the user, and obtain their explicit decision before approving or denying this exact request.",
				nextActions: [{ tool: "christina_approval", args: { action: "list", workerId, requestId } }],
			});
		} catch {
			// A throwing notification hook must not leave both an unclaimed Pi
			// dialog and a still-decidable copy in the foreground.
			binding.open.delete(relayId);
			this.broker.cancelRequest(requestId);
		}
		return true;
	}
}
